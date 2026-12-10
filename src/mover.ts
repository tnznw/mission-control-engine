// Starting and moving background workers (claude --bg) across the Claude subscriptions on this laptop,
// with rails: never onto a subscription at or over 90% of any window for every
// model, at most 3 workers on one subscription (4 while its week is under 60% used, 6 in the last 24 hours of its week with room left, or its own limit) and 12 in all (both settable), one worker per name, never onto a
// reserved subscription (mc config reserve), and every start and move logged. A worker rotator
// and the page's Move both come through here.
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { AccountLimits, LimitWindow } from './limits.ts';
import { expand, mcHome } from './config.ts';
import { takesJob, type Gateway } from './gateway.ts';

export const RAILS: { ceiling: number; perAccount: number; roomyPerAccount: number; roomyUnder: number; total: number; burstPerAccount: number; burstWithin: number; burstUnder: number; burstSessionUnder: number; burstRoomPerHour: number; accounts?: Record<string, number> } = { ceiling: 90, perAccount: 3, roomyPerAccount: 4, roomyUnder: 60, total: 12, burstPerAccount: 6, burstWithin: 24 * 3600, burstUnder: 80, burstSessionUnder: 70, burstRoomPerHour: 2 };
/** The rails with the owner's settings: the total (mc config worker-total) and a subscription's or gateway's own limit (mc config account-workers). */
export const railsOf = (o: { workerTotal?: number; accountWorkers?: Record<string, number> }) => ({ ...RAILS, total: o.workerTotal ?? RAILS.total, accounts: o.accountWorkers ?? {} });
/** Whose worker limit a name sets: a subscription's, by one of its names (label, folder) or its account id, or a
 *  gateway's, by its name or id. null: nobody's. clash: a subscription and a gateway both answer to it, and guessing
 *  would give one the limit meant for the other: their ids, which do tell them apart. */
export function limitOwner(k: string, subs: { id: string; names: string[] }[], gateways: { id: string; name: string }[]): { id: string } | { clash: { subscription: string; gateway: string } } | null {
  const s = subs.find((x) => k === x.id || x.names.includes(k)), g = gateways.find((x) => k === x.id || k === x.name);
  return s && g ? { clash: { subscription: s.id, gateway: g.id } } : s ? { id: s.id } : g ? { id: g.id } : null;
}
/** A subscription's or gateway's own limit (mc config account-workers), kept by its account id, so a new label or
 *  folder keeps it (a gateway's id is made from its name). */
export const ownLimit = (s: Pick<Sub, 'id'>, rails = RAILS) => (rails.accounts && Object.hasOwn(rails.accounts, s.id) ? rails.accounts[s.id] : undefined);
/** In the last `burstWithin` of its week with real room left: its weekly room is used or lost, so it may run
 *  `burstPerAccount` workers and takes new ones first. Real room: every weekly window (the all-model one and a model's
 *  own) under `burstUnder` and with `burstRoomPerHour` points below the ceiling for each hour to its reset (six workers
 *  use about 1.8 points an hour), and its session window under `burstSessionUnder`. Never a gateway (it has no week). */
export function bursting(s: Pick<Sub, 'windows' | 'gateway'>, now: number, rails = RAILS): boolean {
  if (s.gateway) return false;
  const wk = s.windows.find((w) => w.kind === 'weekly_all' || w.kind === 'seven_day');
  if (!wk || wk.resetsAt === null || wk.resetsAt <= now || wk.resetsAt - now > rails.burstWithin) return false;
  const reset = (w: LimitWindow) => !!w.resetsAt && w.resetsAt <= now;
  const session = s.windows.find((w) => w.kind === 'session' || w.kind === 'five_hour');
  if (session && !reset(session) && Math.round(session.percent) >= rails.burstSessionUnder) return false;
  return s.windows.filter((w) => w !== session && !reset(w)).every((w) => {
    const hours = w.resetsAt ? Math.max(0, w.resetsAt - now) / 3600 : rails.burstWithin / 3600;
    return Math.round(w.percent) < rails.burstUnder && rails.ceiling - w.percent >= rails.burstRoomPerHour * hours;
  });
}
/** How many workers `s` may run: its own limit if set (the owner's word, always); else more while its weekly window is
 *  under `roomyUnder` (a gateway has no week: the base, unless it has a limit of its own), and `burstPerAccount` in the
 *  last day of its week with room left. */
export function perAccountOf(s: Pick<Sub, 'windows' | 'gateway' | 'dir' | 'id' | 'name'>, now: number, rails = RAILS): number {
  const wk = s.gateway ? undefined : s.windows.find((w) => w.kind === 'weekly_all' || w.kind === 'seven_day');
  const own = ownLimit(s, rails);
  if (own) return own;
  if (bursting(s, now, rails)) return rails.burstPerAccount;
  return wk && (Math.round(wk.percent) < rails.roomyUnder || (wk.resetsAt !== null && wk.resetsAt <= now)) ? rails.roomyPerAccount : rails.perAccount;
}
export const READING_FRESH = 15 * 60; // an older usage reading is not trusted to place a worker

/** A subscription a worker can run on: its sign-in folder, account id and name, its latest windows. */
/** `gateway`: a pay-per-token profile (src/gateway.ts), its one window this month's spend against its cap, and
 *  `providerLimit` the hard limit set on its key at the provider (null: none). */
/** `capHere`: the cap is enforced here (mc config gateway-cap here), not by a provider limit. */
export interface Sub { dir: string; id: string; name: string; windows: LimitWindow[]; at: number; reserved: boolean; gateway?: Gateway; providerLimit?: number | null; capHere?: boolean }

/** The windows that stop every model: the session and the weekly one (a model's own window stops only that model). */
const EVERY_MODEL = ['session', 'five_hour', 'weekly_all', 'seven_day'];
export const everyModel = (s: Pick<Sub, 'windows'>) => s.windows.filter((w) => EVERY_MODEL.includes(w.kind));
const weekly = (s: Pick<Sub, 'windows'>) => s.windows.find((w) => w.kind === 'weekly_all' || w.kind === 'seven_day')?.percent ?? 50;

/** A name matches a subscription by the name given it, its account id or its folder's name. */
export const matches = (s: Pick<Sub, 'dir' | 'id' | 'name'>, name: string) => !!name && (name === s.name || name === s.id || (!!s.dir && name === basename(s.dir)));

/** Each account read, on the first folder signed in to it (a profile folder before the default sign-in). */
export function subsOf(accounts: AccountLimits[], dirs: string[], accountOf: (dir: string) => string | null, label: (id: string) => string | null, reserve: string[]): Sub[] {
  const dirOf = new Map<string, string>();
  for (const d of [...dirs.filter(Boolean), ...dirs.filter((d) => !d)]) { const id = accountOf(d); if (id && !dirOf.has(id)) dirOf.set(id, d); }
  return accounts.filter((a) => dirOf.has(a.id)).map((a) => {
    const dir = dirOf.get(a.id)!;
    const s = { dir, id: a.id, name: label(a.id) ?? (dir ? basename(dir) : 'default'), windows: a.windows, at: a.at, reserved: false };
    return { ...s, reserved: reserve.some((r) => matches(s, r)) };
  });
}

/** Why a worker (named `worker`) may not go onto `s` now, or null. `count`: workers on it now; `total`: on all. */
export function refusal(s: Sub, count: number, total: number | null, now: number, rails = RAILS, worker = ''): string | null {
  if (s.reserved) return `${s.name} is reserved (mc config reserve)`;
  if (now - s.at > READING_FRESH) return `${s.name} has no usage reading from the last ${READING_FRESH / 60} minutes`;
  if (s.gateway) {
    // Spend already running is stopped either by the provider's hard limit on the key, or (gateway-cap here) by the
    // drive, which stops a gateway's workers at its cap; then no new worker from 90%, as the drive runs every ten minutes.
    if (!s.capHere && (s.providerLimit == null || s.providerLimit > s.gateway.cap)) return `${s.name} needs a hard limit of US$${s.gateway.cap} or less set on its key at OpenRouter first${s.providerLimit != null ? ` (it is US$${s.providerLimit})` : ''}, or keep the cap here (mc config gateway-cap here, with mc drive on)`;
    const spent = s.windows[0]?.percent ?? 100;
    if (spent >= 100) return `${s.name} has spent its US$${s.gateway.cap} for the month`;
    if (s.capHere && spent >= rails.ceiling) return `${s.name} is at ${Math.round(spent)}% of its US$${s.gateway.cap} for the month (no new worker from ${rails.ceiling}% while the cap is kept here)`;
    if (worker && !takesJob(s.gateway, worker)) return `${s.name} takes only ${s.gateway.jobs.length ? s.gateway.jobs.join(', ') : 'the jobs mc config gateway names'}, not ${worker}`;
  }
  const full = everyModel(s).filter((w) => w.percent >= rails.ceiling && !(w.resetsAt && w.resetsAt <= now)).sort((a, b) => b.percent - a.percent)[0];
  if (full) return `${s.name} is at ${Math.round(full.percent)}% of its ${full.label.toLowerCase()} window (the rail is ${rails.ceiling}%)`;
  const most = perAccountOf(s, now, rails);
  if (count >= most) return `${s.name} already runs ${count} workers (at most ${most}${ownLimit(s, rails) ? ', its own limit (mc config account-workers)' : bursting(s, now, rails) ? ` in the last ${Math.round(rails.burstWithin / 3600)} hours of its week` : most > rails.perAccount ? ` while its week is under ${rails.roomyUnder}% used` : ''})`;
  if (total !== null && total >= rails.total) return `${total} workers are running in all (at most ${rails.total})`;
  return null;
}

/** Where a worker goes when none is named: past the rails, never `from`; one in the last day of its week first (its
 *  room is lost at the reset); then the most weekly room, less two points for each worker already there (a rotator's rule). */
export function pickTarget(subs: Sub[], counts: Map<string, number>, total: number | null, from: string | null, now: number, rails = RAILS, worker = '', paid = false): Sub | null {
  const ok = subs.filter((s) => s.id !== from && !refusal(s, counts.get(s.id) ?? 0, total, now, rails, worker));
  // Pay-per-token only when asked for (--paid), and only when no subscription has room: then the least spent.
  const subscription = ok.filter((s) => !s.gateway);
  if (!subscription.length && paid) return ok.filter((s) => s.gateway).sort((a, b) => a.windows[0].percent - b.windows[0].percent || a.name.localeCompare(b.name))[0] ?? null;
  return subscription
    .sort((a, b) => Number(bursting(b, now, rails)) - Number(bursting(a, now, rails)) || (100 - weekly(b) - 2 * (counts.get(b.id) ?? 0)) - (100 - weekly(a) - 2 * (counts.get(a.id) ?? 0)) || a.name.localeCompare(b.name))[0] ?? null;
}

/** A name on the skip list (workers other sessions own): one per line, `#` comments, `prefix*` for a family. */
export function skipped(name: string, file: string): boolean {
  let lines: string[] = [];
  try { lines = readFileSync(expand(file), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')); } catch { return false; }
  return lines.some((l) => (l.endsWith('*') ? name.startsWith(l.slice(0, -1)) : name === l));
}

/** A worker's prompt: its brief (mc config worker-brief, {name} filled in) unless a file is given,
 *  with the continuation note first when it is a move. Null when there is neither. */
export function promptFor(name: string, briefPattern: string, file: string | null, note: string | null, driveBriefs = false): string | null {
  // The brief pattern's file, else one the drive wrote for a worker it started.
  // driveBriefs (a move or nudge, never a new start): also the brief the drive wrote when it started this worker.
  const paths = file ? [expand(file)] : [...(briefPattern ? [expand(briefPattern.replaceAll('{name}', name))] : []), ...(driveBriefs ? [join(mcHome(), 'briefs', `${name}.md`)] : [])];
  let text = '';
  for (const p of paths) { try { text = readFileSync(p, 'utf8'); break; } catch { /* the next */ } }
  if (!text.trim()) return null; // an empty brief is no brief: a moved worker would carry on with no task
  return (note ? note.trim() + '\n\n' : '') + text;
}

/** The new session's short id, as `claude --bg` prints it in its hint ("claude stop <id>"). */
export const startedId = (out: string) => /claude (?:stop|attach|logs) ([A-Za-z0-9_-]{4,})/.exec(out)?.[1] ?? null;

/** Why a background job Claude Code accepted ended before it began (its jobs/<id>/state.json), or null: `claude --bg`
 *  exits 0 once the job is queued, so a bad option (an --agent the folder lacks) shows only here. A job has begun once
 *  it has a transcript (linkScanPath). `settled`: begun, or ended, so there is nothing more to wait for. `held`: Claude
 *  Code says it sits at a startup dialog. It says that of any job not ready about 45 seconds in, so of a slow start
 *  too, which gets past it by itself: one reading is no verdict (watchStart gives it time), and it is not settled.
 *  `unread`: the file could not be read as a state, which is no reading at all. */
export function startCrash(stateJson: string | null): { crashed: string | null; settled: boolean; held?: true; unread?: true } {
  let o: { state?: string; detail?: string; linkScanPath?: string; needs?: string; tempo?: string } | null = null;
  try { o = JSON.parse(stateJson ?? ''); } catch { /* unread, below */ }
  // Not there yet, half-written, or not a state at all: it says nothing either way.
  if (!o || typeof o !== 'object') return { crashed: null, settled: false, unread: true };
  if (o.linkScanPath) return { crashed: null, settled: true };
  if (o.state === 'failed' || o.state === 'stopped' || o.state === 'done') return { crashed: String(o.detail || o.state).slice(0, 300), settled: true };
  // A slow start that has got past it keeps the words for a few seconds, with its tempo back to active: not held.
  if (/startup dialog/i.test(String(o.detail ?? '')) && o.tempo !== 'active') return { crashed: [o.detail, o.needs].filter(Boolean).join(': ').slice(0, 300), settled: false, held: true };
  return { crashed: null, settled: false };
}

/** Seconds a start is watched for its job to begin, and for how long once Claude Code has called it held at a startup
 *  dialog. A slow start wears that label from about 45 seconds until it is ready (one on a busy laptop: 46 to 86
 *  seconds), so only a job still held after HELD_WATCH is one nobody will get past it. */
export const START_WATCH = 60, HELD_WATCH = 180;
/** Seconds in a row a held job's state file may be unreadable before it counts as gone (one being written is a moment). */
const GONE_AFTER = 10;

/** Watch a job `claude --bg` just queued: `read` gives its state file, `wait` passes a second. `begun`: it has a
 *  transcript. `crashed`: it ended before it began, and why. `held`: still at a startup dialog after HELD_WATCH, with
 *  what it says in `crashed`: the caller stops it, or it holds its name and a slot for good. None of the three: not
 *  begun yet, and nothing wrong seen. A held job whose state file then stays unreadable was removed: an end. */
export function watchStart(read: () => string | null, wait: () => void): { begun: boolean; crashed: string | null; held: boolean } {
  let slow = false, held: string | null = null, unread = 0;
  for (let i = 0; i <= (slow ? HELD_WATCH : START_WATCH); i++) {
    if (i) wait();
    const c = startCrash(read());
    if (c.unread) {
      // The last reading that could be read stands: one bad read at the end is not a way out.
      if (held !== null && ++unread > GONE_AFTER) return { begun: false, crashed: 'its job was removed while it was held at a startup dialog', held: false };
      continue;
    }
    unread = 0;
    held = c.held ? c.crashed : null;
    if (held !== null) { slow = true; continue; }
    if (c.crashed) return { begun: false, crashed: c.crashed, held: false };
    if (c.settled) return { begun: true, crashed: null, held: false };
  }
  return { begun: false, crashed: held, held: held !== null };
}

// --- Sign-ins that cannot start a worker in a folder ----------------------------------------------------
// A sign-in that has not trusted a folder refuses a background job there, and one held at a startup dialog never
// begins it. Only the person can fix either, in that folder under that sign-in. So the pair is left alone for a
// day, the start goes to the next sign-in, and the person is told once, with the command.

export const BLOCKED_FOR = 24 * 3600;
export const BLOCKS_FILE = () => join(mcHome(), 'start-blocks.json');
/** Whether a start Claude Code refused is the sign-in's trouble in that folder (another sign-in may manage), not the
 *  worker's. A job held at a startup dialog is the other such case: the start says so itself (held), since a job
 *  that ended can carry the same words. */
export const blockedStart = (why: string) => /not trusted/i.test(why);
/** By the folder itself, however it is spelled (a start gives the path asked for, a move the one Claude Code lists). */
export const blockKey = (s: Pick<Sub, 'id'>, cwd: string) => `${s.id} ${(() => { try { return realpathSync(cwd); } catch { return resolve(cwd); } })()}`;
/** pickTarget, passing over the sign-ins `shut` for this start (they could not start a worker in its folder). When
 *  none is left with room, `lost` names the shut ones that had room: said apart from "no room anywhere", which the
 *  drive takes to mean nothing more can start this pass, in any folder. A subscription shut here but with room is not
 *  "no subscription has room": nothing is paid for (a gateway) to get round a folder the person has yet to open to it. */
export function pickOpen(subs: Sub[], shut: (s: Sub) => boolean, counts: Map<string, number>, total: number | null, from: string | null, now: number, rails = RAILS, worker = '', paid = false): { to: Sub } | { lost: Sub[] } {
  const roomy = (s: Sub) => shut(s) && s.id !== from && !refusal(s, counts.get(s.id) ?? 0, total, now, rails, worker);
  const subscriptions = subs.filter((s) => !s.gateway && roomy(s));
  const to = pickTarget(subs.filter((s) => !shut(s)), counts, total, from, now, rails, worker, paid && !subscriptions.length);
  return to ? { to } : { lost: [...subscriptions, ...(paid ? subs.filter((s) => s.gateway && roomy(s)) : [])] };
}
/** The pairs still left alone at `now`: "<account id> <folder>" and when its start failed. */
export function startBlocks(now: number): Record<string, number> {
  try {
    return Object.fromEntries(Object.entries(JSON.parse(readFileSync(BLOCKS_FILE(), 'utf8')) as Record<string, unknown>).filter((e): e is [string, number] => typeof e[1] === 'number' && now - e[1] < BLOCKED_FOR));
  } catch { return {}; }
}

export interface Logged { at: number; action: 'start' | 'move'; name: string; from?: string; to: string; old?: string; new?: string | null; why?: string; by?: string }
export const MOVES_FILE = () => join(mcHome(), 'worker-moves.jsonl');
export function logMove(m: Logged): void {
  try { appendFileSync(MOVES_FILE(), JSON.stringify(m) + '\n', { mode: 0o600 }); } catch { /* the page note still says it */ }
}

// --- Moves asked on the page ----------------------------------------------------------------------------
// The hub hands every laptop the moves nobody took. This laptop takes one only when it runs that worker, runs
// it through `mc worker move` (one a pass), and keeps the outcome on disk until the hub has it; mc asks skips an
// ask whose outcome is still on disk, so a hub that did not answer never makes the next pass move it again.
// A worker is matched by name: two laptops of one person running workers of the same name would both match.

export interface MoveAsk { id: string; name: string; to: string }
export interface MoveOutcome { id: string; state: 'done' | 'refused' | 'failed'; message: string }
export const WORKER_BUSY = 3; // mc worker's exit when another start or move holds the lock: try again later
export const WORKER_NEVER = 4; // mc worker answer's exit when it refuses for good: the same answer tried later is refused again
const validAsk = (m: any): m is MoveAsk => typeof m?.id === 'string' && /^[A-Za-z0-9-]{1,100}$/.test(m.id) && typeof m.name === 'string' && typeof m.to === 'string';

/** What `mc asks` runs for a page ask: a Restart is a nudge (stopped and resumed in its own session), any other a move. */
export const pageRunArgv = (name: string, to: string) => (to === 'restart' ? ['worker', 'nudge', name, '--by', 'page'] : ['worker', 'move', name, '--to', to, '--by', 'page']);

/** One pass: the first ask this laptop can do. Returns what it did, for the log. */
export async function pageMovePass(asks: unknown[], d: {
  runsHere: (name: string) => boolean;
  take: (id: string) => Promise<boolean>;
  run: (name: string, to: string) => Promise<{ code: number | null; out: string; why: string }>;
  report: (o: MoveOutcome) => Promise<void>;
}): Promise<string | null> {
  for (const m of asks) {
    if (!validAsk(m)) continue;
    const bad = !/^[A-Za-z0-9._-]{1,100}$/.test(m.name) ? 'not a worker name mc can move' : m.to !== 'restart' && !/^[0-9a-f]{1,16}$/.test(m.to) ? 'not a subscription id' : '';
    if (!bad && !d.runsHere(m.name)) continue; // another laptop's worker, or gone: left for whoever has it
    if (!(await d.take(m.id))) continue;
    if (bad) { await d.report({ id: m.id, state: 'refused', message: bad }); return `${m.name}: ${bad}`; }
    const r = await d.run(m.name, m.to);
    if (r.code === WORKER_BUSY) return `${m.name}: another start or move is running, tried again next pass`;
    const said = r.out.trim().split('\n').filter(Boolean).pop() ?? '';
    await d.report({ id: m.id, state: r.code === 0 ? 'done' : r.code === 2 ? 'refused' : 'failed', message: (said || r.why || `exit ${r.code}`).slice(0, 500) });
    return `${m.name}: ${said || r.why}`;
  }
  return null;
}
