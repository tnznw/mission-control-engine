// Pay-per-token worker profiles: Claude Code pointed through a gateway (OpenRouter) at another model, so it
// stays the worker (hooks, the page, question boxes, time all work) while the model is billed per token. Each
// gateway has its own Claude Code folder, a monthly cap in US dollars and the worker names it may take. Its key
// is read at start from the environment or the key file by its variable's name: never stored here, never printed.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AccountLimits, LimitWindow } from './limits.ts';
import { expand, mcHome } from './config.ts';

export interface Gateway { name: string; url: string; keyVar: string; model: string; cap: number; jobs: string[] }

export const gatewayDir = (name: string) => join(mcHome(), 'gateways', name);
/** A gateway's account id, in the shape the hub takes for a subscription's. */
export const gatewayId = (name: string) => createHash('sha256').update('gateway:' + name).digest('hex').slice(0, 12);
export const validGateway = (g: unknown): g is Gateway => {
  const x = g as Gateway;
  // OpenRouter only for now: its spend is what the cap is read from.
  return !!x && /^[a-z0-9][a-z0-9-]{0,40}$/.test(x.name) && /^https:\/\/openrouter\.ai\/[^\s]*$/.test(x.url) && /^[A-Z_][A-Z0-9_]{0,80}$/.test(x.keyVar) && x.keyVar.includes('OPENROUTER')
    && typeof x.model === 'string' && /^[\w./:-]{1,120}$/.test(x.model) && Number.isFinite(x.cap) && x.cap > 0 && Array.isArray(x.jobs) && x.jobs.every((j) => typeof j === 'string');
};

/** A worker name the gateway may take: its jobs list, each a name with `*` for any run of characters (`docs-*`,
 *  `*test*`); an empty list takes none. */
export const takesJob = (g: Gateway, name: string) => g.jobs.some((j) => new RegExp('^' + j.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(name));

/** The key, from the environment or else the key file (`NAME=value` or `export NAME=value`), by name only. */
/** `fromEnv` false: the key file only, as the drive's launchd job (which has no shell environment) reads it. */
export function keyOf(keyVar: string, file = process.env.MC_KEYS_FILE ?? join(homedir(), '.config', 'api-keys.env'), fromEnv = true): string | null {
  if (fromEnv && process.env[keyVar]) return process.env[keyVar]!;
  let text = '';
  try { text = readFileSync(expand(file), 'utf8'); } catch { return null; }
  let found: string | null = null;
  for (const line of text.split('\n')) {
    // As a shell reads it: a quoted value up to its closing quote, else up to a space (a comment may follow);
    // and as a shell, the last definition wins.
    const m = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)=(?:'([^']*)'|"([^"]*)"|([^\s#'"]*))/.exec(line);
    if (m && m[1] === keyVar) found = (m[2] ?? m[3] ?? m[4] ?? '') || null;
  }
  return found;
}

/** The environment that sends a Claude Code session through the gateway to its model, whatever model the
 *  worker's options name (an alias such as sonnet maps to it too). ANTHROPIC_API_KEY is emptied, as the
 *  gateway authenticates with the token. */
export function gatewayEnv(g: Gateway, key: string): NodeJS.ProcessEnv {
  return {
    ANTHROPIC_BASE_URL: g.url, ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_API_KEY: '',
    ANTHROPIC_MODEL: g.model, ANTHROPIC_DEFAULT_OPUS_MODEL: g.model, ANTHROPIC_DEFAULT_SONNET_MODEL: g.model, ANTHROPIC_DEFAULT_HAIKU_MODEL: g.model,
    CLAUDE_CODE_SUBAGENT_MODEL: g.model,
  };
}

/** Spend this month on the gateway's key, in US dollars, and the provider's own limit (null: none set), or why not. */
export async function spendOf(g: Gateway, key: string, get: typeof fetch = fetch): Promise<{ month: number; limit: number | null } | { error: string }> {
  if (!/^https:\/\/openrouter\.ai\//.test(g.url)) return { error: 'spend is read from OpenRouter only' };
  try {
    const r = await get('https://openrouter.ai/api/v1/key', { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return { error: `OpenRouter answered ${r.status}` };
    const d = ((await r.json()) as { data?: { usage_monthly?: unknown; usage?: unknown; limit?: unknown } }).data ?? {};
    // Only this month's figure: `usage` is the key's spend since it was made, which would read as a month over its cap.
    const month = Number(d.usage_monthly);
    return d.usage_monthly != null && Number.isFinite(month) ? { month, limit: typeof d.limit === 'number' ? d.limit : null } : { error: 'OpenRouter gave no spend for this month' };
  } catch (e) {
    return { error: `OpenRouter did not answer (${(e as Error).name})` };
  }
}

/** The gateway as a reading the page draws like a subscription's: one window, this month's spend against its cap. */
export function gatewayReading(g: Gateway, month: number, at: number, nextMonth: number, providerLimit: number | null = null): AccountLimits {
  const spent = month.toFixed(2); // one rounding for the words and the number
  const w: LimitWindow = { kind: 'monthly_spend', label: `US$${spent} of US$${g.cap}`, percent: Math.max(0, Math.min(100, (month / g.cap) * 100)), resetsAt: nextMonth, active: false, usd: Number(spent) };
  return { id: gatewayId(g.name), plan: 'gateway', windows: [w], at, providerLimit };
}

/** The cap kept here, checked on its own (mc config gateway-cap here): for each gateway, the workers its own folder
 *  lists, and its spend read just now. At the cap, or with no reading, every one is stopped; a gateway whose
 *  workers could not be listed, or a worker that would not stop, is flagged (once in `FLAG_AGAIN`). Nothing here
 *  waits on the drive's lock or the limits lock, and it runs whether the drive is on or off. */
export const FLAG_AGAIN = 6 * 3600;
export async function capPass(gateways: Gateway[], now: number, d: {
  list: (g: Gateway) => { id?: string; name?: string; kind?: string; sessionId?: string; cwd?: string }[] | null;
  mine: (g: Gateway, sessionId: string) => boolean; // the gateway's folder holds the session: a listing alone is no proof
  spent: (g: Gateway) => Promise<number | null>; // percent of the cap this month, or null when it can't be read
  stop: (g: Gateway, w: { id: string; name: string; cwd?: string }, why: string) => Promise<boolean>;
  flag: (key: string, text: string) => Promise<void>;
  flagged: Record<string, number>;
}): Promise<string[]> {
  const said: string[] = [];
  for (const [k, v] of Object.entries(d.flagged)) if (now - v >= FLAG_AGAIN) delete d.flagged[k];
  const once = async (key: string, text: string) => {
    if (now - (d.flagged[key] ?? 0) < FLAG_AGAIN) return;
    d.flagged[key] = now;
    await d.flag(key, text);
  };
  for (const g of gateways) {
    const list = d.list(g);
    if (!list) { await once('list:' + g.name, `${g.name}'s workers could not be listed, so its US$${g.cap} cap was not checked`); said.push(`${g.name}: workers not listed`); continue; }
    const workers = list.filter((a) => a.kind === 'background' && a.id && a.sessionId && d.mine(g, a.sessionId));
    if (!workers.length) continue;
    const pct = await d.spent(g);
    if (pct !== null && pct < 100) continue;
    for (const w of workers) {
      const why = pct === null ? `its spend could not be read, so it counts as at its US$${g.cap} cap` : `it has spent its US$${g.cap} for the month`;
      if (await d.stop(g, { id: w.id!, name: w.name ?? w.id!, cwd: w.cwd }, why)) said.push(`stopped ${w.name ?? w.id} on ${g.name}: ${why}`);
      else if (!(d.list(g) ?? [w]).some((a) => a.id === w.id)) said.push(`${w.name ?? w.id} on ${g.name}: already gone`);
      else { await once('stop:' + w.id, `${w.name ?? w.id} on ${g.name} could not be stopped, though ${why}`); said.push(`${w.name ?? w.id} on ${g.name}: could not stop`); }
    }
  }
  return said;
}
