// This laptop's Mission Control settings: ~/.mission-control/config.json (chmod 600: it holds the
// hub token, so never print or commit it). Every key is optional. A missing key means the first
// install, Tenzin's own (Tenzin, Melbourne, ~/Projects, stubs/, the README map), so that install
// keeps working untouched; `mc init` writes every key for anyone else (docs/SHELL.md).
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { validGateway } from './gateway.ts';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface Config {
  hubUrl?: string; // e.g. https://missioncontrol.example.com/api/hub
  hubToken?: string;
  owner?: string; // the person the session rules name ("report anything <owner> must decide")
  timezone?: string; // IANA, for dates shown on this laptop
  roots?: string[]; // folders scanned for PROJECT.md files kept inside their projects
  summaries?: string; // the folder of summaries kept in Mission Control, away from their projects
  newSummaries?: 'mission-control' | 'project'; // where a new project's summary goes by default
  map?: boolean; // keep the project list in <first root>/README.md
  live?: boolean; // live sessions on the dashboard: sends each session's state and Claude's last message (src/live.ts)
  cacheWarn?: boolean; // hold back the first message after a session's prompt cache closed, once, with its cost (src/cache.ts)
  limits?: boolean; // each Claude account's usage limits to the hub, read every few minutes (src/limits.ts)
  accountDirs?: string[]; // the sign-in folders to read limits from: 'default' is Claude Code's own, '<dir>/*' each folder in it
  workers?: boolean; // the background workers (claude --bg) to the hub every two minutes (src/workers.ts)
  digests?: boolean; // each session's prompts and Claude's replies, trimmed, to the hub for summaries (src/digest.ts)
  feed?: string; // a status feeder: a command run every ten minutes that sends mc progress and mc workers --extras
  workerSubagents?: string[]; // subagents folders where an orchestrating session's workers run (src/workers.ts subagentWorkers)
  workerAgentType?: string; // the agent type those workers have ('*': any; none set: subagents are not read)
  answer?: string[]; // how an answer given on the page reaches its question: a command, {id} and {answer} filled in (mc answers)
  reserve?: string[]; // subscriptions no worker is started or moved onto (by the name given, account id or folder name)
  workerArgs?: string[]; // the options every started worker gets, e.g. ["--permission-mode", "auto", "--model", "sonnet"]
  workerBrief?: string; // a worker's prompt file, {name} filled in; a worker with none is never moved
  workerNote?: string; // put before the brief when a worker is moved: it is the same work, carried on
  workerSkip?: string; // a file of worker names other sessions own (one per line, prefix* for a family): never moved
  heartbeat?: boolean; // every 30 minutes: is every project moving (src/heartbeat.ts), one note and flags to the hub
  heartbeatHome?: string; // the project the heartbeat's note and combined flags go to
  heartbeatHandoffs?: string[]; // where a session hands in work, {name} filled in: a file newer than its last message counts as handed in
  heartbeatJobs?: string[]; // scheduled jobs that must be running, "label=process pattern" (pgrep -f)
  drive?: boolean; // every ten minutes (launchd, mc drive --install): nudge quiet workers, fill free slots, start project workers
  drivePlans?: string; // where a planned queue item's plan is, {slug} filled in; an item with no plan file is never started
  driveRepo?: string; // the folder a queue item with no project of its own is worked in
  driveNote?: string; // a file whose text ends every queue worker's brief, {slug} and {name} filled in: the owner's rules for them (how a finished PR is handed on, where handoffs are)
  driveFixLabel?: string; // a pull request label by which whoever merges asks its worker for a fix: an open pull request that carries it ends its queue item's wait, as one that conflicts with its base does
  priorityWorkers?: Record<string, number>; // how many workers a priority project may have (default 2)
  workerTotal?: number; // workers on all subscriptions and gateways together (default the rails' 12)
  accountWorkers?: Record<string, number>; // a subscription's or gateway's own worker limit by its id, in place of 3 (a subscription: 4 under 60% weekly, or 6 in the last day of its week)
  priority?: string[]; // project ids the drive puts first (workers, nudges) and the heartbeat watches closer, most wanted first
  brain?: boolean; // the drive's brain (src/brain.ts): a model picks resume, stop or flag for quiet workers the rules leave
  brainModel?: string; // the model it thinks with (default sonnet), on the subscription with the most room
  gatewayCap?: 'provider' | 'here'; // who stops spend already running: the provider's hard limit on the key (default), or the drive here
  gateways?: { name: string; url: string; keyVar: string; model: string; cap: number; jobs: string[] }[]; // pay-per-token worker profiles (src/gateway.ts)
}

/** This engine: src/, bin/mc, starter/, the project-summary skill. */
export const ENGINE = resolve(import.meta.dirname, '..');
export const MC_BIN = join(ENGINE, 'bin', 'mc');

export const expand = (p: string) => p.replace(/^~(?=$|\/)/, homedir());
export const tilde = (p: string) => (p === homedir() || p.startsWith(homedir() + '/') ? '~' + p.slice(homedir().length) : p);

/** What a drive-fix-label may be: it goes into a worker's brief, so plain words only, and no space at either end
 *  (GitHub trims a label's name, so one would never match). */
export const FIX_LABEL = /^[\w.:/-](?:[\w .:/-]{0,48}[\w.:/-])?$/;
export const mcHome = () => process.env.MC_HOME ?? join(homedir(), '.mission-control');
export const configFile = () => join(mcHome(), 'config.json');

let cached: Config | null = null;

export function config(): Config {
  if (!cached) {
    try {
      cached = JSON.parse(readFileSync(configFile(), 'utf8')) as Config;
    } catch {
      cached = {};
    }
  }
  return cached;
}

/** Forget the cached file (tests, and after saveConfig). */
export function reloadConfig(): void {
  cached = null;
}

/** Merge `patch` into the config file, keeping every other key (the token included), mode 600. */
export function saveConfig(patch: Partial<Config>): void {
  let current: Config = {};
  try {
    current = JSON.parse(readFileSync(configFile(), 'utf8')) as Config;
  } catch { /* new file */ }
  mkdirSync(mcHome(), { recursive: true, mode: 0o700 });
  writeFileSync(configFile(), JSON.stringify({ ...current, ...patch }, null, 2) + '\n', { mode: 0o600 });
  chmodSync(configFile(), 0o600);
  cached = null;
}

/** The settings with their defaults filled in. */
export function settings() {
  const c = config();
  return {
    owner: c.owner ?? 'Tenzin',
    timezone: c.timezone ?? 'Australia/Melbourne',
    roots: (c.roots ?? ['~/Projects']).map((r) => resolve(expand(r))),
    summaries: resolve(expand(c.summaries ?? join(ENGINE, 'stubs'))),
    newSummaries: c.newSummaries ?? 'project',
    map: c.map ?? true,
    live: c.live ?? false, // off unless switched on: it sends Claude's messages off the laptop
    cacheWarn: c.cacheWarn ?? false, // off unless switched on: it changes what pressing send does
    limits: c.limits ?? false, // off unless switched on: it starts Claude Code once per account every few minutes
    accountDirs: c.accountDirs ?? ['default'],
    workers: c.workers ?? false,
    digests: c.digests ?? false, // off unless switched on: it sends what sessions were asked off the laptop
    feed: c.feed ?? '',
    workerSubagents: Array.isArray(c.workerSubagents) && c.workerSubagents.every((x) => typeof x === 'string') ? c.workerSubagents : [],
    workerAgentType: typeof c.workerAgentType === 'string' ? c.workerAgentType : '',
    answer: Array.isArray(c.answer) && c.answer.every((x) => typeof x === 'string') ? c.answer : [],
    reserve: Array.isArray(c.reserve) && c.reserve.every((x) => typeof x === 'string') ? c.reserve : [],
    workerArgs: Array.isArray(c.workerArgs) && c.workerArgs.every((x) => typeof x === 'string') ? c.workerArgs : [],
    workerBrief: typeof c.workerBrief === 'string' ? c.workerBrief : '',
    workerNote: typeof c.workerNote === 'string' ? c.workerNote : '',
    workerSkip: typeof c.workerSkip === 'string' ? c.workerSkip : '',
    heartbeat: c.heartbeat ?? false,
    heartbeatHome: typeof c.heartbeatHome === 'string' && c.heartbeatHome ? c.heartbeatHome : 'mission-control',
    heartbeatHandoffs: Array.isArray(c.heartbeatHandoffs) && c.heartbeatHandoffs.every((x) => typeof x === 'string') ? c.heartbeatHandoffs : [],
    drive: c.drive ?? false,
    drivePlans: typeof c.drivePlans === 'string' ? c.drivePlans : '',
    driveRepo: typeof c.driveRepo === 'string' ? c.driveRepo : '',
    driveNote: typeof c.driveNote === 'string' ? c.driveNote : '',
    driveFixLabel: typeof c.driveFixLabel === 'string' && FIX_LABEL.test(c.driveFixLabel) ? c.driveFixLabel : '',
    priorityWorkers: c.priorityWorkers && typeof c.priorityWorkers === 'object' ? Object.fromEntries(Object.entries(c.priorityWorkers).filter(([, v]) => Number.isInteger(v) && (v as number) >= 1).map(([k, v]) => [k, Math.min(v as number, typeof c.workerTotal === 'number' && Number.isInteger(c.workerTotal) && c.workerTotal >= 1 && c.workerTotal <= 30 ? c.workerTotal : 12)])) as Record<string, number> : {},
    workerTotal: typeof c.workerTotal === "number" && Number.isInteger(c.workerTotal) && c.workerTotal >= 1 && c.workerTotal <= 30 ? c.workerTotal : undefined,
    accountWorkers: c.accountWorkers && typeof c.accountWorkers === 'object' ? Object.fromEntries(Object.entries(c.accountWorkers).filter(([, v]) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 10)) as Record<string, number> : {},
    priority: Array.isArray(c.priority) && c.priority.every((x) => typeof x === 'string') ? c.priority : [],
    gatewayCap: c.gatewayCap === 'here' ? 'here' as const : 'provider' as const,
    brain: c.brain === true,
    brainModel: typeof c.brainModel === 'string' && /^[\w.:-]{1,60}$/.test(c.brainModel) ? c.brainModel : 'sonnet',
    gateways: Array.isArray(c.gateways) ? c.gateways.filter(validGateway) : [],
    heartbeatJobs: Array.isArray(c.heartbeatJobs) && c.heartbeatJobs.every((x) => typeof x === 'string' && /^[^=]+=.+$/.test(x)) ? c.heartbeatJobs : [],
  };
}
