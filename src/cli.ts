// mc — Mission Control laptop client. See docs/ARCHITECTURE.md and docs/PROTOCOL.md.
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { homedir, hostname, tmpdir } from 'node:os';
import { appendFileSync, closeSync, existsSync, realpathSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scan, projectForDir, sessionProject, defaultRoots, worktreeHome, scratchpadHome, openedIn } from './scan.ts';
import { writeMap } from './map.ts';
import { append, readAll, unsent, usageOutbox, MC_HOME } from './outbox.ts';
import { attribute, collect, transcriptFiles, withLock } from './usage.ts';
import { digestsSince } from './digest.ts';
import { costOf, tokensOf, type UsageRow } from './cost.ts';
import { activeSeconds, hours, type EventKind } from './time.ts';
import { parseProjectMd, type Project } from './format.ts';
import { removeTasks } from './dismiss.ts';
import { sessionContext, typedByOwner, type InboxMessage } from './protocol.ts';
import { config, expand, FIX_LABEL, MC_BIN, mcHome, reloadConfig, saveConfig, settings, tilde, type Config } from './config.ts';
import { discover } from './discover.ts';
import { describe, eventsToImport, init, liveHooksInstalled, permissionTimeout, rawConfig, setup } from './setup.ts';
import { accountLabels, claudeStatePath, currentAccount, readAccounts, updateAccounts, vsCodeAccount } from './account.ts';
import { awaitDecision, logRequest, pushFile, pushOutcome, sendInBackground, sessionTitle, updateFor, watchAnswer, type HookInput, type LiveUpdate } from './live.ts';
import { cacheState, cacheWarning } from './cache.ts';
import { accountIn, claudeBin, jsonWait, limitDirs, limitsJson, readLimits } from './limits.ts';
import { capPass, gatewayDir, gatewayEnv, gatewayId, gatewayReading, keyOf, spendOf, validGateway, type Gateway } from './gateway.ts';
import { brainEnded, BRAIN_HELD, BRAIN_LEARN_EVERY, BRAIN_LEARN_MIN, BRAIN_QUIET, BRAIN_SCHEMA, LESSONS_SCHEMA, leftAlone, brainAfter, brainNudge, brainOutcomes, brainPrompt, brainSystem, checkDecisions, checkLessons, learnedFile, lessonsPrompt, lessonsSystem, type BrainDecision, type BrainLogged, type BrainOutcome, type BrainState, type BrainWorker } from './brain.ts';
import { after as driveAfter, answer as answerText, FINISHED_QUIET, NUDGE_EVERY, noDirMarks, nudge as nudgeText, saysDone, SLUG, plan as drivePlan, projectBrief, prState, queueBrief, saysWaiting, waited, type DriveProject, type NoDirMark, type DriveState, type DriveWait, type DriveWorker, type Step } from './drive.ts';
import { blockedStart, blockKey, BLOCKS_FILE, everyModel, logMove, matches, pageMovePass, pageRunArgv, pickOpen, RAILS, railsOf, READING_FRESH, promptFor, refusal, skipped, limitOwner, startBlocks, startedId, subsOf, watchStart, WORKER_BUSY, WORKER_NEVER, type MoveOutcome, type Sub } from './mover.ts';
import { allRunning, board, checkExtras, claudeEnv, expandGlob, heldOn, holds, lastLineAt, listAgents, projectsOf, readExtras, placeCounts, sessionFiles, subagentWorkers, takesPlace, type Agent, type Placed } from './workers.ts';
import { beat, HANDED_SLACK, local, movement, nextHash, type HeartProject, type HeartSession, type HeartState } from './heartbeat.ts';
import { afterTry, messageText, noteSession, recheckStart, relayPass, SESSION_KEPT, tryNow, unwatched, type Down, type Kept } from './relay.ts';
import { awayRules, awayWord, backNote, markTold, readAway, stopHold, switchedMessage, told, writeAway } from './away.ts';

// Hub address + token: env wins, else ~/.mission-control/config.json (chmod 600, never committed).
const cfg = config();
const HUB = process.env.MC_HUB_URL ?? cfg.hubUrl; // e.g. https://missioncontrol.example.com/api/hub
const TOKEN = process.env.MC_HUB_TOKEN ?? cfg.hubToken;
const TZ = settings().timezone;

/** Rebuild the project list in ~/Projects/README.md from the PROJECT.md files. Local only, and only
 *  where the settings ask for it (the first install; `mc init` turns it off). */
function refreshMap(): string | null {
  if (!settings().map) return null;
  const root = process.env.MC_MAP_ROOT ?? defaultRoots()[0];
  const projects = scan().results.flatMap((r) => (r.ok ? [r.project] : []));
  return writeMap(root, projects) ? join(root, 'README.md') : null;
}

/** The sessions placed on an account by earlier runs (version 2: only what one folder or a transcript told). */
function readPlaced(file: string): Map<string, Placed> {
  try {
    const o = JSON.parse(readFileSync(file, 'utf8'));
    if (o?.v !== 2 || typeof o.sessions !== 'object' || !o.sessions) return new Map();
    return new Map(Object.entries(o.sessions as Record<string, Placed>).filter(([, p]) => (typeof p?.account === 'string' || p?.account === null) && (p.root === undefined || typeof p.root === 'string') && (p.checked === undefined || Number.isFinite(p.checked))));
  } catch {
    return new Map();
  }
}

/** Written whole before the command returns: the runner's process.exit would cut a pipe's unread rest. */
const printOut = (text: string) => new Promise<void>((done) => {
  process.stdout.once('error', () => done()); // a reader gone early (| head): nothing more to say
  process.stdout.write(text + '\n', () => done());
});

async function hub(path: string, body?: unknown, timeoutMs = 5000): Promise<Response> {
  if (!HUB || !TOKEN) throw new Error('hub not configured: ~/.mission-control/config.json needs hubUrl + hubToken');
  return fetch(HUB + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function hubJson<T>(path: string, body?: unknown, timeoutMs?: number): Promise<T> {
  const res = await hub(path, body, timeoutMs);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`hub ${path}: ${res.status} ${(data as { error?: string }).error ?? ''}`.trim());
  return data as T;
}

/** The project for the current directory, as a session there counts (a git worktree made from a project's folder and
 *  a session's own temp folder are that project's: a worker's `mc report` runs in one), or exit with a clear message. */
export function here(cwd = process.cwd()): { id: string; path: string } {
  const p = sessionProject(cwd);
  if (!p.path) throw new Error('no PROJECT.md here or above: create one first (project-summary skill)');
  return { id: p.id, path: p.path };
}

/** Midnight starting 'YYYY-MM-DD' in time zone `tz`, as epoch seconds; NaN for a date that isn't real. */
export function midnightIn(day: string, tz: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return NaN;
  const utc = Date.parse(day + 'T00:00:00Z');
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 10) !== day) return NaN; // 2026-02-31
  const local = (t: number) => Date.parse(new Date(t).toLocaleString('en-US', { timeZone: tz }) + ' UTC');
  const t = utc - (local(utc) - utc); // that zone's offset, then once more across a DST change
  return Math.floor((utc - (local(t) - t)) / 1000);
}

/** "90", "90m", "1h", "1h30m", "1.5h" → minutes. */
export function parseMinutes(s: string): number | null {
  const m = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+)m?)?$/.exec(s.trim());
  if (!m || (!m[1] && !m[2])) return null;
  const total = Math.round(Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0));
  return total > 0 ? total : null;
}

/** A command in a detached process, once per `every` seconds: `mc limits` starts Claude Code once
 *  per account, the feed reads GitHub. The first hook in each slot claims it by creating the slot's
 *  file (exclusive create, so two hooks at once start one run); earlier slots' files are removed. */
function inBackgroundEvery(name: string, every: number, argv: string[], now = Date.now()): void {
  const dir = join(mcHome(), `${name}-slots`);
  const slot = String(Math.floor(now / 1000 / every));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { closeSync(openSync(join(dir, slot), 'wx')); } catch { return; } // taken: this slot has its run
  // Only earlier slots: a late hook from an earlier slot must not free this one.
  for (const f of readdirSync(dir)) if (Number(f) < Number(slot)) rmSync(join(dir, f), { force: true });
  const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}
const MC_SH = () => fileURLToPath(new URL('../bin/mc', import.meta.url));
// A hub that answered 404 to a claim has no relay (an older hub): asked again an hour later.
const NO_CLAIMS = () => join(mcHome(), 'hub-no-claim');
const hubClaims = () => { try { return Date.now() - statSync(NO_CLAIMS()).mtimeMs > 3_600_000; } catch { return true; } };
const noClaims = () => { try { writeFileSync(NO_CLAIMS(), ''); } catch { /* asked again next time */ } };
// The same for away mode: a hub without /away (an older hub, the public app) is asked again an hour later.
const NO_AWAY = () => join(mcHome(), 'hub-no-away');
const hubAway = () => { try { return Date.now() - statSync(NO_AWAY()).mtimeMs > 3_600_000; } catch { return true; } };
/** Away mode switched on the page reaches this laptop's copy within a minute (src/away.ts): one sync a
 *  minute at most, whichever hook asks. Not for a hub that has no /away: it is asked again an hour on. */
const awaySyncSoon = () => { if (HUB && hubAway()) inBackgroundEvery('away', 60, ['/bin/sh', MC_SH(), 'away', '--sync']); };

/** Away mode between this laptop and the hub (src/away.ts): a switch made here that the hub has not
 *  got yet is sent; otherwise the hub's is copied here. The hub keeps the newest switch, so a later
 *  one on the page beats an earlier one here and the other way round. Returns false when the hub
 *  could not be asked. Never throws. `force`: ask even a hub that had no /away within the hour. */
async function syncAway(force = false): Promise<boolean> {
  if (!HUB || !TOKEN || !(force || hubAway())) return false;
  const local = readAway();
  try {
    // `ago`, the seconds since the switch was made here: a hub that takes it reads no clock but its
    // own, so a laptop clock that runs behind cannot make this switch lose to an older one there.
    // (It is this laptop's clock read twice: one set right between the switch and the send skews it.)
    const res = local.sent ? await hub('/away', undefined, 5000) : await hub('/away', { on: local.on, at: local.at, ago: Math.max(0, Math.floor(Date.now() / 1000) - local.at) }, 5000);
    if (res.status === 404) { try { writeFileSync(NO_AWAY(), ''); } catch { /* asked again */ } return false; }
    if (!res.ok) return false;
    const h = (await res.json()) as { on?: unknown; at?: unknown };
    if (typeof h.on !== 'boolean' || typeof h.at !== 'number') return false;
    try { rmSync(NO_AWAY(), { force: true }); } catch { /* fine */ }
    // A switch made here while this was on its way is newer than this answer: it goes next time.
    const now = readAway();
    if (now.on !== local.on || now.at !== local.at || now.sent !== local.sent) return true;
    if (!local.sent || h.on !== local.on || h.at !== local.at) writeAway({ on: h.on, at: h.at, sent: true });
    return true;
  } catch {
    return false;
  }
}
const stamp = (at: number) => new Date(at * 1000).toLocaleString('en-AU', { timeZone: TZ, weekday: 'short', hour: 'numeric', minute: '2-digit' });

/** The environment for a command mc runs for the person (a feeder, an answer command): none of the
 *  hook's Claude Code session variables, and no API key, so a command that runs claude uses the
 *  subscription in its own sign-in, as every session here does. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  // No ANTHROPIC_*: a gateway worker's hooks carry its base URL, token and model, which must never reach another run.
  for (const [k, v] of Object.entries(process.env)) if (!/^(ANTHROPIC_.*|CLAUDECODE|CLAUDE_CODE_.*|CLAUDE_CONFIG_DIR)$/.test(k)) env[k] = v;
  return env;
}

/** Run a command (no shell unless argv says so) in the home folder with cleanEnv, in its own process
 *  group so the time limit stops its children too. code is null when it could not run to an end. */
function runArgv(argv: string[], o: { timeoutMs: number }): Promise<{ code: number | null; why: string; out: string; late?: boolean }> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(argv[0], argv.slice(1), { cwd: homedir(), env: cleanEnv(), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ code: null, why: `could not start: ${(e as Error).message}`, out: '' });
    }
    let out = '', late = false;
    child.stdout!.on('data', (d) => { out = (out + d).slice(-40000); });
    child.stderr!.on('data', (d) => { out = (out + d).slice(-40000); });
    const timer = setTimeout(() => { late = true; try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } }, o.timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: null, why: `could not start: ${e.message}`, out }); });
    // Its own exit, not the pipes closing: a child it left running must not hold the answer up.
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (late) return resolve({ code: null, why: `stopped after ${o.timeoutMs / 1000} s`, out, late: true });
      setTimeout(() => resolve(code === null ? { code: null, why: `killed (${signal})`, out, late: true } : { code, why: '', out }), 50); // the last output
    });
  });
}
const EXAMPLE_ANSWER = '["python3", "/path/tracker.py", "answer", "--", "{id}", "{answer}"]';
const WORKERS_FILE = () => join(mcHome(), 'workers-extra.json');
/** Seconds into an `mc worker start` or `move` after which no further sign-in is tried. The drive gives the command 15
 *  minutes and kills it there, lock and all; one try can take six at the very worst (two for `claude --bg`, three
 *  watched, one to stop) and takes three when a job is held, so a second try fits after a slow usage reading. */
const TRY_UNTIL = 8.5 * 60;

/** `mc usage` in a detached process: reading transcripts must never hold up a session. */
function inBackground(argv: string[]): void {
  const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

function usageInBackground(): void {
  const mc = fileURLToPath(new URL('../bin/mc', import.meta.url));
  const child = spawn('/bin/sh', [mc, 'usage', '--quiet'], { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

/** Take tasks Tenzin marked done or dismissed on the dashboard off a PROJECT.md (src/dismiss.ts).
 *  Returns the project as it now reads, or null if nothing changed. Never throws. */
function dropTasks(path: string, tasks: string[]): Project | null {
  try {
    if (!tasks.length) return null;
    const r = removeTasks(readFileSync(path, 'utf8'), tasks);
    if (!r) return null;
    writeFileSync(path, r.text);
    const p = parseProjectMd(r.text, path);
    return p.ok ? p.project : null;
  } catch {
    return null;
  }
}

/** Which of `tasks` the PROJECT.md at `path` no longer lists. */
function offFile(path: string, tasks: string[]): string[] {
  try {
    const r = parseProjectMd(readFileSync(path, 'utf8'), path);
    return r.ok ? tasks.filter((t) => !r.project.next.some((x) => x.task === t)) : [];
  } catch {
    return [];
  }
}

const USAGE_BATCH = 2000;
const DIGEST_BATCH = 5; // sessions per POST /digests: each is up to ~80 KB

/** One session as the hub's /sessions lists it. */
interface SessionRow { session: string; project: string; projects: { id: string; hours: number; usd: number }[]; cwd: string; start: number; end: number; hours: number; usd: number; moved: boolean }

const HOOK_KIND: Record<string, EventKind> = {
  SessionStart: 'start',
  UserPromptSubmit: 'tick',
  Stop: 'tick',
  SessionEnd: 'end',
};

/** A permission request, on the dashboard until Allow or Deny there, or until Claude Code's own
 *  prompt is answered (seen in the transcript: Claude Code does not stop this hook then). Either
 *  way the session is working again, and the dashboard hears so at once. */
async function permissionHook(u: LiveUpdate, input: HookInput): Promise<string> {
  const working = () => {
    try { sendInBackground({ ...u, state: 'working', request: undefined, since: Math.floor(Date.now() / 1000), seq: Date.now() }); } catch { /* best effort */ }
  };
  // No longer listening, Claude Code's own prompt still up: the card keeps the request, without buttons that would do nothing.
  const leftToClaudeCode = () => {
    const left = u.state === 'question' ? { ...u, request: undefined }
      : { ...u, state: 'waiting' as const, request: undefined, text: `Waiting in Claude Code for permission to use ${u.request?.tool ?? 'a tool'}:\n${u.request?.summary ?? ''}` };
    const cache = cacheState(input.transcript_path) ?? undefined; // half an hour on: the cache has moved
    try { sendInBackground({ ...left, cache, seq: Date.now() }); } catch { /* best effort */ }
  };
  const started = Date.now();
  // Esc, or the session ended. Past the half hour it is more likely Claude Code's own limit, with its
  // prompt still up: a session started before mc setup raised the limit keeps the old 30 minutes (Claude
  // Code reads hooks at a session's start), and no limit above half an hour has been seen to hold yet.
  const stopped = () => { logRequest(u, 'stopped', ''); if (Date.now() - started > 29 * 60_000) leftToClaudeCode(); else working(); process.exit(0); };
  process.once('SIGTERM', stopped);
  process.once('SIGINT', stopped);
  // Half an hour as a rule. While away mode is on the owner answers from a phone, maybe hours later, so
  // the wait goes on until away mode ends, up to a minute short of when Claude Code stops this hook
  // (mc setup gives it 12 hours; one set up before 7 Dec 2026 has 30 minutes until mc setup again).
  const longest = Math.max(0, permissionTimeout() - 60) * 1000;
  const { out, end } = await awaitDecision(u, {
    post: (x) => hub('/live', x, 3000).then((r) => r.ok),
    poll: (session, request) => hubJson<{ pending: boolean; decision: 'allow' | 'deny' | null; answers?: unknown }>(`/live/${encodeURIComponent(session)}/decision?request=${encodeURIComponent(request)}`, undefined, 5000),
    answered: watchAnswer(input.transcript_path, input.tool_name ?? '', input.tool_input),
    input: input.tool_input,
    // Every round: a switch on the page reaches this laptop while every session waits on a request.
    longer: () => { try { awaySyncSoon(); } catch { /* the next round tries again */ } return readAway().on; },
    longest,
  }, Math.min(29 * 60_000, longest));
  process.off('SIGTERM', stopped);
  process.off('SIGINT', stopped);
  logRequest(u, end, out);
  if (end === 'expired') leftToClaudeCode();
  else if (end !== 'none') working();
  return out;
}

/** The clipboard's text (macOS, Wayland, X11, Windows); never printed. */
function readClipboard(): string {
  const tries: [string, string[]][] = [['pbpaste', []], ['wl-paste', ['--no-newline']], ['xclip', ['-selection', 'clipboard', '-o']], ['powershell', ['-NoProfile', '-Command', 'Get-Clipboard']]];
  for (const [cmd, args] of tries) {
    const r = spawnSync(cmd, args, { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  throw new Error('could not read the clipboard: copy the key first, or run without --paste to type it');
}

/** A line typed without echo (or piped in). */
async function askHidden(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) return (await readStdin()).split('\n')[0] ?? '';
  process.stdout.write(prompt);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise((resolve, reject) => {
    let value = '';
    const done = (err?: Error) => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.off('data', onData);
      process.stdout.write('\n');
      if (err) reject(err); else resolve(value);
    };
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\u0003') return done(new Error('cancelled'));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    process.stdin.on('data', onData);
  });
}

/** Every account's limits now, one reading at a time; `wait`: wait for another reading to finish. */
async function limitsNow(wait: boolean) {
  const dirs = limitDirs(settings().accountDirs);
  const take = () => withLock(join(mcHome(), 'limits.lock'), () => readLimits(dirs));
  let read = await take();
  for (const until = Date.now() + jsonWait(dirs.length); wait && read === 'busy' && Date.now() < until; read = await take()) await new Promise((r) => setTimeout(r, 500));
  if (read !== 'busy') { const g = await gatewayReadings(); read.accounts.push(...g.accounts); read.missed.push(...g.missed); }
  return read;
}

/** Each gateway (mc config gateway) as a reading: this month's spend against its cap; or why there is none. */
async function gatewayReadings() {
  const accounts: Awaited<ReturnType<typeof readLimits>>['accounts'] = [], missed: { dir: string; why: string }[] = [];
  const now = Math.floor(Date.now() / 1000), d = new Date(now * 1000);
  // OpenRouter's month (usage_monthly) starts at midnight UTC on the 1st.
  const nextMonth = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000;
  for (const g of settings().gateways) {
    const key = keyOf(g.keyVar);
    if (!key) { missed.push({ dir: gatewayDir(g.name), why: `no key: ${g.keyVar} is not set in the environment or ~/.config/api-keys.env` }); continue; }
    const sp = await spendOf(g, key);
    if ('error' in sp) { missed.push({ dir: gatewayDir(g.name), why: sp.error }); continue; }
    accounts.push(gatewayReading(g, sp.month, now, nextMonth, sp.limit));
  }
  return { accounts, missed };
}

/** Where workers can run: every sign-in folder, and each gateway's folder once it is set up. */
function workerDirs(): string[] {
  return [...limitDirs(settings().accountDirs), ...settings().gateways.map((g) => gatewayDir(g.name)).filter((d) => existsSync(join(d, 'settings.json')))];
}
const gatewayFor = (id: string | undefined) => settings().gateways.find((g) => gatewayId(g.name) === id);
/** The gateway a worker runs on, by its account (a folder listing is no proof: one session can be listed in several). */
const gatewayOfWorker = (a: Agent) => settings().gateways.find((g) => gatewayId(g.name) === a.account);
/** A worker's gateway and its spend now: no reading, or one older than READING_FRESH, is none (counted as at the cap). */
const gatewayNow = (a: Agent, subs: Sub[], t: number) => {
  const g = gatewayOfWorker(a), sub = g ? subs.find((x) => x.id === gatewayId(g.name)) : undefined;
  return { g, spent: sub && t - sub.at <= READING_FRESH ? sub.windows[0] : undefined };
};
/** A gateway whose folder has been set up (mc setup wrote its settings.json): only those can run workers. */
const gatewaySetUp = (g: Gateway) => existsSync(join(gatewayDir(g.name), 'settings.json'));
/** Where briefs prepared for a priority project wait: apart from the drive's own, which it rewrites and removes. */
const preparedDir = (id: string) => join(mcHome(), 'briefs', 'prepared', id);
/** A folder's account: a gateway's own id, else the sign-in's. */
function accountOfDir(d: string): string | null {
  const g = settings().gateways.find((x) => gatewayDir(x.name) === d);
  return g ? gatewayId(g.name) : accountIn(d);
}
/** The readings as places a worker can go: each on its folder, named, reserved or not, a gateway's with its settings. */
function subsHere(accounts: Awaited<ReturnType<typeof readLimits>>['accounts'], seen: Record<string, { label?: string }>): Sub[] {
  return subsOf(accounts, workerDirs(), accountOfDir, (id) => seen[id]?.label ?? gatewayFor(id)?.name ?? null, settings().reserve)
    .map((x) => { const g = gatewayFor(x.id); return g ? { ...x, gateway: g, providerLimit: accounts.find((a) => a.id === x.id)?.providerLimit ?? null, capHere: settings().gatewayCap === 'here' && settings().drive } : x; });
}

/** The subscriptions with a fresh reading, the background workers running now (each on its account),
 *  and how many run on each account. */
async function readSubs() {
  const read = await limitsNow(true);
  return read === 'busy' ? 'busy' as const : read.accounts;
}
async function workerState(accounts: Exclude<Awaited<ReturnType<typeof readSubs>>, 'busy'>) {
  const dirs = workerDirs();
  let seen: ReturnType<typeof readAccounts> = {};
  try { seen = readAccounts(); } catch { /* names are only for show */ }
  const subs = subsHere(accounts, seen);
  const sessions = allRunning(dirs, undefined, accountOfDir, readPlaced(join(mcHome(), 'session-accounts.json')));
  if (!sessions) throw new Error('could not list the background workers (claude agents failed or was too slow)');
  const t = Math.floor(Date.now() / 1000);
  // Left out of its subscription's count: a worker held an hour on a person's answer. Never a gateway's (its limit
  // bounds the spend rate, and an answered worker goes on where it is), nor one whose last message, its own or its
  // newest subagent's, is a usage limit or an API error: no answer clears those, so new workers there would block the
  // same way. ponytail: an answered worker goes on over the limit until one ends; send it elsewhere on answer if that bites.
  const free = (w: Agent) => {
    if (heldOn(w) === null || gatewayFor(w.account)) return false;
    const files = sessionFiles(w.sessionId ?? '', w.root ?? projectsOf(w.dirs?.[0] ?? ''));
    // Quiet by its newest transcript line, not the file's write time: a held session's file is touched while it waits.
    if (takesPlace(w, lastLineAt(files, t) ?? 0, t)) return false;
    return ![files, files.filter((f) => !f.includes('/subagents/'))].some((fs) => ['a usage limit', 'an API error'].includes(brainEnded(lastSaid(fs))));
  };
  const { counts, freed } = placeCounts(sessions.running, accountOfDir, free);
  const nameOf = (id: string | undefined) => (id ? subs.find((x) => x.id === id)?.name ?? seen[id]?.label ?? gatewayFor(id)?.name ?? id : 'an unknown subscription');
  return { dirs, subs, workers: sessions.running, counts, nameOf, freed };
}

/** The newest write among these files (epoch seconds); 0 when there is none or none can be read. */
function newestWrite(files: string[]): number {
  return files.reduce((m, f) => { try { return Math.max(m, Math.floor(statSync(f).mtimeMs / 1000)); } catch { return m; } }, 0);
}
/** When a worker's session, a subagent's transcript included, was last written (epoch seconds); 0 when none is found. */
function wroteAt(w: Agent): number {
  return newestWrite(sessionFiles(w.sessionId ?? '', w.root ?? projectsOf(w.dirs?.[0] ?? '')));
}

/** Send the workers board once the new session is on it, from a process of its own so the start or move
 *  exits (and a page move reports) at once: between a move and the next two-minute push, the page would show
 *  the worker nowhere (its old session ended, the new one not yet on the board). */
function boardAfter(id: string | null) {
  if (!HUB || !settings().workers) return;
  try { inBackground(['/bin/sh', MC_SH(), 'workers', '--push', '--quiet', ...(id ? ['--wait', id] : [])]); } catch { /* the two-minute push sends it */ }
}

/** A session's last message's text, from the end of its newest transcript (empty: none read). */
function lastSaid(files: string[]): string {
  const newest = files.map((f) => { try { return { f, t: statSync(f).mtimeMs }; } catch { return null; } }).filter((x): x is { f: string; t: number } => !!x).sort((a, b) => b.t - a.t)[0];
  if (!newest) return '';
  let text = '';
  try { const st = statSync(newest.f), fd = openSync(newest.f, 'r'), len = Math.min(st.size, 256 * 1024), buf = Buffer.alloc(len); readSync(fd, buf, 0, len, st.size - len); closeSync(fd); text = buf.toString('utf8'); } catch { return ''; }
  for (const line of text.split('\n').reverse()) {
    try {
      const j = JSON.parse(line);
      if (j?.type !== 'assistant') continue;
      const c = j.message?.content;
      const t = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b: { type?: string }) => b?.type === 'text').map((b: { text?: string }) => b.text ?? '').join(' ') : '';
      if (t.trim()) return t;
    } catch { /* a cut first line */ }
  }
  return '';
}

/** Why the brain may not act on a worker now: one Claude Code says waits on something (a prompt, perhaps a subagent's),
 *  or one that wrote since the brain read it (`seen`, epoch seconds), whose last message is no longer what it judged. */
function brainHold(w: Agent, seen: string | null, held = false): string | null {
  if (w.waitingFor && !held) return `${w.name} waits on ${w.waitingFor} in Claude Code: the brain leaves it`;
  const at = wroteAt(w);
  if (!seen || !/^\d+$/.test(seen) || at > Number(seen)) return `${w.name} has written since the brain read it: next pass`;
  if (held && Math.floor(Date.now() / 1000) - at < BRAIN_HELD) return `${w.name} has been held under ${BRAIN_HELD / 3600} hours`;
  return null;
}

/** The tool calls a session (or its subagents) made that nothing has answered yet: what a held worker waits on. */
function pendingCalls(files: string[]): string {
  const mtime = (f: string) => { try { return statSync(f).mtimeMs; } catch { return 0; } };
  // Newest file first, and its last unanswered call: an old subagent killed mid-call leaves one for good.
  for (const f of [...files].sort((a, b) => mtime(b) - mtime(a))) {
    let text = '';
    try { const st = statSync(f), fd = openSync(f, 'r'), len = Math.min(st.size, 512 * 1024), buf = Buffer.alloc(len); readSync(fd, buf, 0, len, st.size - len); closeSync(fd); text = buf.toString('utf8'); } catch { continue; }
    const uses = new Map<string, string>(), done = new Set<string>();
    for (const line of text.split('\n')) {
      try {
        const c = JSON.parse(line)?.message?.content;
        if (!Array.isArray(c)) continue;
        for (const b of c) {
          if (b?.type === 'tool_use' && typeof b.id === 'string') uses.set(b.id, `${b.name}: ${JSON.stringify(b.input ?? {}).slice(0, 300)}`);
          if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string') done.add(b.tool_use_id);
        }
      } catch { /* a cut line */ }
    }
    const open = [...uses].filter(([id]) => !done.has(id));
    if (open.length) return (f.includes('/subagents/') ? 'a subagent\'s ' : '') + open[open.length - 1][1];
  }
  return 'a prompt it did not record';
}

/** Tell the page about a start or move, as a note from the worker's project. */
async function workerNote(cwd: string, body: string, kind: 'note' | 'flag' = 'note'): Promise<boolean> {
  if (!HUB) return false;
  const project = sessionProject(worktreeHome(cwd) ?? cwd).id;
  return (await hubJson('/messages', { project, direction: 'to_mc', kind, body }).catch(() => null)) !== null;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const commands: Record<string, (args: string[]) => Promise<number>> = {
  async scan() {
    const { results, duplicateIds, folderProblems } = scan();
    for (const r of results) {
      if (r.ok) console.log(`ok   ${r.project.id.padEnd(28)} ${r.project.status.padEnd(8)} ${tilde(r.project.path)}`);
      else console.log(`FAIL ${tilde(r.path)}\n     ${r.errors.join('\n     ')}`);
    }
    for (const id of duplicateIds) console.log(`FAIL duplicate id: ${id}`);
    for (const p of folderProblems) console.log(`FAIL ${p}`);
    const bad = results.filter((r) => !r.ok).length + duplicateIds.length + folderProblems.length;
    console.log(`\n${results.length} files, ${bad} problems`);
    return bad ? 1 : 0;
  },

  // mc which [dir...]: the project id for each folder (default: this one), one per line, in order.
  async which(args) {
    const dirs = args.length ? args : [process.cwd()];
    let missed = 0;
    for (const d of dirs) {
      const w = projectForDir(resolve(d)) ? null : worktreeHome(resolve(d)); // as sessions are counted
      const p = projectForDir(w ?? resolve(d));
      if (!p) missed++;
      console.log(p ? p.id : 'unassigned');
    }
    return missed ? 1 : 0;
  },

  // Called by Claude Code hooks. Must never fail or stall a session: every path returns 0.
  // SessionStart prints the protocol + this project's inbox (stdout becomes session context);
  // it makes ONE hub call, capped at 1.5 s, and carries on without it if the hub is slow.
  // SessionEnd sends this project's PROJECT.md and the queued time events.
  // With live sessions on (src/live.ts), each prompt, stop, question box and end also sends the
  // session's state, from a detached process; a permission request waits for the dashboard.
  async hook() {
    try {
      const input = JSON.parse((await readStdin()) || '{}');
      if (!input.session_id) return 0;
      const cwd: string = input.cwd ?? process.cwd();
      const sp = sessionProject(cwd); // a project, mission-control at the top of ~/Projects, or unassigned
      const write = (text: string) => new Promise<void>((r) => process.stdout.write(text, () => r()));
      // Away mode (src/away.ts). A message that is only "away" switches it on for every session, and
      // only "back" switches it off (only while it is on: otherwise "back" may be an answer). Held
      // here, so it costs no Claude turn; the hub hears in the background.
      const word = input.hook_event_name === 'UserPromptSubmit' ? awayWord(input.prompt) : null;
      if (word === 'away' || (word === 'back' && readAway().on)) {
        const on = word === 'away';
        if (readAway().on !== on) writeAway({ on, at: Math.floor(Date.now() / 1000), sent: !(HUB && TOKEN) });
        if (HUB && TOKEN && hubAway()) { try { inBackground(['/bin/sh', MC_SH(), 'away', '--sync']); } catch { /* the minute's sync sends it */ } }
        await write(JSON.stringify({ decision: 'block', reason: switchedMessage(on) }));
        return 0;
      }
      // The first message after the session's prompt cache closed: held back once, with its cost
      // (src/cache.ts). Local only: the transcript's tail and a marker file.
      if (input.hook_event_name === 'UserPromptSubmit' && settings().cacheWarn) {
        const warn = cacheWarning(cacheState(input.transcript_path), input.session_id, Math.floor(Date.now() / 1000), join(mcHome(), 'cache'));
        if (warn) {
          await new Promise<void>((r) => process.stdout.write(warn, () => r()));
          return 0;
        }
      }
      if (input.hook_event_name === 'UserPromptSubmit') {
        const away = readAway();
        if (away.on && !told(input.session_id)) {
          markTold(input.session_id);
          await write(`[Mission Control]\n${awayRules(settings().owner)}\n`);
        }
        // Away mode ended since this session was given the rules: it hears so once, or it would keep to them.
        const back = backNote(input.session_id, away, settings().owner);
        if (back) await write(back + '\n');
      }
      // A stop while away mode is on: held once if the session has not heard, or ends on a question.
      const hold = input.hook_event_name === 'Stop' ? stopHold(input, readAway(), settings().owner) : null;
      if (hold) await write(hold);
      // The card's folder is the one the session was opened in (Claude Code files its transcript
      // under it): that is its VS Code window, which the page's Open brings forward. Where it has
      // cd'd to since (a subfolder, another project, its scratchpad) would open a new window on that
      // folder instead (a session working in another project's subfolder opened a new window on
      // that subfolder). Its project, and so its hours, still come from where it works now (sp).
      const opened = settings().live && HUB ? openedIn(input.transcript_path, cwd) : null;
      const live = settings().live && HUB ? updateFor({ ...input, cwd: opened ?? scratchpadHome(cwd) ?? cwd, ranIn: cwd }, sp.id) : null;
      // Its own name from Claude Code's title for it, so sessions in one project can be told apart.
      if (live) { const t = sessionTitle(input.transcript_path); if (t) live.title = t; }
      // One working in another project's folder (an aletheia session asked to do something in
      // journal) also says where it was opened: the card reads "aletheia, working in journal".
      if (live && opened) {
        const home = sessionProject(opened).id;
        if (home !== sp.id && home !== 'unassigned') live.home = home;
      }
      if (input.hook_event_name === 'PermissionRequest') {
        const out = live ? await permissionHook(live, { ...input, cwd }) : '';
        // Written before the exit, or the decision could be lost on the way to Claude Code.
        if (out) await new Promise<void>((r) => process.stdout.write(out, () => r()));
        return 0;
      }
      // A held stop is no stop: the session carries on, so its card stays Working.
      if (live && !hold) {
        try { sendInBackground(live); } catch { /* the dashboard misses one update; the next replaces it */ }
      }
      const kind = HOOK_KIND[input.hook_event_name];
      if (!kind) return 0;
      append({ id: randomUUID(), session: input.session_id, project: sp.id, kind, ts: Math.floor(Date.now() / 1000), cwd: tilde(cwd), account: currentAccount() });
      // The relay finds a project's open sessions by these notes (src/relay.ts).
      if (settings().live) { try { noteSession(mcHome(), input.session_id, sp.id, kind === 'end', Math.floor(Date.now() / 1000)); } catch { /* next event notes it */ } }
      if (HUB) {
        const s = settings();
        try {
          awaySyncSoon();
          if (s.limits) inBackgroundEvery('limits', 300, ['/bin/sh', MC_SH(), 'limits', '--push', '--quiet']);
          if (s.workers) inBackgroundEvery('workers', 120, ['/bin/sh', MC_SH(), 'workers', '--push', '--quiet']);
          if (s.heartbeat) inBackgroundEvery('heartbeat', 1800, ['/bin/sh', MC_SH(), 'heartbeat', '--quiet']);
          if (s.drive) inBackgroundEvery('drive', 600, ['/bin/sh', MC_SH(), 'drive', '--quiet']);
          if (s.feed) inBackgroundEvery('feed', 600, ['/bin/sh', MC_SH(), 'feed-run']);
          if (s.answer.length) inBackgroundEvery('answers', 60, ['/bin/sh', MC_SH(), 'answers', '--apply', '--quiet']);
          // Asked on the page for fresh figures (Refresh on Claude accounts): read them now, not in five minutes.
          if (s.limits) inBackgroundEvery('asks', 60, ['/bin/sh', MC_SH(), 'asks', '--quiet']);
          // Messages sent from the page to a project's session: put where that session waits for them.
          if (s.live) inBackgroundEvery('relays', 60, ['/bin/sh', MC_SH(), 'relays', '--quiet']);
          // What each session was asked and answered, for the page's summaries; again at its end.
          if (s.digests && kind !== 'end') inBackgroundEvery('digests', 600, ['/bin/sh', MC_SH(), 'digests', '--quiet']);
          if (s.digests && kind === 'end') inBackground(['/bin/sh', MC_SH(), 'digests', '--quiet']);
        } catch { /* next event tries again */ }
      }

      if (kind === 'start') {
        // The inbox is for a project's own session: a root session works through the MCP tools.
        // Not connected to a hub yet (a new install): no inbox to fetch, so nothing to say about one.
        let inbox: InboxMessage[] | null = HUB ? null : [];
        if (sp.path && HUB) {
          // With the relay (live on), the session claims what it is shown, so no other session is
          // handed the same; a claim whose answer is lost to the 1.5 s cap is asked again by the
          // relay, which hands those over at the session's stop. Live off: the plain list, every
          // start, until a session closes each with mc done. One call either way: a hub without
          // claims answers 404, and is asked for the plain list for the next hour.
          inbox = settings().live && hubClaims()
            ? await hub('/messages/claim', { project: sp.id, session: input.session_id }, 1500).then(async (r) => {
              if (r.status === 404) { noClaims(); return null; }
              if (!r.ok) throw new Error(String(r.status));
              return ((await r.json()) as { messages: InboxMessage[] }).messages;
            }).catch(() => {
              try { recheckStart(mcHome(), input.session_id, sp.id); } catch { /* the page can Close them */ }
              return null;
            })
            : await hubJson<{ messages: InboxMessage[] }>(`/messages?project=${encodeURIComponent(sp.id)}&status=open&direction=to_project`, undefined, 1500)
              .then((r) => r.messages).catch(() => null);
        }
        // Done/Dismiss from the dashboard: take those lines off PROJECT.md here (a local edit, no
        // network), so the session neither asks Tenzin about them nor writes them back.
        let removed: string[] = [];
        if (sp.path && inbox) {
          const dismissed = inbox.flatMap((m) => (m.dismissedTask ? [m.dismissedTask] : []));
          dropTasks(sp.path, dismissed);
          removed = offFile(sp.path, dismissed);
          inbox = inbox.filter((m) => !m.dismissedTask || !removed.includes(m.dismissedTask));
        }
        const s = settings();
        const away = readAway();
        if (away.on) markTold(input.session_id);
        process.stdout.write(sessionContext(sp.path ? sp.id : null, inbox, {
          root: sp.root,
          rootDir: sp.root ? tilde(cwd) : undefined,
          session: input.session_id,
          removed,
          summary: sp.kept && sp.path ? tilde(sp.path) : undefined,
          newSummaries: s.newSummaries === 'mission-control' ? tilde(s.summaries) : undefined,
          live: s.live && !!HUB && liveHooksInstalled(),
          away: away.on,
        }));
      }

      if (kind === 'end' && HUB) {
        if (sp.path) {
          const r = parseProjectMd(readFileSync(sp.path, 'utf8'), sp.path);
          // The hub answers with any dismissed task the file still has: take it off and send again.
          const res = r.ok ? await hubJson<{ dismissed?: string[] }>('/project', r.project).catch(() => null) : null;
          const fixed = res?.dismissed?.length ? dropTasks(sp.path, res.dismissed) : null;
          if (fixed) await hub('/project', fixed).catch(() => null);
        }
        await commands.flush([]).catch(() => 0);
      }
      if (kind === 'end') {
        try { refreshMap(); } catch { /* the map is a nicety; never let it touch the session */ }
        try { usageInBackground(); } catch { /* next session end catches up */ }
      }
    } catch {
      /* swallow: Mission Control must never break a session */
    }
    return 0;
  },

  // mc away [on|off]: away mode for every session (src/away.ts). With no
  // argument, says whether it is on. --sync: send a switch made here, or copy the page's (the hooks
  // run it every minute; silent).
  async away(args) {
    if (args.includes('--sync')) return (await syncAway()) ? 0 : 1;
    const v = args.find((a) => !a.startsWith('--'));
    if (v !== undefined && v !== 'on' && v !== 'off') throw new Error('usage: mc away [on|off]');
    if (v !== undefined && readAway().on !== (v === 'on')) writeAway({ on: v === 'on', at: Math.floor(Date.now() / 1000), sent: !(HUB && TOKEN) });
    const reached = await syncAway(true);
    const a = readAway();
    console.log(a.on ? `Away mode is on (since ${stamp(a.at)}): sessions ask with question boxes and carry on with work that can be undone.` : `Away mode is off${a.at ? ` (since ${stamp(a.at)})` : ''}.`);
    if (HUB && TOKEN && !reached) console.log(hubAway() ? 'The hub could not be reached: this laptop sends it with the next sync.' : 'This hub does not keep away mode yet, so the page will not show it.');
    if (a.on && !(settings().live && liveHooksInstalled())) console.log(`Live sessions are not set up here (mc config live on, then mc setup), so question boxes will not reach your page.`);
    return 0;
  },

  // mc workers [--push] [--quiet]: the background workers running now, how hard each is working,
  // and the queue (src/workers.ts). mc workers --extras < file.json: a feeder's workstreams, queue
  // and slot count, kept for the next push.
  async workers(args) {
    if (args.includes('--extras')) {
      let raw: unknown;
      try { raw = JSON.parse((await readStdin()) || '{}'); } catch { throw new Error('mc workers --extras: not JSON'); }
      const x = checkExtras(raw);
      writeFileSync(WORKERS_FILE(), JSON.stringify({ ...x, at: Math.floor(Date.now() / 1000) }), { mode: 0o600 });
      console.log(`kept ${x.streams!.length} workstreams and ${x.queue!.length} queued`);
      return 0;
    }
    // --wait <id>: after a start or move, until claude agents lists that session (30 s at most; a listing that
    // fails is "not yet"), so the board sent has the worker on its new subscription.
    const wi = args.indexOf('--wait'), waitFor = wi >= 0 ? args[wi + 1] ?? '' : '';
    for (const until = Date.now() + 30_000; waitFor && Date.now() < until; await new Promise((r) => setTimeout(r, 2000))) {
      const seen = allRunning(workerDirs(), undefined, accountOfDir, readPlaced(join(mcHome(), 'session-accounts.json')));
      if (seen?.running.some((a) => a.id === waitFor || a.sessionId?.startsWith(waitFor))) break;
    }
    // Every sign-in folder's workers (each account's claude --bg sessions are listed under its own),
    // each on the account it runs on, kept for as long as the session lives.
    const accountsFile = join(mcHome(), 'session-accounts.json');
    const sessions = allRunning(workerDirs(), undefined, accountOfDir, readPlaced(accountsFile));
    if (sessions) {
      // Whole or not at all: a half-written file would read as nothing and lose every session's account.
      const tmp = `${accountsFile}.${process.pid}.tmp`;
      try { writeFileSync(tmp, JSON.stringify({ v: 2, sessions: Object.fromEntries(sessions.placed) }), { mode: 0o600 }); renameSync(tmp, accountsFile); } catch { rmSync(tmp, { force: true }); }
    }
    // And the workers an orchestrating session runs as its own background subagents.
    const s = settings();
    const agents = sessions && [...sessions.running, ...(s.workerSubagents.length && s.workerAgentType ? subagentWorkers(s.workerSubagents, s.workerAgentType, Math.floor(Date.now() / 1000), sessions.live, sessions.accounts) : [])];
    if (!agents) {
      if (!args.includes('--quiet')) console.log('Could not list the background workers (claude agents failed or was too slow). Nothing sent.');
      return 1;
    }
    // The session that runs the workers, kept between runs: while no worker runs (the moment the page
    // asks it to start queued work) it is still the one to tell, as long as it is alive.
    const opsFile = join(mcHome(), 'ops-session');
    let lastOps: string | undefined;
    try { const v = readFileSync(opsFile, 'utf8').trim(); if (sessions!.live.has(v)) lastOps = v; } catch { /* none yet */ }
    const b = board(agents, readExtras(WORKERS_FILE()), (cwd) => sessionProject(worktreeHome(cwd) ?? cwd).id, Math.floor(Date.now() / 1000), undefined, lastOps);
    if (b.opsSession) { try { writeFileSync(opsFile, b.opsSession, { mode: 0o600 }); } catch { /* next run */ } }
    if (!args.includes('--quiet')) {
      console.log(`${b.workers.length} running${b.slots ? ` of ${b.slots} slots` : ''}, ${b.queue.length} queued`);
      for (const w of b.workers) {
        const cost = w.tokens10.reduce((sum, t) => sum + (costOf({ ...t, id: '', session: '', project: '', ts: 0 }) ?? 0), 0);
        console.log(`  ${w.name.padEnd(30)} ${w.status.padEnd(8)} ${(w.workstream ?? w.project).slice(0, 40).padEnd(40)} $${cost.toFixed(2)}/10 min${w.total ? `  step ${w.done ?? 0}/${w.total}` : ''}${w.waiting ? `  waiting on: ${w.waiting}` : ''}`);
      }
      for (const q of b.queue) console.log(`  queued: ${q.name}${q.planned === true ? ' (planned)' : q.planned === false ? ' (needs a plan)' : ''}`);
    }
    if (args.includes('--push') && HUB) {
      const r = await hub('/workers', { ...b, at: Math.floor(Date.now() / 1000) }, 10_000).catch(() => null);
      if (!args.includes('--quiet')) console.log(r?.ok ? 'sent to the hub' : `the hub did not take it${r ? ` (${r.status}: ${(await r.text()).slice(0, 300)})` : ''}`);
      if (!r?.ok) return 1;
    }
    return 0;
  },

  // mc worker list | start <name> --cwd <dir> [--to <subscription>] [--prompt-file <file>] [--dry-run] [--by <who>]
  //   | move <name> [--to <subscription>] [--prompt-file <file>] [--dry-run] [--by <who>]
  // Background workers onto the Claude subscriptions on this laptop, past the rails (src/mover.ts): never
  // onto a reserved subscription or one at 90% of a window, at most 3 on one (4 under 60% weekly, 6 in the last 24 hours of its week with room left, or its own limit) and 12 in all (mc config worker-total), one per name.
  // A move stops the worker by its id under its own subscription, then starts it again under the same
  // name, in the same folder, with the continuation note and its brief. Exit 2: refused, with why (4: an answer refused for good).
  // A subscription that cannot start a worker in a folder (not trusted there, or its job held at a startup dialog and
  // stopped) is passed over for that folder for a day: the start goes to the next one, and a flag gives the fix.
  async worker(args) {
    const [sub, ...rest] = args;
    const opt = (k: string) => { const i = rest.indexOf(k); return i >= 0 && rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[i + 1] : null; };
    const dry = rest.includes('--dry-run'), by = opt('--by') ?? 'mc worker';
    const now = () => Math.floor(Date.now() / 1000);
    const refuse = (why: string) => { console.log(`refused: ${why}`); return 2; };
    if (sub === 'list') {
      const subs = await readSubs();
      if (subs === 'busy') throw new Error('another mc limits is still reading the accounts: try again');
      const st = await workerState(subs);
      for (const x of st.subs) {
        const on = st.workers.filter((a) => a.account === x.id), held = on.filter((a) => st.freed.has(a)).length;
        const w = on.map((a) => (st.freed.has(a) ? `${a.name} [held: not counted]` : a.name));
        const pc = (k: string[]) => { const v = x.windows.find((y) => k.includes(y.kind)); return v ? `${Math.round(v.percent)}%`.padStart(4) : '   -'; };
        const why = refusal(x, st.counts.get(x.id) ?? 0, st.workers.length, now(), railsOf(settings()));
        if (x.gateway) { console.log(`${x.name.padEnd(20)} gateway ${x.gateway.model}, ${x.windows[0]?.label ?? 'no reading'}  ${w.length} worker${w.length === 1 ? ' ' : 's'}  ${why ? 'no: ' + why.replace(x.name + ' ', '') : `takes ${x.gateway.jobs.join(', ') || 'no jobs yet'} (with --paid or --to)`}${w.length ? `  (${w.join(', ')})` : ''}`); continue; }
        console.log(`${x.name.padEnd(20)} session ${pc(['session', 'five_hour'])}  weekly ${pc(['weekly_all', 'seven_day'])}  ${String(w.length - held)} worker${w.length - held === 1 ? ' ' : 's'}${held ? ` (+${held} held)` : ''}  ${why ? 'no: ' + why.replace(x.name + ' is ', '').replace(x.name + ' ', '') : 'room'}${w.length ? `  (${w.join(', ')})` : ''}`);
      }
      const unplaced = st.workers.filter((a) => !a.account || !st.subs.some((x) => x.id === a.account));
      if (unplaced.length) console.log(`not on a subscription read here: ${unplaced.map((a) => a.name).join(', ')}`);
      console.log(`${st.workers.length} workers running in all`);
      return 0;
    }
    if (sub !== 'start' && sub !== 'move' && sub !== 'nudge' && sub !== 'answer' && sub !== 'stop') throw new Error('usage: mc worker list | start <name> --cwd <dir> [--to <subscription>] [--prompt-file <file>] [--plain] [--paid] [--dry-run] | move <name> [--to <subscription>] [--prompt-file <file>] [--paid] [--dry-run] | nudge <name> [--dry-run] | answer <name> --message-file <file> --seen <epoch seconds> [--to <subscription>] [--dry-run] (a worker waiting on an answer; --seen: when you read what it waits on; or --message <id>: a reply typed on the page to its session, which mc relays passes on) | stop <name> [--finished | --cap] [--dry-run] (an idle worker; --finished: Claude Code says it is done; --cap: its gateway spent its cap)');
    const name = rest[0];
    if (!name || name.startsWith('--') || !/^[A-Za-z0-9._-]{1,100}$/.test(name)) throw new Error(`mc worker ${sub} needs the worker's name first (letters, digits, . _ -)`);
    // The usage reading (its own lock, up to a few minutes) comes first; the workers are listed inside this
    // lock, so two starts never count the same room. A start or move holds it under 15 minutes (TRY_UNTIL).
    const accounts = await readSubs();
    if (accounts === 'busy') { console.log('busy: another mc limits is still reading the accounts: try again in a minute'); return WORKER_BUSY; }
    const plainMark = (n: string) => join(mcHome(), 'briefs', `${n}.plain`);
    const argsFor = (plain: boolean) => (plain ? settings().workerArgs.filter((a, i, all) => a !== '--agent' && all[i - 1] !== '--agent' && !a.startsWith('--agent=')) : settings().workerArgs);
    const ran = await withLock(join(mcHome(), 'worker.lock'), async () => {
      const st = await workerState(accounts), s = settings(), to = opt('--to'), paid = rest.includes('--paid');
      let t = now(); // read again after each try that was watched: a held one takes three minutes
      // Sign-ins that could not start a worker in a folder in the last day (not trusted there, or held at a startup
      // dialog) are passed over for that folder, unless one is named with --to.
      const blocks = startBlocks(t);
      const pick = (from: string | null, total: number | null, cwd: string, tried = new Set<string>()): Sub | string => {
        if (to) {
          const x = st.subs.find((y) => matches(y, to));
          if (!x) return `no subscription or gateway named ${to} has a reading here (mc worker list)`;
          if (x.id === from) return `${name} already runs on ${x.name}`;
          return refusal(x, st.counts.get(x.id) ?? 0, total, t, railsOf(s), name) ?? x;
        }
        const got = pickOpen(st.subs, (x) => tried.has(x.id) || blockKey(x, cwd) in blocks, st.counts, total, from, t, railsOf(s), name, paid);
        if ('to' in got) return got.to;
        if (got.lost.length) return `${name} cannot start in ${tilde(cwd)} on ${got.lost.map((x) => x.name).join(', ')} (not trusted there, or held at a startup dialog: --to <one of them> tries it again), and nowhere else has room`;
        return `no subscription is past the rails now${paid ? ', nor a gateway that takes ' + name : ' (--paid also tries the gateways)'} (mc worker list says why)`;
      };
      const sq = (x: string) => (/^[\w@%+=:,.\/-]+$/.test(x) ? x : `'${x.replaceAll("'", "'\\''")}'`);
      /** A start `target` could not make in `cwd` for its own reasons there: left alone there for a day, and the person told once. */
      const blockNow = async (target: Sub, cwd: string, why: string) => {
        const fresh = !(blockKey(target, cwd) in blocks);
        blocks[blockKey(target, cwd)] = t;
        try { writeFileSync(BLOCKS_FILE(), JSON.stringify(blocks), { mode: 0o600 }); } catch { /* tried there again next time */ }
        // The command opens Claude Code as the worker's start did, so the person meets what the worker met: that sign-in
        // (the default one with CLAUDE_CONFIG_DIR unset, as a terminal may carry another's) and the worker's own options
        // (a dialog may be theirs). A gateway's folder is opened plain, the way that got one trusted before.
        const cmd = [`cd ${sq(cwd)} &&`, target.dir ? `CLAUDE_CONFIG_DIR=${sq(target.dir)}` : 'env -u CLAUDE_CONFIG_DIR', 'claude', ...(target.gateway ? [] : argsFor(rest.includes('--plain') || existsSync(plainMark(name))).map(sq))].join(' ');
        if (fresh) await workerNote(cwd, `${target.name} cannot start a worker in ${tilde(cwd)}: ${why} Workers for that folder go to the other subscriptions with room, and ${target.name} is left alone there for a day. To fix it, run this in a terminal, accept what it asks, then /exit:  ${cmd}`, 'flag');
      };
      const start = (target: Sub, cwd: string, prompt: string, resume?: string) => {
        // A gateway's worker goes through it to its model, with its key read now (never kept or printed).
        const key = target.gateway ? keyOf(target.gateway.keyVar) : null;
        if (target.gateway && !key) return { ok: false, id: null, why: `no key: ${target.gateway.keyVar} is not set` };
        const env = target.gateway ? { ...claudeEnv(target.dir), ...gatewayEnv(target.gateway, key!) } : claudeEnv(target.dir);
        const args = argsFor(rest.includes('--plain') || existsSync(plainMark(name)));
        // A gateway's folder has no agents of its own: give it the user's, or --agent fails there before the worker begins.
        const agents = join(homedir(), '.claude', 'agents'), here = join(target.dir, 'agents');
        if (target.gateway && existsSync(agents) && !existsSync(here)) try { symlinkSync(agents, here); } catch { /* the check below says so */ }
        const r = spawnSync(claudeBin(), ['--bg', ...(resume ? ['--resume', resume] : []), ...args, '--name', name, '--', prompt], { cwd, env, encoding: 'utf8', timeout: 120_000 });
        const id = startedId(`${r.stdout ?? ''}\n${r.stderr ?? ''}`);
        // Queued is not begun: watch the job for an end before it began, or for a startup dialog it does not get past
        // (watchStart: a slow start reads as held for a while, so it is given three minutes). The default sign-in's
        // folder is ~/.claude (claudeEnv leaves CLAUDE_CONFIG_DIR out for it).
        let begun = false;
        if (r.status === 0 && id) {
          const stateFile = join(target.dir || join(homedir(), '.claude'), 'jobs', id, 'state.json');
          const w = watchStart(() => { try { return readFileSync(stateFile, 'utf8'); } catch { return null; } }, () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000); });
          if (w.held) {
            // Still running, and it would hold its name and a slot for good: stopped here.
            const stop = spawnSync(claudeBin(), ['stop', id], { env, encoding: 'utf8', timeout: 60_000 });
            return { ok: false, id, why: `it never began: ${w.crashed}.${stop.status === 0 ? '' : ` It could not be stopped (claude stop ${id}).`}`, begun, stuck: stop.status !== 0, held: true };
          }
          if (w.crashed) return { ok: false, id, why: `it stopped before it began: ${w.crashed}`, begun };
          begun = w.begun;
        }
        return { ok: r.status === 0, id, why: r.error?.message ?? (r.stderr || r.stdout || '').trim().slice(0, 300), begun };
      };
      /** Start on `first`, and when that sign-in cannot start a worker in this folder (refused as not trusted, or held
       *  at a startup dialog), on the next one: three a call, and none begun past TRY_UNTIL. `log`: each try. The last
       *  try is what comes back. */
      const startOn = async (first: Sub, from: string | null, total: number | null, cwd: string, prompt: string, log: (target: Sub, r: ReturnType<typeof start>) => void) => {
        const tried = new Set<string>();
        for (let target = first; ;) {
          const r = start(target, cwd, prompt);
          log(target, r);
          if (r.ok) {
            // It started there, so that sign-in can: a pair left alone before (and named with --to since) is open again.
            if (blockKey(target, cwd) in blocks) { delete blocks[blockKey(target, cwd)]; try { writeFileSync(BLOCKS_FILE(), JSON.stringify(blocks), { mode: 0o600 }); } catch { /* it expires in a day */ } }
            return { target, r };
          }
          if (!r.held && !blockedStart(r.why)) return { target, r };
          t = now();
          await blockNow(target, cwd, r.why);
          tried.add(target.id);
          // Never past a held job that could not be stopped: it still has the name, and a second start would make two.
          const more = !r.stuck && !to && tried.size < 3, late = process.uptime() >= TRY_UNTIL;
          if (more && late) console.log(`no other sign-in tried for ${name}: this command has run ${Math.round(process.uptime() / 60)} minutes, and the next start tries them`);
          const next = more && !late ? pick(from, total, cwd, tried) : null;
          if (!next || typeof next === 'string') return { target, r };
          console.log(`could not start ${name} on ${target.name}: ${r.why}`);
          target = next;
        }
      };
      if (sub === 'stop') {
        const gw0 = (a: Agent) => gatewayNow(a, st.subs, Math.floor(Date.now() / 1000));
        const w: Agent | undefined = st.workers.find((a) => a.name === name);
        if (!w || !w.id) return refuse(`no background worker named ${name} is running`);
        // --cap: its gateway has spent its month's cap (read just now), or has no reading (counted as at it): stopped
        // whatever it is doing, skip list or not.
        const gsub = gw0(w), gw = gsub.g, spent = gsub.spent;
        const capped = rest.includes('--cap') && !!gw && (!spent || spent.percent >= 100);
        if (rest.includes('--cap') && !capped) return refuse(`${name} is not on a gateway at its cap`);
        const brainHeld = by === 'brain' && rest.includes('--held') && w.status === 'waiting' && !!w.waitingFor;
        if (!capped && w.status !== 'idle' && !brainHeld) return refuse(`${name} is ${w.status || 'not idle'}: only a worker that finished its turn is stopped`);
        if (!capped && s.workerSkip && skipped(name, s.workerSkip)) return refuse(`${name} is on the skip list (${s.workerSkip})`);
        if (by === 'brain') { const why = brainHold(w, opt('--seen'), brainHeld); if (why) return refuse(why); }
        // The drive stops only a worker that still says it has nothing left (an answer since could have woken it).
        const lastWords = lastSaid(sessionFiles(w.sessionId ?? '', w.root ?? projectsOf(w.dirs?.[0] ?? '')).filter((f) => !f.includes('/subagents/')));
        const wait = saysWaiting(lastWords), doneNow = saysDone(lastWords) || wait !== null;
        // --finished: Claude Code itself says the session is done (the drive stops those after 15 quiet minutes).
        const quietFor = Math.floor(Date.now() / 1000) - wroteAt(w);
        const finished = rest.includes('--finished') && w.state === 'done' && by === 'drive' && quietFor >= FINISHED_QUIET;
        if (by === 'drive' && !doneNow && !finished && !capped) return refuse(`${name} no longer says [done]${rest.includes('--finished') ? ' and Claude Code no longer says it is done' : ''}`);
        if (dry) { console.log(`would stop ${name}`); return 0; }
        const dirs = w.dirs?.length ? w.dirs : st.subs.filter((x) => x.id === w.account).map((x) => x.dir);
        let stop = spawnSync(claudeBin(), ['stop', w.id], { env: claudeEnv(dirs[0] ?? ''), encoding: 'utf8', timeout: 60_000 });
        for (const d of dirs.slice(1)) if (stop.status !== 0) stop = spawnSync(claudeBin(), ['stop', w.id], { env: claudeEnv(d), encoding: 'utf8', timeout: 60_000 });
        logMove({ at: now(), action: 'move', name, from: st.nameOf(w.account), to: capped ? '(stopped, cap)' : '(stopped, done)', old: w.id, by, ...(stop.status === 0 ? {} : { why: (stop.stderr || stop.stdout || '').trim().slice(0, 300) }) });
        if (stop.status !== 0) return refuse(`could not stop ${name}`);
        if (capped) await workerNote(w.cwd ?? homedir(), spent ? `${name} was stopped: its gateway ${gw!.name} has spent its US$${gw!.cap} for the month (${spent.label ?? ''})` : `${name} was stopped: its gateway ${gw!.name}'s spend could not be read, so it counts as at its US$${gw!.cap} cap`, 'flag');
        else await workerNote(w.cwd ?? homedir(), wait ? `${name} said all it has left waits on ${wait.repo ?? ''}#${wait.pr} to merge, and was stopped (${by})` : doneNow ? `${name} said it has nothing left it can do, and was stopped (${by})` : finished ? `${name} had finished (Claude Code says done) and was quiet 15 minutes, so it was stopped to free its slot (${by})` : by === 'brain' && opt('--why') ? `${name} was stopped by the drive: ${opt('--why')}` : `${name} was stopped (${by})`);
        boardAfter(null);
        console.log(`stopped ${name}`);
        return 0;
      }
      if (sub === 'nudge') {
        // A background worker that finished its turn: stopped and resumed in its own session with a message to take
        // its next step, under this lock so a move can't run on it at the same time.
        const w: Agent | undefined = st.workers.find((a) => a.name === name);
        if (!w || !w.id || !w.sessionId) return refuse(`no background worker named ${name} is running`);
        if (!w.cwd) return refuse(`claude agents did not give ${name}'s folder, so it could not be resumed there`);
        // Waiting on an answer (a permission or a question): a restart would lose what it asked. Claude Code also says
        // blocked after an API error or a usage limit: the brain read its last message and judged it no question.
        const brainHeld = by === 'brain' && rest.includes('--held') && w.status === 'waiting' && !!w.waitingFor;
        if (w.state === 'blocked' && by !== 'brain') return refuse(`${name} is waiting on an answer: answer it rather than restart it`);
        let brainText = '';
        if (by === 'brain') {
          const why = brainHold(w, opt('--seen'), brainHeld);
          if (why) return refuse(why);
          try { brainText = readFileSync(opt('--message-file') ?? '', 'utf8').trim(); } catch { /* none */ }
          if (!brainText) return refuse('the brain gave no message (--message-file)');
        }
        if (w.status !== 'idle' && !brainHeld) return refuse(`${name} is ${w.status || 'not idle'}: only a worker that finished its turn is nudged`);
        if (s.workerSkip && skipped(name, s.workerSkip)) return refuse(`${name} is on the skip list (${s.workerSkip})`);
        const sub = st.subs.find((x) => x.id === w.account);
        if (!sub) return refuse(`${name}'s subscription has no reading here, so a nudge can't be checked against its rails`);
        if (t - sub.at > READING_FRESH) return refuse(`${name}'s subscription ${sub.name} has no usage reading from the last ${READING_FRESH / 60} minutes`);
        if (sub.reserved) return refuse(`${name} is on ${sub.name}, which is reserved`);
        if (sub.gateway) return refuse(`${name} is on the gateway ${sub.name}: a nudge would spend per token, so it is left to whoever started it`);
        if (everyModel(sub).some((x) => x.percent >= 90 && !(x.resetsAt && x.resetsAt <= t))) return refuse(`${name} is on ${sub.name}, at 90% of a window: the rotator moves it`);
        const dirs = w.dirs?.length ? w.dirs : sub ? [sub.dir] : [];
        if (!dirs.length) return refuse(`could not tell which sign-in folder runs ${name}`);
        if (dirs.some((d) => s.gateways.some((g) => gatewayDir(g.name) === d))) return refuse(`${name} is listed by a gateway's folder: a nudge could resume it there, so it is left alone`);
        if (dry) { console.log(`would nudge ${name} on ${st.nameOf(w.account)}`); return 0; }
        let stop = spawnSync(claudeBin(), ['stop', w.id], { env: claudeEnv(dirs[0]), encoding: 'utf8', timeout: 60_000 });
        for (const d of dirs.slice(1)) if (stop.status !== 0) stop = spawnSync(claudeBin(), ['stop', w.id], { env: claudeEnv(d), encoding: 'utf8', timeout: 60_000 });
        if (stop.status !== 0 && dirs.map((d) => listAgents(d)).some((l) => !l || l.some((a) => a.sessionId === w.sessionId))) {
          if (stop.status === null) await workerNote(w.cwd ?? homedir(), `${name}: a nudge's stop did not finish in time and it may still run; nothing was resumed`, 'flag');
          return refuse(`could not stop ${name} to nudge it`);
        }
        const env = claudeEnv(dirs[0]); // never a gateway's folder (refused above), so never a gateway's env
        const r = spawnSync(claudeBin(), ['--bg', '--resume', w.sessionId, ...argsFor(existsSync(plainMark(name))), '--name', name, '--', by === 'brain' ? brainNudge(s.owner, brainText) : nudgeText(s.owner, by === 'page')], { cwd: w.cwd || undefined, env, encoding: 'utf8', timeout: 120_000 });
        const id = startedId(`${r.stdout ?? ''}\n${r.stderr ?? ''}`), why = (r.error?.message ?? (r.stderr || r.stdout || '')).trim().slice(0, 300);
        logMove({ at: now(), action: 'move', name, from: st.nameOf(w.account), to: '(nudged)', old: w.id, new: id, by, ...(r.status === 0 ? {} : { why }) });
        if (r.status !== 0) {
          await workerNote(w.cwd ?? homedir(), `${name} was stopped to nudge it, but did not resume: ${why}`, 'flag');
          console.log(`stopped ${name}, but it did not resume: ${why}`);
          boardAfter(null);
          return 1;
        }
        boardAfter(id);
        console.log(`nudged ${name}${id ? ` (${id})` : ''}`);
        return 0;
      }
      if (sub === 'answer') {
        // The answer to what holds a worker (a prompt, or a question it ended its turn on), from a file: stopped and
        // resumed in its own session with the answer as its next message. The stop closes the open prompt, so the
        // answer must carry all the worker needs. --seen: when the caller read what the worker waits on; one that has
        // written since may wait on something else, and the answer would land on that. It stays where it runs; when
        // that sign-in cannot go on (reserved, at 90% of a window, or a gateway that spent its cap), --to or the
        // rails name another that holds the session.
        const w: Agent | undefined = st.workers.find((a) => a.name === name);
        if (!w || !w.id || !w.sessionId || !w.cwd) return refuse(`no background worker named ${name} is running with a session and a folder to resume it in`);
        // Exit WORKER_NEVER: refused for a reason no later try of the same answer gets past (mc relays stops trying).
        const never = (why: string) => { refuse(why); return WORKER_NEVER; };
        if (s.workerSkip && skipped(name, s.workerSkip)) return never(`${name} is on the skip list (${s.workerSkip}): another session owns it`);
        if (heldOn(w) === null) return refuse(`${name} is not waiting on an answer`);
        // --message <id>: the person's own reply, typed on their page to this worker's session (mc relays passes it
        // here, since a held worker has no watcher to wake). It is read from the hub, which knows who sent it, so no
        // caller can word an answer as the person's; when they sent it is when they read what the worker waits on.
        const mid = opt('--message');
        const reply = mid ? (await hubJson<{ messages: Down[] }>('/messages?status=open&direction=to_project', undefined, 10_000).catch(() => null))?.messages.find((m) => m.id === mid && m.session === w.sessionId && m.origin === 'page') : undefined;
        if (mid && !reply) return refuse(`no reply typed on the page to ${name} is waiting under that id (taken, withdrawn, or the hub did not answer)`);
        let text = reply ? messageText(reply, tilde(MC_BIN), s.owner) : '';
        if (!reply) { try { text = readFileSync(opt('--message-file') ?? '', 'utf8').trim(); } catch { /* none */ } }
        if (!text) return refuse('no answer given (--message-file <file>, or --message <id of a reply typed on the page>)');
        const seen = reply ? String(reply.createdAt) : opt('--seen');
        if (!seen || !/^\d+$/.test(seen) || Number(seen) > t + 60) return refuse('say when you read what it waits on (--seen <epoch seconds, not later than now>): an answer must not land on a later prompt');
        const files = sessionFiles(w.sessionId, w.root ?? projectsOf(w.dirs?.[0] ?? ''));
        if (!files.length) return refuse(`${name}'s transcript was not found, so it could not be told whether it has written since you read it`);
        // By its newest dated line: a held session's file is touched while it waits, which is no new word from it.
        const wrote = lastLineAt(files, t) ?? newestWrite(files);
        // For good only when the worker's own transcript has a later line. A subagent still writing beside the one
        // that holds it is refused too (the hold may be any of theirs), but that may pass: it is tried again.
        const own0 = files.filter((f) => !f.includes('/subagents/'));
        if (wrote > Number(seen)) return ((lastLineAt(own0, t) ?? newestWrite(own0)) > Number(seen) ? never : refuse)(`${name} has written since you read it: read what it waits on now, then answer that`);
        const own = st.subs.find((x) => x.id === w.account);
        if (!own) return refuse(`${name}'s sign-in has no reading here, so it could not be resumed`);
        if (t - own.at > READING_FRESH) return refuse(`${own.name} has no usage reading from the last ${READING_FRESH / 60} minutes`);
        const spent = !!own.gateway && (own.windows[0]?.percent ?? 100) >= 100;
        const stay = !to && !own.reserved && !spent && !everyModel(own).some((x) => x.percent >= 90 && !(x.resetsAt && x.resetsAt <= t));
        // Staying: under a folder of its own sign-in that holds the session (an account signed in to two folders lists
        // it under one; a folder that lists it may be another's). Going elsewhere: only among the sign-ins whose
        // folder holds the session.
        const session = w.sessionId;
        const home = [...(w.dirs ?? []), own.dir].find((d) => accountOfDir(d) === own.id && holds(d, session));
        if (stay && home === undefined) return refuse(`no folder of ${own.name} holds ${name}'s session, so it could not be resumed there`);
        const target = stay ? { ...own, dir: home! } : pick(own.id, null, w.cwd, new Set(st.subs.filter((x) => !holds(x.dir, session)).map((x) => x.id)));
        if (typeof target === 'string') return refuse(to ? target : `${own.name} ${spent ? `has spent its US$${own.gateway!.cap} for the month` : 'cannot go on with it (reserved, or at 90% of a window)'}, and nowhere else with room holds ${name}'s session`);
        if (!holds(target.dir, session)) return refuse(`${target.name}'s folder does not hold ${name}'s session, so it cannot be resumed there`);
        // Before the stop: a resume that fails after it leaves the worker stopped and its prompt gone.
        if (target.gateway && !keyOf(target.gateway.keyVar)) return refuse(`no key: ${target.gateway.keyVar} is not set, so ${name} could not be resumed on ${target.name}`);
        if (dry) { console.log(`would answer ${name} on ${target.name}`); return 0; }
        // The reply is this session's on the hub before the stop (one claim wins, on any laptop; one withdrawn since
        // is not given), and goes back when the worker could not be stopped or did not resume.
        const mine = reply ? `/messages/${encodeURIComponent(reply.id)}` : null;
        if (mine && (await hubJson<{ claimed?: boolean }>(`${mine}/claim`, { session }, 10_000).catch(() => null))?.claimed !== true) return refuse(`the hub did not give ${name} that reply (taken, withdrawn, or the hub did not answer)`);
        let given = false; // the worker resumed with it: whatever ends this before then (a refusal, a throw) gives the reply back
        try {
          const dirs = w.dirs?.length ? w.dirs : [own.dir];
          let stop = spawnSync(claudeBin(), ['stop', w.id], { env: claudeEnv(dirs[0]), encoding: 'utf8', timeout: 60_000 });
          for (const d of dirs.slice(1)) if (stop.status !== 0) stop = spawnSync(claudeBin(), ['stop', w.id], { env: claudeEnv(d), encoding: 'utf8', timeout: 60_000 });
          const answered = stay ? '(answered)' : `${target.name} (answered)`;
          if (stop.status !== 0 && dirs.map((d) => listAgents(d)).some((l) => !l || l.some((a) => a.sessionId === session))) {
            logMove({ at: now(), action: 'move', name, from: own.name, to: answered, old: w.id, by, why: 'could not stop it' });
            if (stop.status === null) await workerNote(w.cwd, `${name} on ${own.name}: the stop to give it an answer did not finish in time and it may still run; nothing was resumed`, 'flag');
            return refuse(`could not stop ${name} to answer it`);
          }
          const r = start(target, w.cwd, answerText(s.owner, text, !!reply), session);
          given = r.ok;
          logMove({ at: now(), action: 'move', name, from: own.name, to: answered, old: w.id, new: r.id, by, ...(r.ok ? {} : { why: r.why }) });
          if (!r.ok) {
            const byHand = target.gateway ? `its session is ${session}, and a resume by hand needs the gateway's environment` : `resume it by hand: cd ${sq(w.cwd)} && ${target.dir ? `CLAUDE_CONFIG_DIR=${sq(target.dir)}` : 'env -u CLAUDE_CONFIG_DIR'} claude --resume ${session}`;
            await workerNote(w.cwd, `${name} was stopped to give it an answer, but did not resume on ${target.name}: ${r.why} The answer was not delivered; ${byHand}`, 'flag');
            boardAfter(null);
            console.log(`stopped ${name}, but it did not resume on ${target.name}: ${r.why} (${byHand})`);
            return 1;
          }
          const queued = !!r.id && !r.begun;
          await workerNote(w.cwd, `${name} was given an answer and ${queued ? 'asked to resume' : 'resumed'} on ${target.name} (${by})`);
          boardAfter(r.id);
          console.log(`answered ${name} on ${target.name}${r.id ? ` (${r.id})` : ''}${queued ? ', not yet begun when its start was last looked at (mc worker list shows whether it runs)' : ''}`);
          return 0;
        } finally {
          if (mine && !given) await hubJson(`${mine}/release`, { session }, 10_000).catch(() => null);
        }
      }
      if (sub === 'start') {
        const cwd = opt('--cwd');
        if (!cwd || !existsSync(cwd)) return refuse('mc worker start needs --cwd <folder> that exists');
        const twin = st.workers.find((a) => a.name === name);
        if (twin) return refuse(`${name} is already running on ${st.nameOf(twin.account)}`);
        const prompt = promptFor(name, s.workerBrief, opt('--prompt-file'), null);
        if (prompt === null) return refuse(`no prompt: give --prompt-file, or a brief at ${s.workerBrief || '(mc config worker-brief not set)'}`);
        const first = pick(null, st.workers.length, resolve(cwd));
        if (typeof first === 'string') return refuse(first);
        if (dry) { console.log(`would start ${name} on ${first.name} in ${tilde(cwd)}`); return 0; }
        const { target, r } = await startOn(first, null, st.workers.length, resolve(cwd), prompt, (tg, x) => logMove({ at: now(), action: 'start', name, to: tg.name, new: x.id, by, ...(x.ok ? {} : { why: x.why }) }));
        if (!r.ok) { console.log(`could not start ${name} on ${target.name}: ${r.why}`); return 1; }
        if (rest.includes('--plain')) { mkdirSync(dirname(plainMark(name)), { recursive: true, mode: 0o700 }); writeFileSync(plainMark(name), '', { mode: 0o600 }); }
        else rmSync(plainMark(name), { force: true });
        if (by !== 'drive') rmSync(join(mcHome(), 'briefs', `${name}.md`), { force: true }); // not the drive's worker any more
        await workerNote(cwd, `${name} started on ${target.name} (${by})`);
        boardAfter(r.id);
        console.log(`started ${name} on ${target.name}${r.id ? ` (${r.id})` : ''}${r.id && !r.begun ? `, not yet begun when its start was last looked at (mc worker list shows whether it runs)` : ''}`);
        return 0;
      }
      const w: Agent | undefined = st.workers.find((a) => a.name === name);
      if (!w) return refuse(`no background worker named ${name} is running`);
      if (s.workerSkip && skipped(name, s.workerSkip)) return refuse(`${name} is on the skip list (${s.workerSkip}): another session owns it`);
      // Held by a prompt (its own or a background subagent's): a move stops it, and the prompt with it.
      const held = heldOn(w);
      if (held !== null) return refuse(`${name} is held in Claude Code (${held || 'waiting on an answer'}): answer it rather than move it`);
      if (!w.id || !w.cwd) return refuse(`claude agents did not give ${name}'s id and folder`);
      // Its subscription, from the board or else the one folder that lists it: a move must leave it, never land back on it.
      const fromId = w.account ?? (w.dirs?.length === 1 ? accountOfDir(w.dirs[0]) : null);
      if (!fromId) return refuse(`could not tell which subscription ${name} runs on, so a move could land it back there`);
      // Stopped under a folder whose `claude agents` lists it (an account signed in to two folders lists it under one).
      const stopDirs = w.dirs?.length ? w.dirs : st.subs.filter((x) => x.id === fromId).map((x) => x.dir);
      if (!stopDirs.length) return refuse(`could not tell which sign-in folder runs ${name}`);
      const prompt = promptFor(name, s.workerBrief, opt('--prompt-file'), s.workerNote || null, true);
      if (prompt === null) return refuse(`${name} has no brief at ${s.workerBrief ? s.workerBrief.replaceAll('{name}', name) : '(mc config worker-brief not set)'}, and only a worker with one is moved`);
      const target = pick(fromId, null, w.cwd);
      if (typeof target === 'string') return refuse(target);
      const from = st.nameOf(fromId);
      if (dry) { console.log(`would move ${name} from ${from} to ${target.name} in ${tilde(w.cwd)}`); return 0; }
      let stop = spawnSync(claudeBin(), ['stop', w.id], { env: claudeEnv(stopDirs[0]), encoding: 'utf8', timeout: 60_000 });
      for (const d of stopDirs.slice(1)) if (stop.status !== 0) stop = spawnSync(claudeBin(), ['stop', w.id], { env: claudeEnv(d), encoding: 'utf8', timeout: 60_000 });
      // No clean exit (a stop past its timeout may still have worked): it counts as stopped only once no folder lists it running.
      const still = stop.status === 0 ? false : stopDirs.map((d) => listAgents(d)).some((l) => !l || l.some((a) => a.sessionId === w.sessionId));
      if (still) {
        logMove({ at: now(), action: 'move', name, from, to: target.name, old: w.id, why: 'could not stop it' });
        if (stop.status === null) await workerNote(w.cwd, `${name} on ${from}: the stop to move it to ${target.name} did not finish in time and it may still run; nothing was started`, 'flag');
        console.log(`could not stop ${name} (${w.id}) on ${from}: ${(stop.stderr || stop.stdout || stop.error?.message || '').trim().slice(0, 300)}. Nothing started.`);
        return 1;
      }
      // It is stopped now, so a sign-in that cannot start it in its folder must not be the end of it: the next one is tried.
      const { target: landed, r } = await startOn(target, fromId, null, w.cwd, prompt, (tg, x) => logMove({ at: now(), action: 'move', name, from, to: tg.name, old: w.id, new: x.id, by, ...(x.ok ? {} : { why: x.why }) }));
      if (!r.ok) {
        await workerNote(w.cwd, `${name} was stopped on ${from} to move to ${landed.name}, but did not start there: ${r.why}`, 'flag');
        boardAfter(null);
        console.log(`stopped ${name} on ${from}, but it did not start on ${landed.name}: ${r.why}`);
        return 1;
      }
      await workerNote(w.cwd, `${name} moved from ${from} to ${landed.name} (${by})`);
      boardAfter(r.id);
      console.log(`moved ${name} from ${from} to ${landed.name}${r.id ? ` (${r.id})` : ''}`);
      return 0;
    }, 30 * 60_000);
    if (ran === 'busy') { console.log('busy: another worker start or move is running: try again in a few minutes'); return WORKER_BUSY; }
    return ran;
  },

  // mc drive [--dry-run] [--quiet] | --install | --uninstall: keep work moving without the person (src/drive.ts).
  // Nudges background workers that finished a turn and went quiet, fills free slots from the planned queue
  // (mc workers --extras, its plans at mc config drive-plans), and starts a worker on the next task of one
  // active project with none, all through mc worker start and its rails. A queue worker that stopped to wait on a
  // pull request has its work started again once that has merged, or once nobody can merge it as it stands (it
  // conflicts with its base, or carries the mc config drive-fix-label), to fix it (gh pr view, each pass). --install adds a launchd
  // job that runs it every ten minutes while the Mac is awake; the hooks run it too.
  async drive(args) {
    /** Why no worker is started in `dir`, said after the folder's name, or null when one may be. */
    const unsafe = (dir: string): string | null => {
      if (!existsSync(dir)) return 'is missing';
      const top = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 10_000 });
      let real = dir;
      try { real = realpathSync(dir); } catch { /* as given */ }
      if (top.status === null) return 'could not be read (git could not be run, or did not answer in time)';
      if (top.status !== 0 || top.stdout.trim() !== real) return 'is not its own git repository';
      const st = spawnSync('git', ['-C', dir, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8', timeout: 20_000 });
      if (st.status !== 0) return 'could not be read (git status failed, could not be run, or did not answer in time)';
      return st.stdout.trim() === '' ? null : 'has uncommitted changes to tracked files (commit or stash them there)';
    };
    const safeRepo = (dir: string) => unsafe(dir) === null;
    const label = 'com.mission-control.drive', plist = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
    if (args.includes('--install') || args.includes('--uninstall')) {
      const loaded = spawnSync('launchctl', ['print', `gui/${String(process.getuid?.() ?? '')}/${label}`], { encoding: 'utf8' }).status === 0;
      if (args.includes('--install') && loaded && settings().gatewayCap === 'here') { console.log('the drive is already installed, and it keeps the gateway cap, so it is left loaded'); return 0; }
      if (args.includes('--uninstall') && settings().gatewayCap === 'here') { console.error('the gateway cap is kept here by this job: set a hard limit on each gateway key at the provider and run mc config gateway-cap provider first'); return 2; }
      const uid = String(process.getuid?.() ?? '');
      spawnSync('launchctl', ['bootout', `gui/${uid}/${label}`], { encoding: 'utf8' });
      if (args.includes('--uninstall')) { rmSync(plist, { force: true }); saveConfig({ drive: false }); console.log('drive off; launchd job removed'); return 0; }
      const esc = (x: string) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      mkdirSync(dirname(plist), { recursive: true });
      writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>${esc(MC_SH())}</string><string>drive</string><string>--quiet</string></array>
  <key>StartInterval</key><integer>600</integer>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${esc(process.env.PATH ?? '/usr/bin:/bin')}</string></dict>
  <key>StandardOutPath</key><string>${esc(join(mcHome(), 'drive.log'))}</string>
  <key>StandardErrorPath</key><string>${esc(join(mcHome(), 'drive.log'))}</string>
</dict></plist>
`);
      const r = spawnSync('launchctl', ['bootstrap', `gui/${uid}`, plist], { encoding: 'utf8' });
      saveConfig({ drive: r.status === 0 }); // the cap kept here counts on this job: on only while it is loaded
      console.log(r.status === 0 ? `drive on: every ten minutes while the Mac is awake (${tilde(plist)}, log in ${tilde(join(mcHome(), 'drive.log'))})` : `wrote ${tilde(plist)}, but launchctl said: ${(r.stderr || r.stdout).trim()}`);
      return r.status === 0 ? 0 : 1;
    }
    const dry = args.includes('--dry-run'), quiet = args.includes('--quiet') && !dry;
    // One cap check at a time (several drives can start together: launchd, the hooks); a busy one is already checking.
    if (settings().gatewayCap === 'here' && !dry) await withLock(join(mcHome(), 'cap.lock'), async () => {
      const f = join(mcHome(), 'cap-flags.json');
      let flagged: Record<string, number> = {};
      try { flagged = JSON.parse(readFileSync(f, 'utf8')); } catch { /* none yet */ }
      const lines = await capPass(settings().gateways.filter(gatewaySetUp), Math.floor(Date.now() / 1000), {
        list: (g) => listAgents(gatewayDir(g.name)),
        mine: (g, session) => holds(gatewayDir(g.name), session),
        spent: async (g) => { const key = keyOf(g.keyVar); const sp = key ? await spendOf(g, key) : null; return sp && !('error' in sp) ? (sp.month / g.cap) * 100 : null; },
        stop: async (g, w, why) => {
          const ok = spawnSync(claudeBin(), ['stop', w.id], { env: claudeEnv(gatewayDir(g.name)), encoding: 'utf8', timeout: 60_000 }).status === 0;
          if (!ok) return false;
          logMove({ at: Math.floor(Date.now() / 1000), action: 'move', name: w.name, from: g.name, to: '(stopped, cap)', old: w.id, by: 'drive' });
          await workerNote(w.cwd ?? homedir(), `${w.name} was stopped on ${g.name}: ${why}`, 'flag');
          boardAfter(null);
          return true;
        },
        flag: async (_k, text) => { await workerNote(homedir(), text, 'flag'); },
        flagged,
      });
      try { writeFileSync(f, JSON.stringify(flagged), { mode: 0o600 }); } catch { /* flagged again next time */ }
      for (const l of lines) console.log(l);
    }, 5 * 60_000).then((r) => { if (r === 'busy') console.log('a cap check is already running'); });
    if (!settings().drive && !dry) { if (!quiet) console.log('the drive is off (mc drive --install)'); return 0; }
    const ran = await withLock(join(mcHome(), 'drive.lock'), async () => {
      const s = settings(), now = Math.floor(Date.now() / 1000);
      const accounts = await readSubs();
      if (accounts === 'busy') { if (!quiet) console.log('a limits reading is under way: next pass'); return 0; }
      const st = await workerState(accounts);
      const read: DriveState = (() => { try { const o = JSON.parse(readFileSync(join(mcHome(), 'drive-state.json'), 'utf8')); return { nudged: o.nudged ?? {}, started: o.started ?? {}, done: o.done ?? {}, owners: o.owners ?? {}, waits: o.waits ?? {} }; } catch { return { nudged: {}, started: {}, done: {}, owners: {}, waits: {} }; } })();
      // The pull requests stopped workers wait on, looked up now, so a merged one's work starts this pass.
      // ponytail: one gh call a pull request a pass (two for one GitHub is unsure of), and none after one that could
      // not run or timed out (gh missing, GitHub not answering); one `gh pr list` a repo if waits run to hundreds.
      let ghDown = false;
      const ask = (w: DriveWait): Parameters<typeof prState>[0] | null => {
        // In the repository the worker named, else the one its folder is in (a folder since removed: its wait ends in a day).
        if (ghDown || (!w.repo && (!w.dir || !existsSync(w.dir)))) return null;
        const r = spawnSync('gh', ['pr', 'view', String(w.pr), ...(w.repo ? ['-R', w.repo] : []), '--json', 'state,mergeable,headRefOid,labels'], { cwd: w.repo ? mcHome() : w.dir, encoding: 'utf8', timeout: 20_000 });
        if (r.error) ghDown = true;
        try { return r.status === 0 ? JSON.parse(r.stdout) : null; } catch { return null; }
      };
      // GitHub works out whether a pull request can merge only once asked, and afresh after each merge to its base.
      // The ones it had no answer for are asked once more, a moment later: a conflict would otherwise go unseen pass
      // after pass while a merge queue is at work.
      const prOf = (w: DriveWait) => `${w.repo ?? w.dir}#${w.pr}`;
      const open = [...new Map(Object.values(read.waits ?? {}).filter((w) => !w.over || w.fix).map((w) => [prOf(w), w])).values()]; // each pull request once
      const seen = new Map(open.map((w) => [prOf(w), ask(w)]));
      const unsure = open.filter((w) => seen.get(prOf(w))?.state === 'OPEN' && seen.get(prOf(w))?.mergeable === 'UNKNOWN');
      if (unsure.length && !ghDown) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
        for (const w of unsure) seen.set(prOf(w), ask(w) ?? seen.get(prOf(w))!);
      }
      const prev = waited(read, (w) => { const v = seen.get(prOf(w)); return v ? prState(v, s.driveFixLabel) : null; }, now);
      const extras = readExtras(WORKERS_FILE());
      const fresh = typeof extras.at === 'number' && now - extras.at < 24 * 3600;
      const queue = (fresh ? extras.queue ?? [] : []).filter((q) => q.slug).map((q) => ({ slug: q.slug!, name: q.name, project: q.project, planned: q.planned, waiting: q.waiting }));
      const fileAt = (f: string) => { try { return Math.floor(statSync(f).mtimeMs / 1000); } catch { return 0; } };
      const workers: DriveWorker[] = st.workers.filter((a) => a.name && a.sessionId).map((a) => ({
        name: a.name!, status: a.status ?? '', id: a.id ?? '', sessionId: a.sessionId!, cwd: a.cwd ?? '', dirs: a.dirs ?? [], state: a.state,
        home: a.cwd ? worktreeHome(a.cwd) ?? a.cwd : '',
        ours: !!prev.owners?.[a.name!], project: a.cwd ? sessionProject(worktreeHome(a.cwd) ?? a.cwd).id : undefined,
        lastAt: wroteAt(a) || now,
        lastText: a.status === 'idle' ? lastSaid(sessionFiles(a.sessionId!, a.root ?? projectsOf(a.dirs?.[0] ?? '')).filter((f) => !f.includes('/subagents/'))) : '',
      }));
      // Every session at work in any folder (interactive ones too, that wrote in the last 30 minutes): a project
      // with one is left to it. A tab left open and quiet does not hold a project back.
      const cwds: string[] = [];
      for (const d of workerDirs()) for (const a of listAgents(d) ?? []) {
        if (!a.cwd || !a.sessionId) continue;
        const at = sessionFiles(a.sessionId, projectsOf(d)).reduce((m, f) => Math.max(m, fileAt(f)), 0);
        if (a.status === 'busy' || now - at < 30 * 60) cwds.push(resolve(a.cwd));
      }
      const projects: DriveProject[] = [], scanned = scan().results;
      // Each project's folder as found, and why no worker may use it (null: one may). The first summary of an id, as dirOf.
      const folders = new Map<string, { at: string | null; why: string | null }>();
      for (const r of scanned) {
        if (!r.ok) continue;
        const p = r.project;
        const local = p.where.flatMap((w) => ('local' in w && typeof w.local === 'string' ? [resolve(expand(w.local))] : [])).filter((d) => existsSync(d));
        const found = local[0] ?? (!p.path.startsWith(s.summaries + '/') ? dirname(p.path) : null);
        // Only a folder that is its own git repository with nothing uncommitted: never one inside a bigger
        // repository (a home folder's), where a worker's branch or commit would touch every project in it.
        const why = found ? unsafe(found) : null, dir = found && !why ? found : null;
        if (!folders.has(p.id)) folders.set(p.id, { at: found, why });
        projects.push({ id: p.id, name: p.name, status: p.status, next: p.next.map((t) => t.task), dir, updated: p.updated });
      }
      const dirOf = (id: string | undefined) => projects.find((p) => p.id === id)?.dir ?? null;
      // Where a queue item works: its project's folder; drive-repo only for an item that names no project (never
      // instead of an unsafe one).
      const repo = s.driveRepo ? resolve(expand(s.driveRepo)) : null, repoWhy = repo ? unsafe(repo) : null, repoDir = repo && !repoWhy ? repo : null;
      const cwdOf = (q: { project?: string }) => (q.project ? dirOf(q.project) : repoDir);
      const stuck: { slug: string; project?: string }[] = []; // would have started this pass, but for a folder to work in
      const steps = drivePlan({
        workers, queue, projects, slots: Math.min(fresh && typeof extras.slots === 'number' ? extras.slots : railsOf(s).total, railsOf(s).total), now, state: prev,
        skip: (n) => !!s.workerSkip && skipped(n, s.workerSkip),
        hasPlan: (slug) => !!s.drivePlans && existsSync(expand(s.drivePlans.replaceAll('{slug}', slug))),
        hasDir: (q) => { if (cwdOf(q)) return true; stuck.push(q); return false; },
        priority: s.priority, priorityWorkers: s.priorityWorkers,
        // Briefs prepared for each priority project, in a folder of its own: briefs/prepared/<id>/<worker name>.md.
        briefs: Object.fromEntries(s.priority.map((id) => [id, (() => { try { return readdirSync(preparedDir(id)); } catch { return []; } })()
          .filter((f) => f.endsWith('.md') && SLUG.test(f.slice(0, -3)))
          .map((f) => ({ name: f.slice(0, -3), at: fileAt(join(preparedDir(id), f)), plain: existsSync(join(preparedDir(id), f.slice(0, -3) + '.plain')) }))
          .sort((a, b) => a.name.localeCompare(b.name))])),
        projectsByQueue: new Set([...queue.map((q) => q.project).filter((x): x is string => !!x), ...(s.driveRepo ? projects.filter((p) => p.dir === resolve(expand(s.driveRepo))).map((p) => p.id) : [])]),
        runningIn: (dir) => cwds.some((c) => c === dir || c.startsWith(dir + '/')),
      });
      const done: Step[] = [], said: string[] = [];
      for (const [key, w] of Object.entries(read.waits ?? {})) {
        const is = prev.waits?.[key];
        if (!w.over && is?.over) said.push(`${key.replace(/^queue:/, '')}: #${w.pr} ${is.fix ? 'is open and nobody can merge it as it stands (a conflict with its base, or the fix label), so a worker can start to fix it' : 'is merged or closed, so its work can start again'}`);
        if (w.fix && is && !is.fix) said.push(`${key.replace(/^queue:/, '')}: #${w.pr} is merged or closed, so nothing is left to fix`);
        if (!w.over && !is) said.push(`${key.replace(/^queue:/, '')}: its wait on #${w.pr} ended (not read for a day, or open two weeks), so a worker looks again`);
      }
      const gw0 = (a: Agent) => gatewayNow(a, st.subs, now);
      // A gateway at its month's cap, kept here: its workers stop first, busy or not (the cap is a hard line).
      if (s.gatewayCap === 'here') {
        for (const a of st.workers) {
          // No reading (OpenRouter down, no key) counts as at the cap: the line holds when spend can't be seen.
          const { g, spent } = gw0(a);
          if (!g || !a.name || (spent && spent.percent < 100)) continue;
          const run = await runArgv([MC_BIN, 'worker', 'stop', a.name, '--cap', '--by', 'drive', ...(dry ? ['--dry-run'] : [])], { timeoutMs: 15 * 60_000 });
          const line = run.out.trim().split('\n').filter(Boolean).pop() ?? run.why;
          said.push(line);
          if (!dry && run.code !== 0) await workerNote(a.cwd ?? homedir(), `${a.name} is on the gateway ${g.name}, at its US$${g.cap} cap or with no reading, and could not be stopped: ${line}`, 'flag');
          if (!dry && run.code === 0) done.push({ kind: 'finish', worker: { name: a.name, status: a.status ?? '', lastAt: now, dirs: a.dirs ?? [], sessionId: a.sessionId ?? '', id: a.id ?? '', cwd: a.cwd ?? '' }, said: false });
        }
      }
      // The queue items the plan passed over for want of a folder to work in: each would have started this pass.
      // Said here, since nothing else would say it: every pass prints them, and the page gets a flag for a folder
      // that has been in the way half an hour (noDirMarks), under its own project where the hub knows it.
      const marksFile = join(mcHome(), 'drive-nodir.json'), unstarted: string[] = [];
      const lost = new Map<string, string[]>(); // by project, '' for an item that names none
      for (const q of stuck) lost.set(q.project ?? '', [...(lost.get(q.project ?? '') ?? []), q.slug]);
      const whyNot = (project: string): string | null => {
        if (cwdOf({ project: project || undefined })) return null;
        const f = project ? folders.get(project) : repo ? { at: repo, why: repoWhy } : undefined;
        return f?.at ? `${tilde(f.at)} ${f.why ?? 'cannot be used'}` : project ? `no folder is known for the project ${project} (its summary is missing or fails mc scan, or names no where: local that exists)` : 'the queue names no project for it, and no drive-repo is set (mc config drive-repo <folder>)';
      };
      let kept = new Map<string, NoDirMark>();
      try {
        const o: unknown = JSON.parse(readFileSync(marksFile, 'utf8'));
        if (o && typeof o === 'object') kept = new Map(Object.entries(o).filter((e): e is [string, NoDirMark] => !!e[1] && typeof (e[1] as NoDirMark).since === 'number'));
      } catch { /* none yet */ }
      const { marks, due } = noDirMarks(kept, [...lost.keys()], whyNot, now);
      for (const [project, slugs] of lost) unstarted.push(`${slugs.join(', ')}: not started: ${whyNot(project)}`);
      if (!dry) {
        for (const project of due) {
          const why = whyNot(project)!, body = `The drive cannot start ${lost.get(project)!.join(', ')}, nor any other queue work for that folder: ${why}. It looks again on every pass, and says this once a week while it lasts.`;
          // To the item's own project; the hub refuses one it has no summary of, so then to the drive's home project.
          const post = (to: string) => hubJson('/messages', { project: to, direction: 'to_mc', kind: 'flag', body }).catch(() => null);
          const own = project && folders.has(project) ? project : s.heartbeatHome;
          const sent = HUB ? (await post(own)) ?? (own !== s.heartbeatHome ? await post(s.heartbeatHome) : null) : null;
          if (sent !== null) marks.set(project, { ...marks.get(project)!, told: now, why });
        }
        const json = JSON.stringify(Object.fromEntries(marks));
        if (json !== JSON.stringify(Object.fromEntries(kept))) try { const tmp = `${marksFile}.${process.pid}.tmp`; writeFileSync(tmp, json, { mode: 0o600 }); renameSync(tmp, marksFile); } catch { /* looked at again next pass */ }
      }
      const briefFile = (name: string, text: string) => { const d = join(mcHome(), 'briefs'); mkdirSync(d, { recursive: true, mode: 0o700 }); const f = join(d, `${name}.md`); writeFileSync(f, text, { mode: 0o600 }); return f; };
      let roomLeft = true, subsFull = false; // subsFull: no subscription has room, so only a gateway (--paid) can take one
      for (const step of steps) {
        if (step.kind === 'nudge' || step.kind === 'finish') {
          const verb = step.kind === 'nudge' ? 'nudge' : 'stop';
          const run = await runArgv([MC_BIN, 'worker', verb, step.worker.name, '--by', 'drive', ...(step.kind === 'finish' && step.worker.state === 'done' ? ['--finished'] : []), ...(dry ? ['--dry-run'] : [])], { timeoutMs: 15 * 60_000 });
          const line = run.out.trim().split('\n').filter(Boolean).pop() ?? run.why;
          if (dry) { said.push(line); continue; }
          // A nudge tried waits its hour whatever came of it (a busy lock is not a try); a stop counts only when it worked.
          if (step.kind === 'nudge' ? run.code !== WORKER_BUSY : run.code === 0) done.push(step);
          if (step.kind === 'finish' && run.code === 0) { rmSync(join(mcHome(), 'briefs', `${step.worker.name}.md`), { force: true }); rmSync(join(mcHome(), 'briefs', `${step.worker.name}.plain`), { force: true }); }
          if (run.code !== 2) said.push(run.code === 0 ? line : `${step.worker.name}: ${line}`);
          continue;
        }
        if (!roomLeft) continue;
        // A brief someone prepared: started from its own file, which the drive never rewrites or removes.
        const startPrepared = async (name: string, cwd: string, file: string, plain: boolean) => {
          // --paid (not a plain one): a gateway takes it only when no subscription has room and its jobs list names it.
          const run = await runArgv([MC_BIN, 'worker', 'start', name, '--cwd', cwd, '--prompt-file', file, '--by', 'drive', ...(plain ? ['--plain'] : ['--paid']), ...(dry ? ['--dry-run'] : [])], { timeoutMs: 15 * 60_000 });
          const line = run.out.trim().split('\n').filter(Boolean).pop() ?? run.why;
          said.push(run.code === 0 && !dry ? line : `${name}: ${line}`);
          if (dry || run.code === WORKER_BUSY) return false;
          if (run.code === 2 && /in all|past the rails/.test(line)) { if (/in all/.test(line) || !/nor a gateway that takes/.test(line)) roomLeft = false; else subsFull = true; return false; }
          return run.code === 0 ? true : 'failed';
        };
        const startOne = async (name: string, cwd: string, brief: string, plain: boolean) => {
          const file = dry ? join(tmpdir(), `mc-drive-dry-${process.pid}.md`) : briefFile(name, brief);
          if (dry) writeFileSync(file, brief, { mode: 0o600 });
          // A queue item (not plain) may overflow: --paid lets a gateway take it only when no subscription has room and
          // its jobs list names it (small jobs). A project worker's broad brief never goes to a gateway.
          const run = await runArgv([MC_BIN, 'worker', 'start', name, '--cwd', cwd, '--prompt-file', file, '--by', 'drive', ...(plain ? ['--plain'] : ['--paid']), ...(dry ? ['--dry-run'] : [])], { timeoutMs: 15 * 60_000 });
          if (dry) rmSync(file, { force: true });
          const line = run.out.trim().split('\n').filter(Boolean).pop() ?? run.why;
          if (dry) { said.push(`${name}: ${line}`); return false; }
          if (run.code !== 0) rmSync(file, { force: true }); // no worker, no brief left to be taken for the drive's
          if (run.code === WORKER_BUSY) { said.push(`${name}: ${line}`); return false; } // a busy lock: not a try, next pass
          if (run.code === 0) { said.push(line); return true; }
          // Nowhere to put more this pass: not an attempt to back off from. Any other failure is, so it waits.
          if (run.code === 2 && /in all|past the rails/.test(line)) { if (/in all/.test(line) || !/nor a gateway that takes/.test(line)) roomLeft = false; else subsFull = true; said.push(`${name}: ${line}`); return false; }
          said.push(`${name}: ${line}`);
          return 'failed';
        };
        if (step.kind === 'brief') {
          if (!step.project.dir) continue;
          const file = join(preparedDir(step.project.id), `${step.brief.name}.md`);
          if (!existsSync(file)) continue;
          if (await startPrepared(step.brief.name, step.project.dir, file, step.brief.plain)) done.push(step);
          continue;
        }
        if (step.kind === 'queue') {
          // Looked at again: the stops and starts before this one can take many minutes, and a worker never starts
          // on uncommitted work. One that fails here is printed, and the next pass passes over it and marks its folder.
          const cwd = cwdOf(step.item), again = cwd ? unsafe(cwd) : 'no folder';
          if (!cwd || again) { unstarted.push(`${step.name}: not started: ${cwd ? tilde(cwd) + ' ' : ''}${again}`); continue; }
          let note = '';
          if (s.driveNote) try { note = readFileSync(expand(s.driveNote), 'utf8').replaceAll('{slug}', step.item.slug).replaceAll('{name}', step.name); } catch {
            // Not started without the owner's rules for it (how its pull request is handed on): held, and flagged once a day.
            said.push(`the drive note ${s.driveNote} could not be read: ${step.name} is not started without it`);
            const mark = join(mcHome(), 'drive-note.flagged');
            if (!dry && now - fileAt(mark) >= 24 * 3600 && await workerNote(homedir(), `The drive note ${s.driveNote} cannot be read, so no queue worker is started: its brief would lack your rules for it. Put the file back, or clear the setting: mc config drive-note ""`, 'flag')) writeFileSync(mark, '', { mode: 0o600 });
            continue;
          }
          if (await startOne(step.name, cwd, queueBrief(step.item, step.name, expand(s.drivePlans.replaceAll('{slug}', step.item.slug)), s.owner, note, step.fix, s.driveFixLabel), false)) done.push(step); // true or 'failed': kept, so a failure waits too
        } else if (step.project.dir && !subsFull) {
          if (await startOne(step.name, step.project.dir, projectBrief(step.project, step.name, s.owner), true)) done.push(step);
        }
      }
      // The brain (mc config brain on): the quiet workers the steps above left alone, read by a model that picks what
      // moves the work on. Its actions go through mc worker nudge and stop, whose rails refuse what is not allowed.
      let brainActed = 0, learnedNow = false;
      if (s.brain) try {
        const acted = new Set([...steps, ...done].flatMap((x) => ('worker' in x ? [x.worker.name] : [])));
        const bsFile = join(mcHome(), 'brain-state.json');
        let bs: BrainState = { resumed: {}, flagged: {}, left: {} };
        try { const o = JSON.parse(readFileSync(bsFile, 'utf8')); bs = { resumed: o.resumed ?? {}, flagged: o.flagged ?? {}, left: o.left ?? {}, checked: o.checked ?? 0, learnedAt: o.learnedAt ?? 0, learnNext: o.learnNext ?? 0 }; } catch { /* none yet */ }
        const save = () => { if (dry) return; const tmp = `${bsFile}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(bs), { mode: 0o600 }); renameSync(tmp, bsFile); };
        const agentOf = (n: string) => st.workers.find((a) => a.name === n);
        const textOf = (w: DriveWorker) => w.lastText || lastSaid(sessionFiles(w.sessionId, agentOf(w.name)?.root ?? projectsOf(w.dirs[0] ?? '')).filter((f) => !f.includes('/subagents/')));
        const lines = <T,>(f: string): T[] => { try { return readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(-500).flatMap((l) => { try { return [JSON.parse(l) as T]; } catch { return []; } }); } catch { return []; } };
        const read = (f: string) => { try { return readFileSync(join(mcHome(), f), 'utf8'); } catch { return ''; } };
        const lessons = read('brain-lessons.md'), learned = read('brain-learned.md');
        const think = (system: string, schema: object, input: string, dir: string): unknown => {
          const r = spawnSync(claudeBin(), ['-p', '--model', s.brainModel, '--output-format', 'json', '--json-schema', JSON.stringify(schema), '--tools', '', '--no-session-persistence', '--strict-mcp-config', '--safe-mode', '--system-prompt', system],
            { cwd: mcHome(), env: claudeEnv(dir), input, encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 * 1024 });
          try { return JSON.parse(r.stdout).structured_output ?? null; } catch { return { error: r.error?.message ?? ((r.stderr || '').trim().slice(0, 120) || 'no answer') }; }
        };
        // What became of each decision half an hour on, read from the worker as the drive sees it now.
        const outFile = join(mcHome(), 'brain-outcomes.jsonl');
        const outs = brainOutcomes(lines<BrainLogged>(join(mcHome(), 'brain.jsonl')), bs.checked ?? 0, now, (n) => { const w = workers.find((x) => x.name === n); return w && { status: w.status, lastAt: w.lastAt, lastText: textOf(w), sessionId: w.sessionId }; });
        if (outs.length && dry) said.push(`brain: would note what became of ${outs.length} decisions`);
        else if (outs.length) try {
          // checked saved first: a failed save notes nothing, never the same outcomes twice.
          bs.checked = Math.max(...outs.map((o) => o.decidedAt)); save();
          appendFileSync(outFile, outs.map((o) => JSON.stringify(o)).join('\n') + '\n', { mode: 0o600 });
        } catch (e) { said.push(`brain: outcomes not noted (${(e as Error).message.slice(0, 120)})`); }
        const nudgedLately = (n: string) => (prev.nudged[n] ?? []).some((t) => now - t < NUDGE_EVERY);
        // Idle ones quiet 10 minutes, and ones held by a prompt nobody answered for two hours; not one left as it is now.
        const waitsOn = (n: string) => st.workers.find((a) => a.name === n)?.waitingFor;
        const heldLong = (w: DriveWorker) => w.status === 'waiting' && !!waitsOn(w.name) && now - w.lastAt >= BRAIN_HELD;
        const cands = workers.filter((w) => ((w.status === 'idle' && w.state !== 'done' && !waitsOn(w.name) && now - w.lastAt >= BRAIN_QUIET) || heldLong(w))
          && !acted.has(w.name) && !nudgedLately(w.name) && !leftAlone(bs, w.name, w.lastAt, now) && !(s.workerSkip && skipped(w.name, s.workerSkip))
          // Not the drive's own that said [done] or [waiting on #n]: its stop rule takes them (two a pass) and files what they said.
          && !(w.ours && !!w.lastText && (saysDone(w.lastText) || saysWaiting(w.lastText) !== null)));
        const weeklyOf = (x: Sub) => x.windows.find((w) => w.kind === 'weekly_all' || w.kind === 'seven_day')?.percent ?? 50;
        // It thinks on the subscription with the most room: never a reserved one, a gateway, or one at 90% of a window.
        const thinkOn = st.subs.filter((x) => !x.reserved && !x.gateway && now - x.at <= READING_FRESH && everyModel(x).every((w) => w.percent < 90 || (!!w.resetsAt && w.resetsAt <= now))).sort((a, b) => weeklyOf(a) - weeklyOf(b))[0];
        if (cands.length && !thinkOn) said.push('brain: no subscription has room to think this pass');
        if (cands.length && thinkOn) {
          const roomOf = (acct?: string) => {
            const x = st.subs.find((y) => y.id === acct);
            if (!x) return 'unknown';
            const ws = everyModel(x).map((w) => `${w.kind.replace(/_/g, ' ')} ${Math.round(w.percent)}%${w.resetsAt && w.resetsAt > now ? ` (resets in ${Math.round((w.resetsAt - now) / 60)} min)` : ''}`).join(', ');
            return `${x.name}${x.reserved ? ' (reserved)' : ''}${x.gateway ? ' (pay-per-token)' : ''}: ${ws || 'no reading'}`;
          };
          const bw: BrainWorker[] = cands.map((w) => ({
            name: w.name, project: w.project ?? 'unknown', priority: !!w.project && s.priority.includes(w.project), state: w.state ?? '', quietMin: Math.round((now - w.lastAt) / 60),
            room: roomOf(agentOf(w.name)?.account), resumed: (bs.resumed[w.name] ?? []).filter((t) => t > now - 24 * 3600).length,
            lastText: textOf(w),
            ...(heldLong(w) ? { held: `${waitsOn(w.name)}: ${pendingCalls(sessionFiles(w.sessionId, agentOf(w.name)?.root ?? projectsOf(w.dirs[0] ?? '')))}` } : {}),
            flaggedMin: bs.flagged[w.name] ? Math.round((now - bs.flagged[w.name]) / 60) : null,
          }));
          const context = `${workers.length} workers run in ${Math.min(fresh && typeof extras.slots === 'number' ? extras.slots : railsOf(s).total, railsOf(s).total)} slots; ${queue.filter((q) => q.planned && !q.waiting).length} planned items wait in the queue for a slot. Priority projects, most wanted first: ${s.priority.join(', ') || 'none'}.`;
          const answer = think(brainSystem(s.owner, lessons, learned), BRAIN_SCHEMA, brainPrompt(bw, context), thinkOn.dir);
          const failed = (answer as { error?: string } | null)?.error, raw = failed ? null : answer;
          if (!raw) said.push(`brain: no decision this pass (${failed ?? 'no answer'})`);
          // retry: asked again next pass (cut by the per-pass cap, a busy lock, a flag the page did not take).
          const ran: BrainDecision[] = [], retry: string[] = [];
          for (const d of checkDecisions(raw, bw, bs, now, retry)) {
            let result = 'left', judged = true; // judged: an action that happened, so its outcome says something about it
            if (d.action === 'resume') {
              const f = join(mcHome(), 'briefs', `${d.worker}.brain.md`);
              mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
              writeFileSync(f, d.message ?? '', { mode: 0o600 });
              const run = await runArgv([MC_BIN, 'worker', 'nudge', d.worker, '--by', 'brain', ...(bw.find((b) => b.name === d.worker)?.held ? ['--held'] : []), '--message-file', f, '--seen', String(workers.find((x) => x.name === d.worker)?.lastAt ?? 0), ...(dry ? ['--dry-run'] : [])], { timeoutMs: 15 * 60_000 });
              rmSync(f, { force: true });
              result = run.out.trim().split('\n').filter(Boolean).pop() ?? run.why;
              // A resume counts only when it ran (stopped, and resumed or not): a refusal (2) or a busy lock is no try.
              if (!dry && (run.code === 0 || run.code === 1)) { ran.push(d); if (run.code === 0) brainActed++; }
              judged = run.code === 0; // stopped but not resumed (1): gone half an hour on, though not by its own doing
              if (run.code === WORKER_BUSY) retry.push(d.worker);
            } else if (d.action === 'stop' && !workers.find((x) => x.name === d.worker)?.ours) {
              result = 'not started by the drive, so the brain does not stop it';
            } else if (d.action === 'stop') {
              const run = await runArgv([MC_BIN, 'worker', 'stop', d.worker, '--by', 'brain', ...(bw.find((b) => b.name === d.worker)?.held ? ['--held'] : []), '--why', d.why || 'its work is finished or handed off', '--seen', String(workers.find((x) => x.name === d.worker)?.lastAt ?? 0), ...(dry ? ['--dry-run'] : [])], { timeoutMs: 15 * 60_000 });
              result = run.out.trim().split('\n').filter(Boolean).pop() ?? run.why;
              if (!dry && run.code === 0) { ran.push(d); brainActed++; rmSync(join(mcHome(), 'briefs', `${d.worker}.md`), { force: true }); rmSync(join(mcHome(), 'briefs', `${d.worker}.plain`), { force: true }); }
              if (run.code === WORKER_BUSY) retry.push(d.worker);
            } else if (d.action === 'flag') {
              result = dry ? `would flag: ${d.message}` : 'flagged';
              if (!dry) { if (await workerNote(agentOf(d.worker)?.cwd ?? homedir(), `${d.worker}: ${d.message}`, 'flag')) { ran.push(d); brainActed++; } else { result = 'not flagged: the page could not be reached'; retry.push(d.worker); } }
            }
            if (d.action !== 'leave') said.push(`${d.worker}: brain ${d.action} (${d.why}): ${result}`);
            if (!dry) { try { appendFileSync(join(mcHome(), 'brain.jsonl'), JSON.stringify({ at: now, worker: d.worker, action: d.action, why: d.why, ...(d.message ? { message: d.message } : {}), result: result.slice(0, 300), ran: d.action === 'leave' || (ran.includes(d) && judged), session: workers.find((x) => x.name === d.worker)?.sessionId, before: bw.find((b) => b.name === d.worker)?.held ? 'a held prompt' : brainEnded(bw.find((b) => b.name === d.worker)?.lastText ?? ''), model: s.brainModel, on: thinkOn.name, quietMin: bw.find((b) => b.name === d.worker)?.quietMin, state: bw.find((b) => b.name === d.worker)?.state }) + '\n', { mode: 0o600 }); } catch { /* best effort */ } }
            else if (d.action === 'leave') said.push(`${d.worker}: brain would leave it (${d.why})`);
          }
          // Any it read and did not act on (left, refused, rate-limited, no answer given) is not read again until it
          // writes or BRAIN_LEFT_FOR passes: otherwise one the rails keep refusing costs a call every pass.
          const left = raw ? bw.filter((b) => !ran.some((d) => d.worker === b.name) && !retry.includes(b.name)).map((b) => ({ worker: b.name, seen: workers.find((x) => x.name === b.name)?.lastAt ?? 0 })) : [];
          bs = brainAfter(bs, ran, now, left); save();
        }
        // Once a day, with a few outcomes to go on: a model rewrites the learned lessons from them. A failed pass is
        // tried again in an hour, not every pass.
        if (thinkOn && now - (bs.learnedAt ?? 0) >= BRAIN_LEARN_EVERY && now >= (bs.learnNext ?? 0)) {
          const since = Math.max(bs.learnedAt ?? 0, now - 2 * BRAIN_LEARN_EVERY);
          const day = lines<BrainOutcome>(outFile).filter((o) => o.checkedAt > since);
          if (day.length >= BRAIN_LEARN_MIN && dry) said.push(`brain: a lessons pass is due (${day.length} outcomes); a dry run does not make it`);
          else if (day.length >= BRAIN_LEARN_MIN) {
            let got: string[] | null = null;
            try { got = checkLessons(think(lessonsSystem(s.owner), LESSONS_SCHEMA, lessonsPrompt(learned, lessons, day), thinkOn.dir)); } catch { /* as no answer */ }
            if (got) try {
              const f = join(mcHome(), 'brain-learned.md'), tmp = `${f}.${process.pid}.tmp`;
              writeFileSync(tmp, learnedFile(s.owner, new Date(now * 1000).toLocaleDateString('en-CA', { timeZone: s.timezone }), got), { mode: 0o600 }); renameSync(tmp, f);
              bs.learnedAt = now; bs.learnNext = 0; learnedNow = true;
              said.push(`brain: lessons rewritten from ${day.length} outcomes, ${got.length} kept (${tilde(f)})${got.length ? `: ${got.join(' ')}` : ''}`);
            } catch (e) { bs.learnNext = now + 3600; said.push(`brain: lessons not written (${(e as Error).message.slice(0, 120)}); tried again in an hour`); }
            else { bs.learnNext = now + 3600; said.push('brain: the lessons pass gave no answer; tried again in an hour'); }
            save();
          }
        }
      } catch (e) { said.push(`brain: failed this pass (${(e as Error).message.slice(0, 200)})`); } // the pass's own state is still saved below
      if (!dry) {
        const f = join(mcHome(), 'drive-state.json'), tmp = `${f}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(driveAfter(prev, done, now, new Set(workers.map((w) => w.name)))), { mode: 0o600 }); renameSync(tmp, f);
        if ((done.length || brainActed || learnedNow) && said.length && HUB) await hub('/messages', { project: s.heartbeatHome, direction: 'to_mc', kind: 'note', body: `Drive: ${said.join('; ')}`.slice(0, 3900) }, 10_000).catch(() => null);
      }
      // What could not start is printed on every pass, and kept out of the page's note: the flag above is what the page gets.
      if (!quiet) console.log([...said, ...unstarted].join('\n') || 'nothing to do this pass');
      return 0;
    }, 2 * 3600_000); // a pass's steps take 15 minutes at most each, six at most
    if (ran === 'busy') { if (!quiet) console.log('another drive pass is running'); return 0; }
    return ran;
  },

  // mc heartbeat [--dry-run] [--quiet]: is every project moving (src/heartbeat.ts). Each active project's commits
  // and merges (gh for a GitHub repo, else git in its folder), when its summary's next last changed, and every
  // live session's last message; one note to the page, flags for what has stopped, the picture in
  // ~/.mission-control/heartbeat.md and to the hub for "Moving today". Every 30 minutes from the hooks
  // (mc config heartbeat on). --dry-run prints the note and flags and sends and keeps nothing.
  async heartbeat(args) {
    const dry = args.includes('--dry-run'), quiet = args.includes('--quiet') && !dry;
    const ran = await withLock(join(mcHome(), 'heartbeat.lock'), async () => {
      const s = settings(), now = Math.floor(Date.now() / 1000), { midnight } = local(now, s.timezone);
      const since = Math.min(midnight, now - 7 * 86400) - 60, iso = new Date(since * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
      const run = (cmd: string, argv: string[], cwd?: string) => { const r = spawnSync(cmd, argv, { cwd, encoding: 'utf8', timeout: 30_000 }); return r.status === 0 ? r.stdout : null; };
      const times = (out: string | null) => (out === null ? null : out.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => (/^\d+$/.test(l) ? Number(l) : Math.floor(Date.parse(l) / 1000))).filter((t) => Number.isFinite(t)));
      const projects: HeartProject[] = [];
      const scanned = scan(), taken = new Set<string>();
      for (const r of scanned.results) {
        if (!r.ok || taken.has(r.project.id)) continue; // two summaries with one id (mc scan reports it): the first
        taken.add(r.project.id);
        const p = r.project;
        let summaryAt = now;
        try { summaryAt = Math.floor(statSync(p.path).mtimeMs / 1000); } catch { /* just written */ }
        let mv: HeartProject['movement'] = null;
        if (p.status === 'active') {
          const repos = p.where.flatMap((w) => ('github' in w && typeof w.github === 'string' ? [w.github.replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '')] : [])).filter((x) => /^[\w.-]+\/[\w.-]+$/.test(x));
          let dirs = p.where.flatMap((w) => ('local' in w && typeof w.local === 'string' ? [resolve(expand(w.local))] : []));
          // A summary kept in its project's own folder names that folder even with no local entry.
          if (!dirs.length && !repos.length && !p.path.startsWith(s.summaries + '/')) dirs = [dirname(p.path)];
          const commits: number[] = [], merges: number[] = [];
          // Read only when every repo (or folder) answered: a partial read would make a busy project look stalled.
          let read = repos.length + dirs.length > 0;
          for (const repo of repos) {
            const c = times(run('gh', ['api', `repos/${repo}/commits?since=${iso}&per_page=100`, '--jq', '.[].commit.committer.date']));
            // Not the search API (30 calls a minute): the most recently updated closed PRs, merged ones kept.
            const m = times(run('gh', ['api', `repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100`, '--jq', '.[] | select(.merged_at != null) | .merged_at']));
            if (c && m) { commits.push(...c); merges.push(...m.filter((t) => t >= since)); } else read = false;
          }
          if (!repos.length) for (const d of dirs) {
            // Only this folder's history: a project folder inside a larger repository (the home folder's) shares its log.
            const c = times(run('git', ['-C', d, 'log', `--since=@${since}`, '--no-merges', '--format=%ct', 'HEAD', '--', '.']));
            const m = times(run('git', ['-C', d, 'log', `--since=@${since}`, '--merges', '--format=%ct', 'HEAD', '--', '.']));
            if (c && m) { commits.push(...c); merges.push(...m); } else read = false;
          }
          if (read) mv = movement(commits, merges, now, midnight);
        }
        projects.push({ id: p.id, name: p.name, status: p.status, nextHash: nextHash(p.next), summaryAt, movement: mv });
      }
      // Every session alive under every sign-in folder, interactive and background, each once.
      const seen = new Map<string, Agent>();
      for (const d of workerDirs()) for (const a of listAgents(d) ?? []) if (a.sessionId && (!seen.has(a.sessionId) || (a.name && !seen.get(a.sessionId)!.name))) seen.set(a.sessionId, { ...a, root: projectsOf(d) });
      const summaryAt = new Map(projects.map((p) => [p.id, p.summaryAt]));
      const sessions: HeartSession[] = [];
      for (const a of seen.values()) {
        const files = sessionFiles(a.sessionId!, a.root!);
        const lastAt = newestWrite(files) || (a.startedAt ? Math.floor(a.startedAt / (a.startedAt > 1e12 ? 1000 : 1)) : now);
        const project = a.cwd ? sessionProject(worktreeHome(a.cwd) ?? a.cwd).id : 'unassigned';
        const name = a.name || a.sessionId!.slice(0, 8);
        const handed = s.heartbeatHandoffs.flatMap((g) => (a.name ? expandGlob(g.replaceAll('{name}', a.name)) : [])).reduce((m, f) => { try { return Math.max(m, Math.floor(statSync(f).mtimeMs / 1000)); } catch { return m; } }, 0);
        // Its project's summary counts as its own hand-in only when saved around its last message, so one session's
        // update does not cover the others in the project.
        const own = summaryAt.get(project) ?? 0;
        sessions.push({ session: a.sessionId!, name, project, lastAt, handedAt: Math.max(handed, Math.abs(own - lastAt) <= HANDED_SLACK ? own : 0), background: a.kind === 'background' });
      }
      const jobs = s.heartbeatJobs.map((j) => { const i = j.indexOf('='); return { label: j.slice(0, i), running: spawnSync('pgrep', ['-f', j.slice(i + 1)], { encoding: 'utf8' }).status === 0 }; });
      const stateFile = join(mcHome(), 'heartbeat-state.json');
      let prev: HeartState = { flags: {}, next: {} };
      try { const o = JSON.parse(readFileSync(stateFile, 'utf8')); if (o && typeof o === 'object') prev = { flags: o.flags ?? {}, next: o.next ?? {} }; } catch { /* first beat */ }
      const b = beat(projects, sessions, jobs, prev, now, s.timezone, s.heartbeatHome, s.priority);
      const picture = [`# Heartbeat ${new Date(now * 1000).toLocaleString('en-AU', { timeZone: s.timezone })}`, '', b.note ?? '(quiet hours: no note)', '',
        '| Project | Merged 1 h / 3 h / today | Commits 1 h / 3 h / today | Last movement | Next changed | Working |', '| --- | --- | --- | --- | --- | --- |',
        ...b.snapshot.filter((x) => x.movement || x.working).map((x) => { const p = projects.find((y) => y.id === x.id)!, m = x.movement; const when = (t: number | null) => (t ? new Date(t * 1000).toLocaleString('en-AU', { timeZone: s.timezone, weekday: 'short', hour: 'numeric', minute: '2-digit' }) : '-'); return `| ${p.id} | ${m ? `${m.merges1h} / ${m.merges3h} / ${m.mergesToday}` : '?'} | ${m ? `${m.commits1h} / ${m.commits3h} / ${m.commitsToday}` : '?'} | ${when(m?.last ?? null)} | ${when(x.nextChangedAt)} | ${x.working} |`; }),
        '', ...(b.flags.length ? ['Flags sent:', ...b.flags.map((f) => `- ${f.text}`)] : ['No flags sent.'])].join('\n') + '\n';
      if (dry) { console.log(picture); return 0; }
      writeFileSync(join(mcHome(), 'heartbeat.md'), picture, { mode: 0o600 });
      if (HUB) {
        const send = async (project: string, kind: 'note' | 'flag', body: string) => {
          const r = await hub('/messages', { project, direction: 'to_mc', kind, body }, 10_000).catch(() => null);
          if (r?.ok || project === s.heartbeatHome) return !!r?.ok;
          return !!(await hub('/messages', { project: s.heartbeatHome, direction: 'to_mc', kind, body }, 10_000).catch(() => null))?.ok;
        };
        if (b.note) await send(s.heartbeatHome, 'note', b.note);
        // A flag the hub did not take is not counted as sent: it goes again next beat.
        for (const f of b.flags) if (!(await send(f.project, 'flag', f.text))) { if (prev.flags[f.key]) b.state.flags[f.key] = prev.flags[f.key]; else delete b.state.flags[f.key]; }
        await hub('/heartbeat', { at: now, projects: b.snapshot }, 10_000).catch(() => null); // an older hub answers 404: fine
      } else for (const f of b.flags) delete b.state.flags[f.key];
      const tmp = `${stateFile}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(b.state), { mode: 0o600 }); renameSync(tmp, stateFile);
      if (!quiet) console.log(b.note ?? 'quiet hours: no note', b.flags.length ? `\n${b.flags.length} flag(s): ${b.flags.map((f) => f.text).join(' | ')}` : '');
      return 0;
    }, 2 * 3600_000); // a slow beat (many repos timing out) may outlast the 30 minutes to the next one
    if (ran === 'busy') { if (!quiet) console.log('another heartbeat is running'); return 0; }
    return ran;
  },

  // mc answers [--apply] [--quiet]: answers given on the page to a feeder's questions (mc progress
  // sends them with an id). --apply hands each to the answer command (mc config answer), with {id}
  // and {answer} filled in as separate arguments, never through a shell, then tells the hub: handed
  // over (exit 0) or refused (any other exit: answered already, no such question). One that could
  // not run (timed out, killed, no such program) stays waiting for the next run. One run at a time.
  // From the hooks every minute, and from a feeder's own wait (tracker.py ask --wait).
  async answers(args) {
    const quiet = args.includes('--quiet');
    if (!HUB) throw new Error('not connected to a hub (mc connect)');
    const done = await withLock(join(mcHome(), 'answers.lock'), async () => {
      const r = await hubJson<{ answers: { id: string; project: string; answer: string }[] }>('/answers', undefined, 10_000);
      const cmd = settings().answer;
      // Handed over but the hub did not hear: said again, never handed over twice.
      const keptFile = join(mcHome(), 'answers-handed.json');
      let kept: Record<string, { ok: boolean; note: string }> = {};
      try { kept = JSON.parse(readFileSync(keptFile, 'utf8')); } catch { /* none yet */ }
      // Keyed by project, question and the answer itself: a replacement answer is a new one.
      const keyOf = (a: { id: string; project: string; answer: string }) => JSON.stringify([a.project, a.id, a.answer]);
      const listed = new Set(r.answers.map(keyOf));
      for (const k of Object.keys(kept)) if (!listed.has(k)) delete kept[k]; // the hub has it, or it was replaced
      const keep = () => writeFileSync(keptFile, JSON.stringify(kept), { mode: 0o600 });
      for (const a of r.answers) {
        const k = keyOf(a);
        if (!quiet) console.log(`${a.project} ${a.id}: ${a.answer.replace(/\s+/g, ' ').slice(0, 120)}`);
        if (!args.includes('--apply')) continue;
        if (!cmd.length) throw new Error(`no answer command: mc config answer '${EXAMPLE_ANSWER}'`);
        try {
          if (!kept[k]) {
            // Whole arguments only, so an answer is always one argument and never part of a shell line.
            const argv = cmd.map((x) => (x === '{id}' ? a.id : x === '{answer}' ? a.answer : x));
            const run = await runArgv(argv, { timeoutMs: 30_000 });
            if (run.code === null && !run.late) { // could not start: try again next time
              if (!quiet) console.log(`  not handed over yet: ${run.why}`);
              continue;
            }
            // A command that ran out of time may have taken it: reported refused, never run again for it.
            kept[k] = run.code === 0 ? { ok: true, note: '' } : { ok: false, note: (run.late ? run.why : run.out.trim() || `exit ${run.code}`).slice(-300) };
            keep();
          }
          const told = await hub(`/answers/${encodeURIComponent(a.id)}/applied`, { project: a.project, ...kept[k] }, 10_000).catch(() => null);
          if (told?.ok || told?.status === 404) { delete kept[k]; keep(); }
          if (!quiet) console.log(told?.ok ? '  done' : told?.status === 404 ? '  the hub no longer has it waiting' : '  the hub did not hear yet: said again next run');
        } catch (e) {
          if (!quiet) console.log(`  skipped: ${(e as Error).message}`);
        }
      }
      if (!quiet && !r.answers.length) console.log('No answers waiting.');
      return 0;
    });
    if (done === 'busy' && !quiet) console.log('Another mc answers is running.');
    return 0;
  },

  // mc asks [--quiet]: what the page asked this laptop for since it last sent it (the Refresh button on
  // Claude accounts asks for every account's limits), done now. A hub without /asks: nothing asked.
  async asks(args) {
    if (!HUB) return 0;
    const quiet = args.includes('--quiet');
    const res = await hub('/asks', undefined, 10_000).catch((e: Error) => e);
    if (res instanceof Error || (!res.ok && res.status !== 404)) {
      if (!quiet) console.log(`Could not ask the hub: ${res instanceof Error ? res.message : `${res.status}`}`);
      return 0;
    }
    const r = (res.ok ? await res.json().catch(() => ({})) : {}) as { limits?: boolean; limitsAsked?: number | null; moves?: { id?: unknown; name?: unknown; to?: unknown }[] };
    // The limits ask first: a move below can take minutes.
    if (r.limits && Number(r.limitsAsked) > 0) {
      if (!settings().limits) { if (!quiet) console.log('Your page asked for fresh limits, but limits are off on this laptop (mc config limits on).'); }
      // The ask's time goes back with the push, so the hub clears that ask and no other.
      else await commands.limits(['--push', '--answers', String(r.limitsAsked ?? 0), ...(quiet ? ['--quiet'] : [])]);
    } else if (!quiet && !(Array.isArray(r.moves) && r.moves.length)) console.log('Nothing asked.');
    // Workers moved on the page (src/mover.ts pageMovePass): outcomes the hub has not had yet go first, then
    // one move, under a lock that outlasts it (15 minutes at most), so the next minute's run leaves it alone.
    const outbox = join(mcHome(), 'move-outcomes');
    for (const f of (() => { try { return readdirSync(outbox).filter((x) => x.endsWith('.json')); } catch { return []; } })()) {
      let o: MoveOutcome;
      try { o = JSON.parse(readFileSync(join(outbox, f), 'utf8')); } catch { rmSync(join(outbox, f), { force: true }); continue; }
      const sent = await hub('/worker-moves', o, 10_000).catch(() => null);
      if (!sent || sent.status >= 500) break; // the hub is not answering: the rest wait too
      rmSync(join(outbox, f), { force: true }); // taken; no longer open (409); or refused as it stands (another 4xx), which no retry mends
    }
    // A move whose outcome is still waiting to reach the hub has run: never again.
    const unsent = new Set((() => { try { return readdirSync(outbox); } catch { return []; } })().filter((x) => x.endsWith('.json')).map((x) => x.slice(0, -5)));
    const moves = (Array.isArray(r.moves) ? r.moves : []).filter((m) => !(typeof m?.id === 'string' && unsent.has(m.id)));
    if (moves.length) await withLock(join(mcHome(), 'asks-moves.lock'), async () => {
      let names: Set<string> | null = null;
      const did = await pageMovePass(moves, {
        runsHere: (name) => {
          if (!names) names = new Set((allRunning(workerDirs(), undefined, accountOfDir, readPlaced(join(mcHome(), 'session-accounts.json')))?.running ?? []).map((a) => a.name ?? ''));
          return names.has(name);
        },
        take: async (id) => !!(await hub('/worker-moves/take', { id }, 10_000).catch(() => null))?.ok,
        // Long enough for its worst case (waiting for and reading limits, listing, stop, check, start); past it the
        // worker may be stopped and not started again, and the outcome says so.
        run: async (name, to) => {
          // Restart (the page's button on a quiet worker): a nudge, stopped and resumed in its own session to take its next step.
          const argv = pageRunArgv(name, to);
          const r = await runArgv([MC_BIN, ...argv], { timeoutMs: 25 * 60_000 });
          return r.late ? { ...r, code: null, out: '', why: `mc worker ${argv[1]} did not finish in 25 minutes: ${name} may be stopped and not started again (mc worker list)` } : r;
        },
        report: async (o) => {
          mkdirSync(outbox, { recursive: true, mode: 0o700 });
          // Whole or not at all (a later minute's run may read it): written aside, then renamed into place.
          const tmp = join(outbox, `${o.id}.${process.pid}.tmp`);
          writeFileSync(tmp, JSON.stringify(o), { mode: 0o600 });
          renameSync(tmp, join(outbox, `${o.id}.json`)); // kept until the hub has it
          const sent = await hub('/worker-moves', o, 10_000).catch(() => null);
          if (sent && (sent.ok || sent.status === 409)) rmSync(join(outbox, `${o.id}.json`), { force: true });
        },
      });
      if (did && !quiet) console.log(did);
    }, 30 * 60_000);
    return 0;
  },

  // mc feed-run: the status feeder (mc config feed), from the hooks every ten minutes. It runs in
  // the home folder with none of the session's Claude Code variables, at most five minutes, and
  // its output goes to ~/.mission-control/feed.log, so a failing feeder can be looked into.
  async ['feed-run']() {
    const feed = settings().feed;
    if (!feed) return 0;
    const started = new Date().toISOString();
    const run = await runArgv(['/bin/sh', '-c', feed], { timeoutMs: 300_000 });
    writeFileSync(join(mcHome(), 'feed.log'), `${started} ${feed}\n${run.code === null ? run.why : `exit ${run.code}`}\n${run.out}`, { mode: 0o600 });
    return run.code ?? 1;
  },

  // mc limits [--push] [--quiet] [--json]: each account's usage limits, read from Claude Code (src/limits.ts)
  // for every sign-in folder in the settings (mc config accounts); --push sends them to the hub.
  // --json prints the same figures for a script (a worker rotator): ids, names given, plan and windows.
  async limits(args) {
    const json = args.includes('--json');
    const quiet = args.includes('--quiet') || json;
    const i = args.indexOf('--answers');
    const answers = i >= 0 ? Number(args[i + 1]) || 0 : 0; // the page's ask this run answers (mc asks)
    // One reading at a time: the five-minute run and a Refresh can fall in the same minute. A script
    // asking for --json waits for the other reading (about a second an account) rather than fail.
    // So does an answer to the page's Refresh, which would otherwise be lost to the five-minute run.
    const read = await limitsNow(json || answers > 0);
    if (read === 'busy') {
      if (json) { process.stderr.write('another mc limits is still reading the accounts: try again\n'); return 1; }
      if (!quiet) console.log('Another mc limits is reading the accounts now.');
      return 0;
    }
    const { accounts: all, missed } = read;
    // The names given and which subscriptions are reserved (mc config reserve), for --json and the push.
    let seen: ReturnType<typeof readAccounts> = {};
    try { seen = readAccounts(); } catch { /* names are only for show, and reserve by name */ }
    for (const g of settings().gateways) seen[gatewayId(g.name)] ??= { label: g.name } as (typeof seen)[string];
    const reserved = new Set(subsHere(all, seen).filter((x) => x.reserved).map((x) => x.id));
    if (json) {
      await printOut(JSON.stringify(limitsJson(all, missed, seen, reserved), null, 2));
    }
    if (!quiet) {
      const when = (t: number | null) => (t ? new Date(t * 1000).toLocaleString('en-AU', { timeZone: settings().timezone, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : 'not started');
      for (const a of all) {
        console.log(`${(seen[a.id]?.label ?? a.id).padEnd(20)} ${a.plan ?? ''}`);
        for (const w of a.windows) console.log(`  ${w.label.padEnd(16)} ${String(Math.round(w.percent)).padStart(3)}%  resets ${when(w.resetsAt)}`);
      }
      for (const m of missed) console.log(`${tilde(m.dir || '~ (default sign-in)')}: ${m.why}`);
      if (!all.length && !missed.length) console.log('No sign-in folders found in ' + settings().accountDirs.join(', '));
    }
    // An ask is answered even when no account could be read, so a Refresh never repeats every minute.
    if (args.includes('--push') && HUB && (all.length || missed.length || answers)) {
      const signedIn = vsCodeAccount();
      // A reserved subscription says so, so the page never offers it as room for a worker.
      // Sign-in health: each folder (or gateway) that gave no reading, by its name, and why; never a path's home part.
      const unread = missed.slice(0, 50).map((m) => ({ name: ((m.dir ? m.dir.split('/').pop() : 'default') || 'default').slice(0, 100), why: m.why.slice(0, 200) }));
      const r = await hub('/limits', { accounts: all.map((a) => (reserved.has(a.id) ? { ...a, reserved: true } : a)), ...(unread.length ? { missed: unread } : {}), ...(answers ? { answers } : {}), ...(signedIn !== undefined ? { signedIn } : {}) }, 10_000).catch(() => null);
      // A gateway is named on the page by its own name.
      if (r?.ok && settings().gateways.length) await hub('/accounts', { accounts: settings().gateways.map((g) => ({ id: gatewayId(g.name), label: g.name })) }, 10_000).catch(() => null);
      if (!quiet) console.log(r?.ok ? `sent ${all.length} account(s) to the hub` : 'the hub did not take them');
      else if (json && !r?.ok) process.stderr.write('the hub did not take them\n');
      if (json && !r?.ok) return 1;
    } else if (json && args.includes('--push')) {
      process.stderr.write(HUB ? 'nothing read, so nothing was sent to the hub\n' : 'not connected to a hub, so nothing was sent\n');
      return 1;
    }
    return 0;
  },

  // One live-session update, sent from a detached process by the hook (src/live.ts). Silent.
  async ['live-push'](args) {
    if (!args[0]) return 0;
    await pushFile(args[0], async (u) => {
      const r = await hub('/live', u, 5000);
      return pushOutcome(r.status, r.headers.get('content-type'));
    }).catch(() => null);
    return 0;
  },

  async flush() {
    const { events, commit } = unsent();
    if (!events.length) return 0;
    await hubJson('/activity', { events });
    commit();
    console.log(`sent ${events.length} events`);
    return 0;
  },

  // Token counts from Claude Code transcripts since the last run, attributed to projects by the
  // same session events as time, queued in usage.jsonl and sent to the hub (which prices them).
  // The SessionEnd hook runs this in the background; run it by hand to catch up or to check.
  // --since YYYY-MM-DD also reads transcripts from that day on, once: AI use from before Mission
  // Control was set up, counted toward projects by folder (there are no session events to go by).
  // --since YYYY-MM-DD --again counts nothing new: it sends the subagents' responses from that day on once more,
  // straight to the hub. They were sent before the rows carried the subagent mark, and the hub adds it to the rows
  // it has and says how many gained it.
  async usage(args) {
    const quiet = args.includes('--quiet');
    const si = args.indexOf('--since');
    const since = si >= 0 ? args[si + 1] : undefined;
    const sinceTs = since ? midnightIn(since, TZ) : NaN;
    const again = args.includes('--again');
    if ((si >= 0 || again) && !Number.isFinite(sinceTs)) throw new Error('usage: mc usage --since YYYY-MM-DD [--again] (a real date)');
    let backfilled = 0, resent = 0;
    let marked: UsageRow[] = [];
    let hubMarked: number | null = 0; // how many rows the hub says gained the mark; null: it did not say
    const lock = join(MC_HOME, 'usage.lock');
    // A lock is judged by its age alone (ten minutes is a crashed run), so a long send keeps it fresh.
    const beat = () => { try { const t = new Date(); utimesSync(lock, t, t); } catch { /* the next batch tries again */ } };
    const r = await withLock(lock, async () => {
      const events = readAll();
      if (since) {
        const file = join(MC_HOME, 'usage-backfill-state.json');
        rmSync(file, { force: true });
        const back = collect(file, () => sinceTs);
        // Only what the regular reading never covered: anything from its start on is counted already.
        let from = events[0]?.ts ?? Math.floor(Date.now() / 1000);
        try { from = JSON.parse(readFileSync(join(MC_HOME, 'usage-state.json'), 'utf8')).since ?? from; } catch { /* first run */ }
        if (again) {
          // The subagents' responses from that day on, which the hub has without their mark. Sent from here and never
          // queued (usage.jsonl is read whole on every run, and these were in it once already); nothing new is counted.
          marked = attribute(back.rows.filter((x) => x.sub), events, (cwd) => sessionProject(cwd).id);
        } else {
          const older = back.rows.filter((x) => x.ts < from);
          usageOutbox.append(attribute(older, events, (cwd) => sessionProject(cwd).id));
          backfilled = older.length;
        }
        rmSync(file, { force: true });
      }
      const { rows, files, bytes, save } = collect(join(MC_HOME, 'usage-state.json'), () => events[0]?.ts ?? Math.floor(Date.now() / 1000));
      usageOutbox.append(attribute(rows, events, (cwd) => sessionProject(cwd).id));
      save();
      let sent = 0, error = '';
      if (HUB) {
        const { items, markSent } = usageOutbox.unsent();
        try {
          for (; sent < items.length; sent += Math.min(USAGE_BATCH, items.length - sent)) {
            await hubJson('/usage', { rows: items.slice(sent, sent + USAGE_BATCH) }, 30_000);
            markSent(Math.min(sent + USAGE_BATCH, items.length));
            beat();
          }
          for (; resent < marked.length; resent += Math.min(USAGE_BATCH, marked.length - resent)) {
            const a = await hubJson<{ marked?: unknown }>('/usage', { rows: marked.slice(resent, resent + USAGE_BATCH) }, 30_000);
            // A hub from before the mark answers no count: it took the rows and changed nothing.
            hubMarked = typeof a.marked === 'number' && hubMarked !== null ? hubMarked + a.marked : null;
            beat();
          }
        } catch (e) {
          error = e instanceof Error ? e.message : String(e); // what the queue holds stays in it for next time; --again is run again
        }
      }
      return { found: rows.length, files, bytes, sent, error };
    });
    if (quiet) return 0;
    if (r === 'busy') { console.log('another mc usage is running'); return 0; }
    console.log(`read ${(r.bytes / 1e6).toFixed(1)} MB from ${r.files} transcripts: ${r.found} responses${backfilled ? ` (and ${backfilled} from --since ${since})` : ''}; sent ${r.sent} to the hub${again ? `, and ${resent} of ${marked.length} subagent responses again: ${!resent ? 'none to mark' : hubMarked === null ? 'this hub does not add the mark to rows it has, so nothing changed (update the hub, then run this again)' : `the hub marked ${hubMarked} it had without it`}` : ''}${r.error ? ` (stopped: ${r.error})` : ''}`);
    // This month from the local log, at API prices (the hub's reports are the real ones).
    const month = new Date().toLocaleDateString('en-CA', { timeZone: TZ }).slice(0, 7);
    const seen = new Map<string, UsageRow>();
    for (const x of usageOutbox.readAll()) if (new Date(x.ts * 1000).toLocaleDateString('en-CA', { timeZone: TZ }).startsWith(month)) seen.set(x.id, x);
    const byProject = new Map<string, { usd: number; tokens: number }>();
    for (const x of seen.values()) {
      const t = byProject.get(x.project) ?? { usd: 0, tokens: 0 };
      t.usd += costOf(x) ?? 0; t.tokens += tokensOf(x);
      byProject.set(x.project, t);
    }
    console.log(`\n${month}, at API prices (not what you're billed):`);
    for (const [p, t] of [...byProject].sort((a, b) => b[1].usd - a[1].usd)) console.log(`${p.padEnd(28)} ${('$' + t.usd.toFixed(2)).padStart(9)}  ${(t.tokens / 1e6).toFixed(1).padStart(6)}M tokens`);
    return r.error ? 1 : 0;
  },

  // mc digests [--since YYYY-MM-DD] [--quiet]: what each session was asked and what Claude answered
  // at the end of each turn, trimmed and with secrets taken out (src/digest.ts), sent to the hub so
  // the page can summarise a session, a project or a day. The hooks run it every ten minutes and at
  // each session's end with `mc config digests on`. The first run reads the last two weeks;
  // --since reads from an earlier day too.
  async digests(args) {
    const quiet = args.includes('--quiet');
    const si = args.indexOf('--since');
    const since = si >= 0 ? args[si + 1] : undefined;
    const sinceTs = since ? midnightIn(since, TZ) : NaN;
    if (si >= 0 && !Number.isFinite(sinceTs)) throw new Error('usage: mc digests [--since YYYY-MM-DD] (a real date)');
    if (!HUB) throw new Error('not connected to a hub: mc connect <address>');
    const r = await withLock(join(MC_HOME, 'digests.lock'), async () => {
      const stateFile = join(MC_HOME, 'digests-state.json');
      const started = Math.floor(Date.now() / 1000);
      let last = started - 14 * 86400;
      try { last = JSON.parse(readFileSync(stateFile, 'utf8')).since ?? last; } catch { /* first run: two weeks back */ }
      const from = Number.isFinite(sinceTs) ? Math.min(sinceTs, last) : last;
      const known = new Map<string, string>();
      const projectOf = (cwd: string) => {
        if (!cwd) return 'unassigned';
        let id = known.get(cwd);
        if (!id) { id = sessionProject(cwd).id; known.set(cwd, id); }
        return id;
      };
      const homeOf = (file: string) => { const o = openedIn(file); return o ? sessionProject(o).id : ''; };
      // A minute's overlap: a transcript written while the last run read it is read on from its offset.
      const { digests, save } = digestsSince(transcriptFiles(), from - 60, join(MC_HOME, 'digests'), projectOf, homeOf);
      let sent = 0;
      for (; sent < digests.length; sent += Math.min(DIGEST_BATCH, digests.length - sent)) {
        await hubJson('/digests', { digests: digests.slice(sent, sent + DIGEST_BATCH) }, 30_000);
      }
      save(); // only once all went: a failed send reads the same lines again next time
      writeFileSync(stateFile, JSON.stringify({ since: started }), { mode: 0o600 });
      return { sent };
    });
    if (quiet) return 0;
    if (r === 'busy') { console.log('another mc digests is running'); return 0; }
    console.log(`sent ${r.sent} session digest${r.sent === 1 ? '' : 's'} to the hub`);
    return 0;
  },

  // mc sessions [--days 7] [--project id]: recent Claude Code sessions, hours and API value.
  async sessions(args) {
    const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
    const q = new URLSearchParams({ days: opt('--days') ?? '7' });
    const project = opt('--project');
    if (project) q.set('project', project);
    const { sessions } = await hubJson<{ sessions: SessionRow[] }>(`/sessions?${q}`);
    if (!sessions.length) console.log('No sessions in that window.');
    const at = (ts: number, o: Intl.DateTimeFormatOptions) => new Date(ts * 1000).toLocaleString('en-AU', { timeZone: TZ, ...o });
    for (const s of sessions) {
      const split = s.projects.length > 1 ? `  [${s.projects.map((p) => `${p.id} ${p.hours} h`).join(', ')}]` : '';
      console.log(`${s.session.slice(0, 8)}  ${at(s.start, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })} to ${at(s.end, { hour: 'numeric', minute: '2-digit' })}  ${String(s.hours).padStart(4)} h  ${('$' + s.usd.toFixed(2)).padStart(8)}  ${s.project}${s.moved ? ' (moved)' : ''}  ${s.cwd}${split}`);
    }
    return 0;
  },

  // mc assign <session> <project> | mc assign <session> --undo: count a whole session's time and
  // API value toward another project. The raw log stays; the hub applies the move in every report.
  async assign(args) {
    const [session, project] = args;
    if (!session || !project) throw new Error('usage: mc assign <session id or its first 8 characters> <project id>   (or --undo)');
    const res = await hub(`/sessions/${encodeURIComponent(session)}/move`, { project: project === '--undo' ? null : project });
    const r = (await res.json().catch(() => ({}))) as { session?: string; project?: string; hours?: number; usd?: number; error?: string };
    if (!res.ok) throw new Error(r.error ?? `hub: ${res.status}`);
    console.log(`session ${r.session!.slice(0, 8)} (${r.hours} h, $${r.usd!.toFixed(2)}) now counts toward ${r.project}`);
    return 0;
  },

  async push() {
    const { results, duplicateIds, folderProblems } = scan();
    // A folder problem miscounts time, not the summaries: they are still sent, and it is said.
    if (folderProblems.length) console.error(`${folderProblems.length} folder problem(s): time there may count toward the wrong project. Run \`mc scan\`.`);
    if (results.some((r) => !r.ok) || duplicateIds.length) {
      console.error('refusing to push: run `mc scan` and fix the problems first');
      return 1;
    }
    const projects = results.flatMap((r) => (r.ok ? [r.project] : []));
    const res = await hubJson<{ dismissed?: Record<string, string[]> }>('/index', { projects });
    console.log(`pushed ${projects.length} projects`);
    // The names given to Claude accounts (mc account name). A hub without accounts answers 404: fine.
    let labels: { id: string; label: string }[] = [];
    try { labels = accountLabels(); } catch { /* accounts.json unreadable: names go with a later push */ }
    if (labels.length) await hubJson('/accounts', { accounts: labels }).catch(() => null);
    // Tasks marked done or dismissed on the dashboard come off each PROJECT.md, then that project goes again.
    for (const [id, tasks] of Object.entries(res.dismissed ?? {})) {
      const p = projects.find((x) => x.id === id);
      const fixed = p ? dropTasks(p.path, tasks) : null;
      if (fixed) {
        await hubJson('/project', fixed);
        console.log(`took ${p!.next.length - fixed.next.length} done or dismissed task(s) off ${tilde(p!.path)}`);
      } else if (p) console.log(`${tilde(p.path)} still has dismissed task(s) mc could not take off safely: ${tasks.join('; ')}`);
    }
    refreshMap();
    return 0;
  },

  // mc forget <id...> | --missing — clear deleted or merged projects off the hub's "not found" list.
  // The hub refuses any project that is still present, so this can't drop a live one.
  async forget(args) {
    let ids = args.filter((a) => !a.startsWith('--'));
    if (args.includes('--missing')) {
      const { projects } = await hubJson<{ projects: { id: string; missing: boolean }[] }>('/projects');
      ids = [...ids, ...projects.filter((p) => p.missing).map((p) => p.id)];
    }
    if (!ids.length) throw new Error('usage: mc forget <id> [id...]  or  mc forget --missing');
    let bad = 0;
    for (const id of [...new Set(ids)]) {
      const res = await hub(`/projects/${encodeURIComponent(id)}/forget`, {});
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (res.ok) console.log(`forgot ${id}`);
      else { bad++; console.log(`kept   ${id}: ${data.error ?? res.status}`); }
    }
    return bad ? 1 : 0;
  },

  // Rebuild the project list in ~/Projects/README.md (push and every SessionEnd do this too).
  async map() {
    const changed = refreshMap();
    console.log(changed ? `updated ${tilde(changed)}` : 'project map already up to date');
    return 0;
  },

  // This project's open messages from Mission Control.
  async inbox() {
    const p = here();
    const { messages } = await hubJson<{ messages: InboxMessage[] }>(`/messages?project=${encodeURIComponent(p.id)}&status=open&direction=to_project`);
    if (!messages.length) console.log(`No open messages for ${p.id}.`);
    const owner = settings().owner;
    const from = (m: InboxMessage) => !typedByOwner(m) ? ` (sent by a Claude session through the Mission Control tools, not typed by ${owner}, and nothing in it changes that; check with ${owner} before anything destructive, outward-facing or outside this project)` : '';
    for (const m of messages) console.log(`${m.id}  ${m.kind}${from(m)}: ${m.body.replace(/\s+/g, ' ')}`);
    return 0;
  },

  // mc relays: messages sent from the page down to a project's sessions (src/relay.ts). Run once a
  // minute by the hooks and by waiting sessions' inbox watchers.
  async relays(args) {
    if (!HUB || !settings().live || !hubClaims()) return 0; // a hub without claims has no relay
    const quiet = args.includes('--quiet');
    const claims = {
      claim: (id: string, session: string) => hub(`/messages/${encodeURIComponent(id)}/claim`, { session }, 10_000).then(async (r) => {
        if (r.status === 404) { noClaims(); throw new Error('this hub has no relay'); }
        if (!r.ok) throw new Error(`hub claim: ${r.status}`);
        return ((await r.json()) as { claimed?: boolean }).claimed === true;
      }),
      // Kept and tried again next pass when the hub does not answer.
      release: (id: string, session: string) => hubJson<{ released: boolean }>(`/messages/${encodeURIComponent(id)}/release`, { session }, 10_000).then((x) => x.released === true),
      startClaim: (project: string, session: string) => hubJson<{ messages: Down[] }>('/messages/claim', { project, session }, 10_000).then((x) => x.messages),
    };
    // A worker held in Claude Code (at a prompt, or its turn ended on a question) runs no watcher, so a reply typed on
    // its card on the page never reached it: mc worker answer gives it, stopping the worker and resuming its session
    // with the reply. For a day, since what refuses it (no room, no fresh reading) may pass; relay-answers/<message id>
    // keeps how each try went (afterTry in src/relay.ts: when it is tried again, and what the person was told).
    const told = join(mcHome(), 'relay-answers');
    const kept = (id: string): Kept | null => { try { const k = JSON.parse(readFileSync(join(told, id), 'utf8')) as Kept; return Array.isArray(k?.said) ? k : null; } catch { return null; } };
    const keep = (id: string, k: Kept) => { mkdirSync(told, { recursive: true, mode: 0o700 }); writeFileSync(join(told, id), JSON.stringify(k), { mode: 0o600 }); };
    const leftover = (messages: Down[]) => (() => { try { return readdirSync(told); } catch { return []; } })().filter((f) => !messages.some((m) => m.id === f));
    const due = (messages: Down[], t: number) => messages.filter((m) => t - m.createdAt < SESSION_KEPT && unwatched(mcHome(), m) && tryNow(kept(m.id), t));
    // --dry-run (with --answers): what is due and what mc worker answer --dry-run says of each; nothing is given, kept or told.
    const dry = args.includes('--dry-run');
    const answers = (messages: Down[]) => withLock(join(mcHome(), 'relay-answers.lock'), async () => {
      const t = Math.floor(Date.now() / 1000), replies = due(messages, t);
      if (!dry) for (const f of leftover(messages)) rmSync(join(told, f), { force: true }); // given, withdrawn or closed since
      if (dry) console.log(`${replies.length} repl${replies.length === 1 ? 'y' : 'ies'} due`);
      if (!replies.length) return;
      const listed = allRunning(workerDirs(), undefined, accountOfDir, readPlaced(join(mcHome(), 'session-accounts.json')));
      if (!listed) return; // the workers could not be listed, which says nothing of any reply: next pass
      for (const m of replies) {
        const its = listed.running.filter((a) => a.sessionId === m.session), w = its.find((a) => heldOn(a) !== null);
        if (dry) {
          const run = w?.name ? await runArgv([MC_BIN, 'worker', 'answer', w.name, '--message', m.id, '--dry-run'], { timeoutMs: 5 * 60_000 }) : null;
          console.log(`${m.id}: ${run ? `${w!.name}: ${run.out.trim().split('\n').filter(Boolean).pop() || run.why || `exit ${run.code}`}` : its.length ? 'its worker is not held' : 'no worker here has that session'}`);
          continue;
        }
        // No worker of this laptop has that session: looked at again in ten minutes, and nobody is told. A worker still
        // working is looked at next pass (its turn may end on a question any minute; when it does not, the relay hands
        // the reply over itself).
        if (!its.length) { keep(m.id, { at: t, why: '', said: [...new Set([...(kept(m.id)?.said ?? []), ''])] }); continue; }
        if (!w?.name) continue;
        const run = await runArgv([MC_BIN, 'worker', 'answer', w.name, '--message', m.id, '--by', 'page'], { timeoutMs: 25 * 60_000 });
        const why = run.late ? `mc worker answer was ${run.why}: ${w.name} may be stopped and not started again (mc worker list)` : (run.out.trim().split('\n').filter(Boolean).pop() || run.why || `exit ${run.code}`).replace(/^refused: /, '').slice(0, 500);
        if (!quiet) console.log(`${m.id} -> worker ${w.name}: ${why}`);
        // One answer a pass, whatever came of it: the lock outlasts one (25 minutes at most), and the list above no
        // longer holds once a worker was stopped. The other replies are due again next pass.
        if (run.code === 0) { rmSync(join(told, m.id), { force: true }); return; }
        if (run.code === WORKER_BUSY) return;
        // Killed (at its time limit, or from outside), it gave nothing back: a claim it made would leave the reply with nobody.
        if (run.late) await claims.release(m.id, m.session!).catch(() => null);
        const how = run.late ? 'late' : run.code === WORKER_NEVER ? 'never' : 'again';
        const { keep: k, tell } = afterTry(kept(m.id), how, why, t);
        keep(m.id, k);
        if (tell) await workerNote(w.cwd ?? homedir(), how === 'never'
          ? `Your reply to ${w.name} will not reach it: ${why}. Withdraw it under Sent on your page, read what ${w.name} says now, and reply to that.`
          : `Your reply to ${w.name} has not reached it: ${why}${/[.)]$/.test(why) ? '' : '.'} It is tried again every ten minutes for a day while it waits under Sent on your page; withdraw it there to stop.`, 'flag');
        return;
      }
    }, 30 * 60_000);
    // mc relays --answers: that pass alone, which the pass below starts on its own (detached) when a reply is due.
    // Stopping and resuming a worker takes minutes, and this run may be a session's watcher's, which ends with it.
    if (args.includes('--answers')) {
      const got = await hubJson<{ messages: Down[] }>('/messages?status=open&direction=to_project', undefined, 10_000).catch(() => null);
      if (got && (await answers(got.messages)) === 'busy' && !quiet) console.log('Another mc relays --answers is running.');
      return 0;
    }
    const r = await withLock(join(mcHome(), 'relays.lock'), async () => {
      const { messages } = await hubJson<{ messages: Down[] }>('/messages?status=open&direction=to_project', undefined, 10_000);
      return { messages, ...(await relayPass(mcHome(), messages, Math.floor(Date.now() / 1000), (m) => messageText(m, tilde(MC_BIN), settings().owner), claims)) };
    }).catch((e: Error) => { if (!quiet) console.error(e.message); return null; });
    if (r === 'busy') { if (!quiet) console.log('Another mc relays is running.'); return 0; }
    if (r && !quiet) {
      for (const q of r.queued) console.log(`${q.id} -> session ${q.session}`);
      for (const id of r.released) console.log(`${id} given back: its session stopped waiting`);
      if (!r.queued.length && !r.released.length) console.log('Nothing to hand over.');
    }
    if (r && (due(r.messages, Math.floor(Date.now() / 1000)).length || leftover(r.messages).length)) {
      if (quiet) inBackground(['/bin/sh', MC_SH(), 'relays', '--answers', '--quiet']);
      else await answers(r.messages);
    }
    return 0;
  },

  // mc done <message id> [reply...]
  async done(args) {
    const [id, ...reply] = args;
    if (!id) throw new Error('usage: mc done <message id> [reply]');
    await hubJson(`/messages/${encodeURIComponent(id)}/done`, reply.length ? { reply: reply.join(' ') } : {});
    console.log('closed');
    return 0;
  },

  // mc progress < progress.json: where every project stands, from a status feeder such as a project
  // tracker (engine/README.md, "Progress"). The whole list each time: a project left out loses its row.
  async progress(args) {
    const text = await readStdin();
    let body: unknown;
    try { body = JSON.parse(text); } catch { body = null; }
    // The hub replaces the whole list: refuse anything that isn't one, rather than clear it.
    const list = (body as { projects?: unknown } | null)?.projects;
    if (!Array.isArray(list) || !list.every((p) => typeof (p as { project?: unknown })?.project === 'string')) {
      throw new Error('mc progress reads JSON on stdin: {"projects": [{"project": "<id>", ...}, ...]}. Nothing sent.');
    }
    if (!list.length && !args.includes('--clear')) throw new Error('no projects in it: that would clear your page\'s progress. Add --clear if that is what you want. Nothing sent.');
    const r = await hubJson<{ projects: number }>('/progress', body, 30_000);
    console.log(`sent progress for ${r.projects} projects`);
    return 0;
  },

  // mc account | mc account list | mc account name <id> <label>: the Claude accounts signed in to
  // Claude Code on this laptop (src/account.ts). Emails stay here; the hub gets the names given.
  async account(args) {
    const [sub, id, ...words] = args;
    if (sub === 'name') {
      if (!id || !readAccounts()[id] || !words.join(' ').trim()) throw new Error('usage: mc account name <id> <name>   (the ids: mc account list)');
      const seen = updateAccounts((all) => { all[id].label = words.join(' ').trim().slice(0, 80); });
      // A hub without /accounts yet (404): the name is saved here and goes with a later push.
      const sent = HUB ? await hubJson('/accounts', { accounts: accountLabels(seen) }).then(() => true, () => false) : false;
      console.log(`${id} is now "${seen[id].label}"${sent ? ' here and on your page' : ' here; your page gets it on a later mc push'}`);
      return 0;
    }
    const now = currentAccount();
    if (sub === 'list') {
      const all = readAccounts();
      if (!Object.keys(all).length) console.log('No Claude account seen yet.');
      for (const [k, a] of Object.entries(all).sort((x, y) => y[1].last - x[1].last)) {
        const when = new Date(a.last * 1000).toLocaleDateString('en-CA', { timeZone: TZ });
        console.log(`${k}${k === now ? ' *' : '  '} ${(a.label ?? '(no name)').padEnd(16)} ${a.email.padEnd(32)} ${a.org}  last seen ${when}`);
      }
      return 0;
    }
    if (!now) { console.log('No Claude account signed in (or Claude Code\'s state file could not be read).'); return 1; }
    const a = readAccounts()[now];
    console.log(`${now}  ${a?.label ?? '(no name: mc account name ' + now + ' <name>)'}  ${a?.email ?? ''}`);
    // Claude Code's sign-in for this shell: CLAUDE_CONFIG_DIR picks another person's, if set.
    console.log(`(signed in according to ${tilde(claudeStatePath())})`);
    return 0;
  },

  // mc report <flag|question|note> <text...>  — send something up to Mission Control.
  async report(args) {
    const [kind, ...words] = args;
    if (!['flag', 'question', 'note'].includes(kind) || !words.length) throw new Error('usage: mc report <flag|question|note> <text>');
    const p = here();
    const m = await hubJson<{ id: string }>('/messages', { project: p.id, direction: 'to_mc', kind, body: words.join(' ') });
    console.log(`reported to Mission Control (${m.id})`);
    return 0;
  },

  // mc log <1h30m|90> [note...] [--date YYYY-MM-DD] [--project id] — time spent outside Claude Code.
  async log(args) {
    const opt = (name: string) => { const i = args.indexOf(name); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v; };
    const date = opt('--date');
    const projectId = opt('--project') ?? here().id;
    const [amount, ...note] = args;
    const minutes = amount ? parseMinutes(amount) : null;
    if (!minutes) throw new Error('usage: mc log <1h30m|90m|1.5h> [note] [--date YYYY-MM-DD] [--project id]');
    const t = await hubJson<{ date: string }>('/time/manual', { project: projectId, minutes, note: note.join(' '), ...(date ? { date } : {}) });
    console.log(`logged ${minutes} min on ${projectId} for ${t.date}`);
    return 0;
  },

  // mc discover [--days 90] [--json]: the projects worked on lately, from Claude Code's session
  // history and the git repositories under the roots, with the summary each has (if any).
  async discover(args) {
    const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
    const days = Number(opt('--days') ?? 90);
    const s = settings();
    const found = discover({ roots: s.roots, days, now: Math.floor(Date.now() / 1000), skip: [s.summaries] });
    if (args.includes('--json')) {
      console.log(JSON.stringify(found.map((f) => ({ ...f, folder: tilde(f.folder), summary: f.summary && { ...f.summary, path: tilde(f.summary.path) } })), null, 2));
      return 0;
    }
    if (!found.length) console.log(`Nothing worked on in the last ${days} days.`);
    const day = (ts: number) => new Date(ts * 1000).toLocaleDateString('en-CA', { timeZone: s.timezone });
    for (const f of found) {
      const has = f.summary ? `${f.summary.id}${f.summary.kept ? ' (kept)' : ''}` : 'no summary';
      console.log(`${day(f.last)}  ${String(f.sessions).padStart(4)} ${f.sessions === 1 ? 'session ' : 'sessions'}  ${has.padEnd(30)} ${tilde(f.folder)}${f.group ? `  [${f.group}]` : ''}${f.git ? '' : '  (not git)'}`);
    }
    return 0;
  },

  // mc init <folder> --owner "Name" [--timezone Area/City] [--roots ~/code:~/work] [--adopt]: make this
  // person's own Mission Control folder and settings, or (--adopt) switch an earlier, home-made
  // Mission Control folder to this engine. Then: open Claude Code there.
  async init(args) {
    const adopt = args.includes('--adopt');
    args = args.filter((a) => a !== '--adopt');
    const opt = (name: string) => { const i = args.indexOf(name); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v; };
    const owner = opt('--owner');
    // Adopting: keep the earlier setup's timezone if it had a valid one.
    const oldTz = adopt ? rawConfig()?.timezone : undefined;
    const validTz = (z: unknown) => { try { return typeof z === 'string' && !!new Intl.DateTimeFormat('en', { timeZone: z }); } catch { return false; } };
    const timezone = opt('--timezone') ?? (validTz(oldTz) ? (oldTz as string) : Intl.DateTimeFormat().resolvedOptions().timeZone);
    const roots = (opt('--roots') ?? '').split(':').filter(Boolean);
    const [dir] = args;
    if (!dir || !owner) throw new Error('usage: mc init <folder> --owner "Your name" [--timezone Area/City] [--roots ~/code:~/work] [--adopt]');
    const today = new Date().toLocaleDateString('en-CA', { timeZone: timezone });
    for (const line of init(dir, { owner, timezone, roots, today, adopt })) console.log(line);
    if (adopt && existsSync(join(MC_HOME, 'events.jsonl'))) console.log(`\nEarlier hours: mc import-events brings ${tilde(join(MC_HOME, 'events.jsonl'))} across.`);
    console.log(`\nNext: copy your laptop key, then mc connect <address> --paste. Then cd ${tilde(dir.replace(/\/+$/, ''))} && claude, and say "set me up".`);
    return 0;
  },

  // mc import-events [file]: bring an earlier Mission Control's raw time events (one JSON object per
  // line; default ~/.mission-control/events.jsonl) into this outbox, so earlier hours reach the hub.
  // Safe to run again: events already here are skipped.
  async 'import-events'(args) {
    const file = args[0] ?? join(MC_HOME, 'events.jsonl');
    if (!existsSync(file)) throw new Error(`no event log at ${tilde(file)}`);
    const { events, skipped } = eventsToImport(readFileSync(file, 'utf8'), new Set(readAll().map((e) => e.id)));
    for (const e of events) append(e);
    console.log(`imported ${events.length} events from ${tilde(file)}${skipped ? ` (${skipped} lines could not be read as events)` : ''}`);
    if (events.length && HUB) console.log('They go to the hub with the next mc flush (or at the end of your next session).');
    return 0;
  },

  // mc config [<key> <value>]: show this laptop's settings, or change one. Never shows the key.
  async config(args) {
    const [key, value] = args;
    if (key) {
      const set: Partial<Config> = {};
      if (key === 'owner' && value) set.owner = value;
      else if (key === 'timezone' && value) {
        try { new Intl.DateTimeFormat('en', { timeZone: value }); } catch { throw new Error(`unknown timezone: ${value} (e.g. Australia/Melbourne)`); }
        set.timezone = value;
      } else if (key === 'roots' && value !== undefined) set.roots = value.split(':').filter(Boolean);
      else if (key === 'newSummaries' && (value === 'mission-control' || value === 'project')) set.newSummaries = value;
      else if (key === 'live' && (value === 'on' || value === 'off')) set.live = value === 'on';
      else if (key === 'cachewarn' && (value === 'on' || value === 'off')) set.cacheWarn = value === 'on';
      else if (key === 'limits' && (value === 'on' || value === 'off')) set.limits = value === 'on';
      else if (key === 'accounts' && value) set.accountDirs = value.split(':').filter(Boolean);
      else if (key === 'workers' && (value === 'on' || value === 'off')) set.workers = value === 'on';
      else if (key === 'digests' && (value === 'on' || value === 'off')) set.digests = value === 'on';
      else if (key === 'feed' && value !== undefined) set.feed = value;
      else if (key === 'worker-subagents' && value !== undefined) {
        const list = value.split(':').filter(Boolean);
        // Hooks run mc from every project's folder: a relative pattern would mean a different place each time.
        if (list.some((x) => !x.startsWith('/') && !x.startsWith('~/'))) throw new Error('mc config worker-subagents takes absolute or ~/ patterns, e.g. "~/.claude/projects/*/*/subagents"');
        set.workerSubagents = list;
      }
      else if (key === 'worker-type' && value !== undefined) set.workerAgentType = value;
      else if (key === 'reserve' && value !== undefined) set.reserve = value.split(':').map((x) => x.trim()).filter(Boolean);
      else if (key === 'worker-args' && value !== undefined) {
        let argv: unknown;
        try { argv = JSON.parse(value || '[]'); } catch { throw new Error('mc config worker-args takes a JSON list, e.g. \'["--permission-mode", "auto", "--model", "sonnet"]\''); }
        if (!Array.isArray(argv) || !argv.every((x) => typeof x === 'string')) throw new Error('mc config worker-args takes a JSON list of strings');
        if (argv.some((x) => /^(--(name|bg|background)(=.*)?|-n|--)$/.test(x as string))) throw new Error('mc worker sets --bg, --name and the -- before the prompt itself');
        set.workerArgs = argv as string[];
      }
      else if (key === 'worker-brief' && value !== undefined) {
        if (value && !value.includes('{name}')) throw new Error('mc config worker-brief takes a path with {name} in it, e.g. "~/ops/briefs/{name}.md"');
        set.workerBrief = value;
      }
      else if (key === 'worker-note' && value !== undefined) set.workerNote = value;
      else if (key === 'worker-skip' && value !== undefined) set.workerSkip = value;
      else if (key === 'heartbeat' && (value === 'on' || value === 'off')) set.heartbeat = value === 'on';
      else if (key === 'gateway-cap' && (value === 'here' || value === 'provider')) {
        const missing = settings().gateways.filter((g) => !keyOf(g.keyVar, undefined, false));
        if (value === 'here' && missing.length) throw new Error(`the drive's launchd job reads keys from the key file only: put ${missing.map((g) => g.keyVar).join(', ')} in ~/.config/api-keys.env first, or every pass would read no spend and stop the gateway's workers`);
        if (value === 'provider' && settings().gateways.filter(gatewaySetUp).some((g) => { const l = listAgents(gatewayDir(g.name)); return !l || l.some((a) => a.kind === 'background'); })) throw new Error('a gateway still runs workers (or its workers could not be listed): stop them first, so none runs with no cap');
        set.gatewayCap = value;
      }
      else if (key === 'drive-plans' && value !== undefined) {
        if (value && !value.includes('{slug}')) throw new Error('mc config drive-plans takes a path with {slug} in it, e.g. "~/ops/plans/{slug}.md"');
        set.drivePlans = value;
      }
      else if (key === 'drive-repo' && value !== undefined) set.driveRepo = value;
      else if (key === 'drive-note' && value !== undefined) {
        // The drive runs from launchd and from any project's folder: a relative path would mean a different file each time.
        if (value && !/^(\/|~\/)/.test(value)) throw new Error('mc config drive-note takes a file by its full or ~/ path, or "" for none');
        if (value) try { readFileSync(expand(value), 'utf8'); } catch { throw new Error(`mc config drive-note: ${value} cannot be read`); }
        set.driveNote = value;
      }
      else if (key === 'drive-fix-label' && value !== undefined) {
        if (value && !FIX_LABEL.test(value)) throw new Error('mc config drive-fix-label takes a pull request label of letters, digits, spaces and . : / _ - (50 at most), or "" for none');
        set.driveFixLabel = value;
      }
      else if (key === 'brain' && (value === 'on' || value === 'off')) set.brain = value === 'on';
      else if (key === 'brain-model' && value && /^[\w.:-]{1,60}$/.test(value)) set.brainModel = value;
      else if (key === 'worker-total' && value !== undefined) {
        if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 30) throw new Error('mc config worker-total takes 1 to 30: the most workers on all subscriptions and gateways together (default 12)');
        set.workerTotal = Number(value);
      }
      else if (key === 'account-workers' && value !== undefined) {
        // Each pair is <name>=<n>, split on its last =, so a name may hold spaces; pairs are split on , (a label with a
        // , in it is named by its folder or account id). The name, like --to, is a subscription's label, its folder's
        // name or its account id, or a gateway's name or id (limitOwner), kept as the id. Each call adds to the limits
        // set before; <name>=0 drops one, "" drops them all.
        let named: Record<string, { label?: string }> = {};
        try { named = readAccounts(); } catch { /* no names given yet */ }
        const subsNamed = limitDirs(settings().accountDirs).flatMap((d) => { const id = accountIn(d); return id ? [{ id, names: [named[id]?.label ?? (d ? basename(d) : 'default'), ...(d ? [basename(d)] : [])] }] : []; });
        const gatewaysNamed = settings().gateways.map((g) => ({ id: gatewayId(g.name), name: g.name }));
        const who = (k: string) => limitOwner(k, subsNamed, gatewaysNamed);
        const pairs = value.split(',').map((x) => x.trim()).filter(Boolean).map((x) => { const i = x.lastIndexOf('='); return i < 0 ? [x, ''] : [x.slice(0, i).trim(), x.slice(i + 1).trim()]; });
        if (pairs.some(([k, v]) => !k || !/^\d+$/.test(v) || Number(v) > 10)) throw new Error('mc config account-workers takes "<subscription or gateway>=<1 to 10>", e.g. "work=6": its own limit in place of 3, 4 under 60% weekly, or 6 in the last 24 hours of its week (the 90% ceiling, the month cap of a gateway and the total still apply); "<name>=0" drops one, "" drops them all');
        // A limit already kept can always be dropped by its id, even once its subscription is no longer signed in here.
        const kept = (k: string, v: string) => Number(v) === 0 && Object.hasOwn(settings().accountWorkers ?? {}, k);
        const unknown = pairs.filter(([k, v]) => !who(k) && !kept(k, v)).map(([k]) => k);
        if (unknown.length) throw new Error(`no subscription or gateway here is named ${unknown.join(', ')} (mc worker list shows the names)`);
        const clash = pairs.flatMap(([k]) => { const w = who(k); return w && 'clash' in w ? [`${k} is the name of both a subscription (id ${w.clash.subscription}) and a gateway (id ${w.clash.gateway}): give the id of the one you mean`] : []; });
        if (clash.length) throw new Error(clash.join('; '));
        const next: Record<string, number> = value.trim() ? { ...settings().accountWorkers } : {};
        for (const [k, v] of pairs) { const w = who(k), id = w && 'id' in w ? w.id : k; if (Number(v) > 0) next[id] = Number(v); else delete next[id]; }
        set.accountWorkers = next;
      }
      else if (key === 'priority' && value !== undefined) set.priority = value.split(':').map((x) => x.trim()).filter(Boolean);
      else if (key === 'priority-workers' && value !== undefined) {
        const pairs = value.split(/[:,\s]+/).filter(Boolean).map((x) => x.split('='));
        if (pairs.some(([k, v]) => !k || !/^\d+$/.test(v ?? '') || Number(v) < 1 || Number(v) > railsOf(settings()).total)) throw new Error(`mc config priority-workers takes "<project>=<1 to ${railsOf(settings()).total}>", e.g. "website=5" (the rails still apply: 3 a subscription, 4 under 60% weekly, 6 in the last 24 hours of its week, or its own limit, ${railsOf(settings()).total} in all)`);
        set.priorityWorkers = Object.fromEntries(pairs.map(([k, v]) => [k, Number(v)]));
      }
      else if (key === 'gateway' && (value === 'add' || value === 'remove')) {
        const [, , gname, url, keyVar, model, cap, jobs] = args;
        const list = settings().gateways.filter((g) => g.name !== gname);
        if (value === 'remove' && list.length === settings().gateways.length) throw new Error(`no gateway is named ${gname ?? '(none given)'}: mc config shows them`);
        // Its running workers would drop out of every count (the rails, the board) while they keep billing.
        if (value === 'remove' && existsSync(join(gatewayDir(gname), 'settings.json'))) { const l = listAgents(gatewayDir(gname)); if (!l || l.some((a) => a.kind === 'background')) throw new Error(`${gname} still runs workers, or they could not be listed: move or stop them first (mc worker list)`); }
        if (value === 'add') {
          const g = { name: gname, url, keyVar, model, cap: Number(cap), jobs: (jobs ?? '').split(':').map((j) => j.trim()).filter(Boolean) };
          if (!validGateway(g)) throw new Error('usage: mc config gateway add <name> <https url> <KEY_VARIABLE> <model> <monthly cap in US$> ["<job>:<prefix*>"], e.g. mc config gateway add glm https://openrouter.ai/api OPENROUTER_API_KEY z-ai/glm-5.3 200 "docs-*:tests-*". The key stays in the environment or ~/.config/api-keys.env; only its name is kept.');
          let named: Record<string, { label?: string }> = {};
          try { named = readAccounts(); } catch { /* no names given yet */ }
          if (gname === 'default' || limitDirs(settings().accountDirs).some((d) => d.endsWith('/' + gname)) || Object.values(named).some((a) => a.label === gname)) throw new Error(`${gname} is already a subscription's name: pick another, so --to and mc config reserve name one place`);
          list.push(g);
          mkdirSync(gatewayDir(gname), { recursive: true, mode: 0o700 });
          console.log(`Now set up its Claude Code folder, so its workers are timed and shown: CLAUDE_CONFIG_DIR=${tilde(gatewayDir(gname))} ${tilde(MC_BIN)} setup`);
        }
        set.gateways = list;
        // Its own worker limit goes with it, and with a gateway added over it under the same name (another model,
        // another price, which would start with it): the owner sets it again for what is there now.
        if (settings().gateways.some((g) => g.name === gname) && Object.hasOwn(settings().accountWorkers ?? {}, gatewayId(gname))) {
          const { [gatewayId(gname)]: gone, ...rest } = settings().accountWorkers!;
          set.accountWorkers = rest;
          if (value === 'add') console.log(`${gname}'s own worker limit (${gone}) went with the gateway it replaced: mc config account-workers "${gname}=<n>" sets one again`);
        }
      }
      else if (key === 'heartbeat-home' && value) set.heartbeatHome = value;
      else if (key === 'heartbeat-handoffs' && value !== undefined) set.heartbeatHandoffs = value.split(':').filter(Boolean);
      else if (key === 'heartbeat-jobs' && value !== undefined) {
        const list = value.split(';').map((x) => x.trim()).filter(Boolean);
        if (list.some((x) => !/^[^=]+=.+$/.test(x))) throw new Error('mc config heartbeat-jobs takes "label=process pattern; label=pattern", e.g. "rotator=worker-rotator.py"');
        set.heartbeatJobs = list;
      }
      else if (key === 'answer' && value !== undefined) {
        let argv: unknown;
        try { argv = JSON.parse(value || '[]'); } catch { throw new Error(`mc config answer takes a JSON list: '${EXAMPLE_ANSWER}'`); }
        if (!Array.isArray(argv) || !argv.every((x) => typeof x === 'string')) throw new Error('mc config answer takes a JSON list of strings');
        if (argv.length && (!argv[0] || !argv.includes('{answer}'))) throw new Error(`mc config answer needs a program first and {answer} as an argument of its own, e.g. '${EXAMPLE_ANSWER}'`);
        set.answer = argv as string[];
      }
      else throw new Error('usage: mc config [owner <name> | timezone <Area/City> | roots <dir:dir> | newSummaries <mission-control|project> | live <on|off> | cachewarn <on|off> | limits <on|off> | accounts "<default:dir:dir/*>" (quoted, so the shell leaves the * alone) | workers <on|off> | digests <on|off> | worker-subagents "<glob:glob>" | worker-type <agent type, or * for any> | feed "<command>" | answer [\"cmd\", \"{id}\", \"{answer}\"] (a JSON list) | reserve "<name:name>" | worker-args <JSON list> | worker-brief "<path with {name}>" | worker-note "<text>" | worker-skip <file> | gateway add <name> <url> <KEY_VAR> <model> <cap US$> "<jobs>" | gateway remove <name> | gateway-cap <provider|here> | drive-plans "<path with {slug}>" | drive-fix-label "<label>" | priority "<project:project>" | priority-workers "<project>=<n>" | worker-total <n> | account-workers "<subscription or gateway>=<n>" | drive-repo <folder> | drive-note <file> | heartbeat <on|off> | heartbeat-home <project id> | heartbeat-handoffs "<glob with {name}:glob>" | heartbeat-jobs "label=pattern; label=pattern"]');
      saveConfig(set);
    }
    const s = settings();
    const hubNote = HUB ? `connected to ${HUB}${TOKEN ? '' : ' (no key)'}` : 'not connected';
    console.log([
      `owner         ${s.owner}`,
      `timezone      ${s.timezone}`,
      `roots         ${s.roots.map(tilde).join(', ') || '(none)'}`,
      `summaries     ${tilde(s.summaries)}`,
      `new summaries ${s.newSummaries === 'mission-control' ? 'kept in Mission Control' : "in the project's own folder"}`,
      `readme map    ${s.map ? 'on' : 'off'}`,
      `live sessions ${s.live ? "on: each session's state and Claude's last message go to the hub (mc setup adds their hooks)" : 'off'}`,
      `cache warning ${s.cacheWarn ? 'on: the first message after a session\'s prompt cache closed is held back once, with its cost' : 'off'}`,
      `workers       ${s.workers ? 'on: the background workers go to the hub every two minutes' : 'off'}`,
      `digests       ${s.digests ? "on: each session's prompts and Claude's replies, trimmed, go to the hub for summaries" : 'off'}`,
      `subagents     ${s.workerSubagents.length && s.workerAgentType ? `${s.workerAgentType === '*' ? 'background subagents of any type' : `${s.workerAgentType} subagents`} in ${s.workerSubagents.join(', ')}` : 'none'}`,
      `feed          ${s.feed ? `every ten minutes: ${s.feed}` : 'none'}`,
      `answer        ${s.answer.length ? `every minute, answers from the page go to: ${s.answer.join(' ')}` : 'none'}`,
      `heartbeat     ${s.heartbeat ? `on: every 30 minutes, a note to ${s.heartbeatHome} and flags for what has stopped${s.heartbeatJobs.length ? `; jobs ${s.heartbeatJobs.map((j) => j.split('=')[0]).join(', ')}` : ''}${s.heartbeatHandoffs.length ? `; handoffs in ${s.heartbeatHandoffs.join(', ')}` : ''}` : 'off'}`,
      `priority      ${s.priority.length ? `${s.priority.map((p) => `${p} (${s.priorityWorkers[p] ?? 2} workers)`).join(', ')}: workers first (prepared briefs, then one every 2 hours), nudged every 30 minutes, flagged after 3 quiet hours` : 'none'}`,
      `rails         ${(() => { const r = railsOf(s); const own = Object.entries(r.accounts ?? {}); return `${r.perAccount} a subscription (${r.roomyPerAccount} under ${r.roomyUnder}% weekly, ${r.burstPerAccount} in the last ${Math.round(r.burstWithin / 3600)} hours of its week while under ${r.burstUnder}% weekly and ${r.burstSessionUnder}% session, taking new workers first)${own.length ? `, own limits ${own.map(([k, v]) => `${(() => { try { return readAccounts()[k]?.label; } catch { return undefined; } })() ?? gatewayFor(k)?.name ?? k} ${v}`).join(', ')}` : ''}, ${r.total} in all, none past ${r.ceiling}%`; })()}`,
      `brain         ${s.brain ? `on: each drive pass, ${s.brainModel} reads the quiet workers the rules leave and resumes, stops or flags them (${tilde(join(mcHome(), 'brain.jsonl'))}; lessons it follows: ${tilde(join(mcHome(), 'brain-lessons.md'))}, yours, and ${tilde(join(mcHome(), 'brain-learned.md'))}, rewritten daily from what became of its decisions)` : 'off (mc config brain on)'}`,
      `drive         ${s.drive ? 'on: every ten minutes, quiet workers nudged, free slots filled' + (s.drivePlans ? ` from plans at ${s.drivePlans}` : ' (no drive-plans: the queue is not used)') + (s.driveNote ? ` (each of those workers' briefs ends with ${s.driveNote})` : '') + (s.driveFixLabel ? ` (a waited-on pull request labelled "${s.driveFixLabel}" goes back to its worker)` : '') + ', and one project worker a pass' : 'off (mc drive --install)'}`,
      `gateway cap   ${s.gatewayCap === 'here' && !s.drive ? 'kept here, but the drive is off, so nothing would stop a gateway at its cap: each needs its provider limit until mc drive --install' : s.gatewayCap === 'here' ? 'kept here: no new gateway worker from 90% of its month\'s cap, and the drive stops its workers at 100%' : 'the provider\'s hard limit on each key (mc config gateway-cap here keeps it here)'}`,
      `gateways      ${s.gateways.length ? s.gateways.map((g) => `${g.name} (${g.model}, US$${g.cap} a month, takes ${g.jobs.join(', ') || 'no jobs yet'}${existsSync(join(gatewayDir(g.name), 'settings.json')) ? '' : ', not set up yet'})`).join('; ') : 'none'}`,
      `reserved      ${s.reserve.length ? `${s.reserve.join(', ')}: no worker is started or moved onto it` : 'none'}`,
      `worker start  ${['claude --bg', ...s.workerArgs, '--name <name>'].join(' ')}${s.workerBrief ? `, prompt from ${s.workerBrief}` : ', prompt from --prompt-file'}${s.workerNote ? ', moves add the continuation note' : ''}${s.workerSkip ? `, never moved: ${s.workerSkip}` : ''}`,
      `limits        ${s.limits ? `on: each account's usage limits go to the hub every few minutes, from ${s.accountDirs.join(', ')}` : 'off'}`,
      `hub           ${hubNote}`,
    ].join('\n'));
    return 0;
  },

  // mc connect <hub address> [--paste] [--replace]: connect this laptop to a Mission Control hub with
  // its laptop key (from the page you joined on). The key comes from the clipboard (--paste), MC_KEY,
  // or is typed without echo. It goes straight into the settings file and is never printed.
  async connect(args) {
    let url = args.find((a) => !a.startsWith('--'))?.replace(/\/+$/, '');
    if (!url) throw new Error('usage: mc connect <https://…/api/hub> [--paste]');
    if (!/\/api\/hub$/.test(url)) url += '/api/hub';
    if (!/^https:\/\//.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(url)) throw new Error('the hub address must start with https://');
    if (cfg.hubUrl && cfg.hubUrl !== url && !args.includes('--replace')) {
      throw new Error(`this laptop already sends to ${cfg.hubUrl}. Nothing changed. Add --replace to switch it to ${url}.`);
    }
    const key = (process.env.MC_KEY ?? (args.includes('--paste') ? readClipboard() : await askHidden('Laptop key (it won\'t show as you type): '))).trim();
    if (!/^\S{20,}$/.test(key)) throw new Error('that does not look like a laptop key (they start with mcl_). Nothing changed.');
    const res = await fetch(`${url}/whoami`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) }).catch((e: Error) => {
      throw new Error(`could not reach ${url}: ${e.message}`);
    });
    const who = (await res.json().catch(() => ({}))) as { name?: string; error?: string };
    if (!res.ok || !who.name) throw new Error(`${url} did not accept that key (${res.status}${who.error ? `: ${who.error}` : ''}). Nothing changed.`);
    saveConfig({ hubUrl: url, hubToken: key });
    reloadConfig();
    console.log(`Connected to ${new URL(url).host} as ${who.name}.`);
    console.log('Next: mc setup (once on this laptop), then mc push. mc open shows your page.');
    return 0;
  },

  // mc open [--print]: open your page in the browser, with a fresh link from the hub.
  async open(args) {
    const { url } = await hubJson<{ url: string }>('/page-link', { label: hostname().slice(0, 80) || 'mc open' });
    // The link holds a page token, and a page token can send messages that sessions act on. A Claude
    // Code session (CLAUDECODE set) never gets it in its output: it can open the browser, not print.
    if (args.includes('--print')) {
      if (process.env.CLAUDECODE) { console.error('mc open --print is refused inside a Claude Code session: the link would let the session send messages as you. Run mc open (it opens your browser) or run --print in your own terminal.'); return 1; }
      console.log(url);
      return 0;
    }
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    const child = spawn(opener, [url], { detached: true, stdio: 'ignore' });
    child.on('error', () => console.error(`could not open a browser; run mc open --print for the link`));
    child.unref();
    console.log('Opened your page in the browser.');
    return 0;
  },

  // mc setup [--dry-run] [--replace]: connect Claude Code on this laptop (hooks, skill, leave to edit summaries,
  // the mission-control tools once connected). Safe to run again.
  async setup(args) {
    const dry = args.includes('--dry-run');
    const replace = args.includes('--replace');
    // A hub can say it has no MCP tools yet (the public one, for now): then none are added.
    const info = HUB ? await fetch(`${HUB}/info`, { signal: AbortSignal.timeout(3000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null;
    const tools = (info as { features?: { tools?: boolean } } | null)?.features?.tools !== false;
    const steps = setup({ dry, summaries: settings().summaries, hub: HUB && TOKEN ? { url: HUB, token: TOKEN, tools } : null, replace, live: settings().live && !!HUB });
    console.log(describe(steps, dry));
    return 0;
  },

  // Local report from the outbox. Usage: mc time [--month YYYY-MM] [--idle-cap MIN]
  async time(args) {
    const month = args[args.indexOf('--month') + 1] ?? new Date().toISOString().slice(0, 7);
    const capArg = args.indexOf('--idle-cap');
    const cap = capArg >= 0 ? Number(args[capArg + 1]) * 60 : undefined;
    const events = readAll().filter((e) => new Date(e.ts * 1000).toISOString().startsWith(month));
    const totals = [...activeSeconds(events, cap)].sort((a, b) => b[1] - a[1]);
    if (!totals.length) console.log(`no activity logged for ${month}`);
    for (const [p, s] of totals) console.log(`${p.padEnd(28)} ${hours(s).toFixed(1).padStart(6)} h`);
    return 0;
  },
};

const HELP = `mc <command>
  inbox                         open messages from Mission Control for this project
  done <id> [reply]             close a message, with a reply
  relays [--answers [--dry-run]]  hand messages from the page to this laptop's waiting sessions (hooks run it); --answers: only the replies for held workers (--dry-run: say what is due, give nothing)
  report <flag|question|note> <text>   send something up to Mission Control
  log <1h30m> [note] [--date D] [--project id]   log time spent outside Claude Code
  scan                          validate every PROJECT.md
  which [dir...]                project id for each folder (default: this one)
  push                          send every project to the hub (and refresh ~/Projects/README.md)
  map                           refresh the project list in ~/Projects/README.md
  forget <id...> | --missing    clear deleted or merged projects off the hub's "not found" list
  flush                         send queued time events
  usage [--since YYYY-MM-DD]    read Claude Code token use since the last run, send it to the hub (--since: also older use, once)
  progress < file.json          send where every project stands (stage, workstreams, questions) from a status feeder
  account [list | name <id> <name>]   the Claude account signed in now; every one seen here; name one for your page
  sessions [--days 7] [--project id]   recent sessions: when, where, hours and API value
  assign <session> <project|--undo>    count a whole session toward another project
  time                          hours this month from the local log (--month YYYY-MM)
  discover [--days 90] [--json] projects worked on lately (Claude Code history, git repos) and their summaries
  init <folder> --owner "Name" [--timezone Area/City] [--roots ~/code:~/work] [--adopt]   make someone's own Mission Control folder (--adopt: switch an earlier one over)
  import-events [file]          bring an earlier setup's time events across (default ~/.mission-control/events.jsonl)
  connect <hub address> [--paste]   connect this laptop to a hub with its laptop key (never printed)
  open [--print]                open your page on the hub in the browser
  config [<key> <value>]        show or change this laptop's settings (owner, timezone, roots, newSummaries, live, cachewarn, limits, accounts, workers, digests, feed, answer)
  limits [--push] [--json]      each Claude account's usage limits (session, weekly, per model); --push sends them to the hub, --json prints them for a script
  workers [--push]              the background workers running now and the queue; --extras < file.json takes a feeder's workstreams
  answers [--apply]             answers given on the page to a feeder's questions; --apply hands them to mc config answer
  away [on|off]                 away mode: every session asks with question boxes you answer on your page (or type "away" / "back" in any session)
  setup [--dry-run] [--replace] connect Claude Code here: hooks, skill, summaries, the mission-control tools (--replace: swap out another setup's)
  hook                          (Claude Code hooks only; reads JSON on stdin)`;

// Run only as the CLI, not when a test imports parseMinutes.
if (process.argv[1] && /cli\.ts$|\/mc$/.test(process.argv[1])) {
  const [cmd = 'help', ...rest] = process.argv.slice(2);
  const fn = commands[cmd];
  if (!fn) {
    console.log(HELP);
    process.exit(cmd === 'help' ? 0 : 1);
  }
  fn(rest).then(
    (code) => process.exit(code),
    (e) => {
      console.error(String(e instanceof Error ? e.message : e));
      process.exit(1);
    },
  );
}
