// The heartbeat: every 30 minutes, is the work across every project actually moving? It reads each
// project's commits and merges, its summary's `next`, and every live Claude Code session, then sends one
// combined note to the page and flags what has stopped: a session quiet for 90 minutes with nothing
// handed in since, sessions silent over a day still listed live, an active project that moved this week
// but nothing for a day (weekdays; one quiet over a week is dormant, counted in the note), and a scheduled
// job that is not running. Each condition is one flag listing everything under it, sent at most every
// 6 hours, and only between 08:00 and 22:00 in the person's zone, except a job that is down.
import { createHash } from 'node:crypto';

export const QUIET = 90 * 60, STALE = 24 * 3600, STALLED = 24 * 3600, DORMANT = 7 * 86400, FLAG_EVERY = 6 * 3600;

/** What one project did: commits and merges on its default branch in the last hour, three hours and since
 *  midnight; `last` the newest of them (epoch seconds). Null counts: the repo could not be read. */
export interface Movement { merges1h: number; merges3h: number; mergesToday: number; commits1h: number; commits3h: number; commitsToday: number; last: number | null }
export interface HeartProject { id: string; name: string; status: string; nextHash: string; summaryAt: number; movement: Movement | null }
export interface HeartSession { session: string; name: string; project: string; lastAt: number; handedAt: number; background: boolean }
export interface HeartJob { label: string; running: boolean }
export interface HeartState { flags: Record<string, number>; next: Record<string, { hash: string; since: number }> }
export interface Flag { key: string; project: string; text: string; anytime?: true }

export const nextHash = (next: { task: string; due?: string }[]) => createHash('sha256').update(JSON.stringify(next.map((n) => [n.task, n.due ?? '']))).digest('hex').slice(0, 16);

/** A moment in `tz`: its hour, minute and weekday, and the local midnight that began its day (right on a day the clocks moved, by whatever amount). */
export function local(t: number, tz: string): { hour: number; minute: number; weekday: number; midnight: number } {
  const wall = (x: number) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short' }).formatToParts(new Date(x * 1000)).map((q) => [q.type, q.value]));
    return { p, asUtc: Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour) % 24, Number(p.minute), Number(p.second)) / 1000 };
  };
  const { p, asUtc } = wall(t);
  const hour = Number(p.hour) % 24, minute = Number(p.minute);
  // Midnight as wall-clock time, then moved by the change in the zone's offset between then and now.
  let midnight = t - (hour * 3600 + minute * 60 + Number(p.second));
  midnight += (asUtc - t) - (wall(midnight).asUtc - midnight);
  return { hour, minute, weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday), midnight };
}

/** Seconds of Monday to Friday (in `tz`) between two moments, a day at most counted an hour at a time. */
export function weekdaySeconds(from: number, to: number, tz: string): number {
  let n = 0;
  for (let t = from; t < to; t += 3600) { const d = local(t, tz).weekday; if (d >= 1 && d <= 5) n += Math.min(3600, to - t); }
  return n;
}

/** Slack between a hand-in and the session's last message: a session writes its transcript after it saves a file. */
export const HANDED_SLACK = 5 * 60;

const mins = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min` : `${Math.floor(s / 60)} min`);

/** One beat: the note, the flags due now (each at most every FLAG_EVERY, none in quiet hours but a job's),
 *  and the state to keep, with each due flag marked sent now: the caller puts back `prev`'s time for one the
 *  hub did not take, so it goes again next beat. `state` is not changed. `home`: the project the note and the combined flags go to. */
export function beat(projects: HeartProject[], sessions: HeartSession[], jobs: HeartJob[], prev: HeartState, now: number, tz: string, home = 'mission-control', priority: string[] = []): { note: string | null; flags: Flag[]; state: HeartState; snapshot: { id: string; movement: Movement | null; nextChangedAt: number; working: number }[] } {
  // Rebuilt from the projects there are now, so a project gone is forgotten.
  const state: HeartState = { flags: { ...prev.flags }, next: {} };
  for (const p of projects) {
    const had = prev.next[p.id];
    state.next[p.id] = !had ? { hash: p.nextHash, since: p.summaryAt } : had.hash !== p.nextHash ? { hash: p.nextHash, since: now } : had;
  }
  const at = local(now, tz), day = at.hour >= 8 && at.hour < 22, weekday = at.weekday >= 1 && at.weekday <= 5;
  const due: Flag[] = [];

  const quiet = sessions.filter((s) => now - s.lastAt >= QUIET && now - s.lastAt < STALE && s.handedAt < s.lastAt - HANDED_SLACK).sort((a, b) => a.lastAt - b.lastAt);
  const stale = sessions.filter((s) => now - s.lastAt >= STALE).sort((a, b) => a.lastAt - b.lastAt);
  const list = <T,>(xs: T[], show: (x: T) => string, n = 12) => xs.slice(0, n).map(show).join(', ') + (xs.length > n ? `, and ${xs.length - n} more` : '');
  const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;
  if (quiet.length) due.push({ key: 'quiet', project: home, text: `${plural(quiet.length, 'session')} quiet 90 min or more with nothing handed in since (no handoff, report or summary update): ${list(quiet, (s) => `${s.name} (${s.project}, ${mins(now - s.lastAt)})`)}` });
  if (stale.length) due.push({ key: 'stale', project: home, text: `${plural(stale.length, 'session')} silent over a day still listed live: ${list(stale, (s) => `${s.name} (${s.project}, ${mins(now - s.lastAt)})`)}` });

  const movedAt = (p: HeartProject) => Math.max(p.movement?.last ?? 0, state.next[p.id].since);
  const active = projects.filter((p) => p.status === 'active' && p.movement);
  // A day of weekdays without movement: Friday evening to Monday morning is not a stall.
  const stalled = weekday ? active.filter((p) => now - movedAt(p) < DORMANT && weekdaySeconds(movedAt(p), now, tz) >= STALLED).sort((a, b) => movedAt(a) - movedAt(b)) : [];
  const dormant = active.filter((p) => now - movedAt(p) >= DORMANT);
  if (stalled.length) due.push({ key: 'stalled', project: home, text: `${plural(stalled.length, 'active project')} moved this week but not for a day (no commit or merge, next unchanged): ${list(stalled, (p) => `${p.name} (${Math.floor((now - movedAt(p)) / 3600)} h)`)}` });
  // A priority project (mc config priority) is flagged after three quiet weekday hours, not a day.
  const lagging = weekday ? active.filter((p) => priority.includes(p.id) && weekdaySeconds(movedAt(p), now, tz) >= 3 * 3600).sort((a, b) => priority.indexOf(a.id) - priority.indexOf(b.id)) : [];
  if (lagging.length) due.push({ key: 'priority', project: home, text: `${plural(lagging.length, 'priority project')} quiet for over three hours (no commit or merge, next unchanged): ${list(lagging, (p) => `${p.name} (${Math.floor((now - movedAt(p)) / 3600)} h)`)}` });
  for (const j of jobs.filter((x) => !x.running)) due.push({ key: `job ${j.label}`, project: home, text: `Scheduled job ${j.label} is not running`, anytime: true });

  const flags = due.filter((f) => (day || f.anytime) && now - (state.flags[f.key] ?? 0) >= FLAG_EVERY);
  for (const f of flags) state.flags[f.key] = now;
  // Keys of conditions gone a day ago are forgotten, so the file never grows.
  for (const [k, t] of Object.entries(state.flags)) if (now - t > FLAG_EVERY + 24 * 3600 && !due.some((f) => f.key === k)) delete state.flags[k];

  const moved3 = projects.filter((p) => p.movement && p.movement.merges3h + p.movement.commits3h > 0)
    .sort((a, b) => (b.movement!.merges3h + b.movement!.commits3h) - (a.movement!.merges3h + a.movement!.commits3h));
  const working = sessions.filter((s) => now - s.lastAt < 10 * 60);
  const unread = projects.filter((p) => p.status === 'active' && !p.movement).length;
  const note = day ? [
    `Heartbeat ${String(at.hour).padStart(2, '0')}:${String(at.minute).padStart(2, '0')}:`,
    moved3.length ? `${moved3.length} project${moved3.length === 1 ? '' : 's'} moved in 3 h (${moved3.slice(0, 6).map((p) => `${p.id} ${p.movement!.merges3h} merged, ${p.movement!.commits3h} commits`).join('; ')}${moved3.length > 6 ? '; …' : ''});` : 'nothing moved in 3 h;',
    `${working.length} session${working.length === 1 ? '' : 's'} working, ${quiet.length} quiet 90 min+, ${stale.length} stale;`,
    `${stalled.length} stalled, ${dormant.length} active project${dormant.length === 1 ? '' : 's'} dormant over a week${unread ? `; ${unread} not read` : ''}.`,
  ].join(' ') : null;
  const snapshot = projects.map((p) => ({ id: p.id, movement: p.movement, nextChangedAt: state.next[p.id].since, working: working.filter((s) => s.project === p.id).length }));
  return { note, flags, state, snapshot };
}

/** Commits and merges from timestamps (epoch seconds): merges are merged PRs, or merge commits for a folder with no repo online. */
export function movement(commits: number[], merges: number[], now: number, midnight: number): Movement {
  const n = (list: number[], since: number) => list.filter((t) => t >= since).length;
  return {
    merges1h: n(merges, now - 3600), merges3h: n(merges, now - 3 * 3600), mergesToday: n(merges, midnight),
    commits1h: n(commits, now - 3600), commits3h: n(commits, now - 3 * 3600), commitsToday: n(commits, midnight),
    last: [...commits, ...merges].reduce<number | null>((m, t) => (m === null || t > m ? t : m), null),
  };
}
