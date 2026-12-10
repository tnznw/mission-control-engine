import { test } from 'node:test';
import assert from 'node:assert/strict';
import { beat, local, movement, nextHash, weekdaySeconds, type HeartProject, type HeartSession, type HeartState } from '../src/heartbeat.ts';

const TZ = 'Australia/Sydney';
const WED_NOON = Math.floor(Date.parse('2026-12-02T01:00:00Z') / 1000); // Wednesday 12:00 in Sydney (UTC+11)
const SAT_NOON = WED_NOON + 3 * 86400;
const WED_NIGHT = WED_NOON + 11 * 3600; // 23:00
const H = 3600;
const none = (): HeartState => ({ flags: {}, next: {} });
const mv = (last: number | null, merges3h = 0) => ({ merges1h: 0, merges3h, mergesToday: merges3h, commits1h: 0, commits3h: 0, commitsToday: 0, last });
const proj = (id: string, last: number | null, extra: Partial<HeartProject> = {}): HeartProject => ({ id, name: id.toUpperCase(), status: 'active', nextHash: 'h-' + id, summaryAt: WED_NOON - 30 * 86400, movement: mv(last), ...extra });
const sess = (name: string, quietFor: number, extra: Partial<HeartSession> = {}): HeartSession => ({ session: 's-' + name, name, project: 'shop', lastAt: WED_NOON - quietFor, handedAt: 0, background: true, ...extra });

test('local: the hour, weekday and midnight in the person\'s zone, on a day the clocks move too', () => {
  assert.deepEqual(local(WED_NOON, TZ), { hour: 12, minute: 0, weekday: 3, midnight: WED_NOON - 12 * H });
  const LH = Math.floor(Date.parse('2026-10-04T01:00:00Z') / 1000); // Lord Howe moves half an hour, at 02:00 on 4 Oct
  assert.equal(local(LH, 'Australia/Lord_Howe').midnight, Math.floor(Date.parse('2026-10-03T13:30:00Z') / 1000), 'midnight was UTC+10:30');
  assert.equal(local(SAT_NOON, TZ).weekday, 6);
  const DST_NOON = Math.floor(Date.parse('2026-10-04T01:00:00Z') / 1000); // Sunday 4 Oct, clocks went forward at 02:00 (now UTC+11)
  assert.equal(local(DST_NOON, TZ).midnight, Math.floor(Date.parse('2026-10-03T14:00:00Z') / 1000), 'midnight was still UTC+10');
});

test('movement: counts per window and the newest moment', () => {
  const now = WED_NOON, m = movement([now - 600, now - 2 * H, now - 5 * H], [now - 30 * 60, now - 20 * H], now, now - 12 * H);
  assert.deepEqual(m, { merges1h: 1, merges3h: 1, mergesToday: 1, commits1h: 1, commits3h: 2, commitsToday: 3, last: now - 600 });
  assert.equal(movement([], [], now, now - 12 * H).last, null);
});

test('beat: one flag per condition, listing everything under it; handed-in sessions are not quiet', () => {
  const sessions = [sess('a', 2 * H), sess('b', 3 * H, { project: 'blog', background: false }), sess('c', 2 * H, { handedAt: WED_NOON - 2 * H - 20 }), sess('e', 2 * H, { handedAt: WED_NOON - 2 * H - 10 * 60 }), sess('d', 5 * 60), sess('old', 30 * H)];
  const r = beat([proj('shop', WED_NOON - 600)], sessions, [], none(), WED_NOON, TZ);
  assert.deepEqual(r.flags.map((f) => f.key), ['quiet', 'stale']);
  assert.match(r.flags[0].text, /^3 sessions quiet 90 min or more .*: b \(blog, 3 h 0 min\), a \(shop, 2 h 0 min\), e \(shop, 2 h 0 min\)$/, 'c handed in 20 s before its last message; e ten minutes before, so not');
  assert.match(r.flags[1].text, /^1 session silent over a day still listed live: old \(shop, 30 h 0 min\)$/);
  assert.ok(r.flags.every((f) => f.project === 'mission-control'));
  assert.match(r.note!, /nothing moved in 3 h/);
  assert.match(r.note!, /1 session working, 3 quiet 90 min\+, 1 stale/);
});

test('beat: stalled is moved this week but not for a day, on weekdays; over a week is dormant, in the note only', () => {
  const projects = [proj('busy', WED_NOON - H), proj('stalled', WED_NOON - 30 * H), proj('dormant', WED_NOON - 9 * 86400), proj('paused', WED_NOON - 30 * H, { status: 'paused' }), proj('unread', null, { movement: null })];
  const prev: HeartState = { flags: {}, next: { stalled: { hash: 'h-stalled', since: WED_NOON - 40 * H }, dormant: { hash: 'h-dormant', since: WED_NOON - 20 * 86400 } } };
  const r = beat(projects, [], [], prev, WED_NOON, TZ);
  assert.deepEqual(r.flags.map((f) => [f.key, f.text]), [['stalled', '1 active project moved this week but not for a day (no commit or merge, next unchanged): STALLED (30 h)']]);
  assert.match(r.note!, /1 stalled, 1 active project dormant over a week; 1 not read\./);
  assert.deepEqual(beat(projects, [], [], prev, SAT_NOON, TZ).flags, [], 'not on a weekend');
  // Friday 17:00 to Monday 08:00 is 15 weekday hours, not a stall.
  const FRI_5PM = WED_NOON + 2 * 86400 + 5 * H, MON_8AM = WED_NOON + 5 * 86400 - 4 * H;
  assert.equal(weekdaySeconds(FRI_5PM, MON_8AM, TZ), 15 * H);
  assert.deepEqual(beat([proj('fri', FRI_5PM)], [], [], { flags: {}, next: { fri: { hash: 'h-fri', since: FRI_5PM } } }, MON_8AM, TZ).flags, []);
  assert.deepEqual(Object.keys(beat([proj('busy', WED_NOON)], [], [], prev, WED_NOON, TZ).state.next), ['busy'], 'projects gone are forgotten');
  // A changed next counts as movement.
  const changed = beat([proj('stalled', WED_NOON - 30 * H, { nextHash: 'new' })], [], [], prev, WED_NOON, TZ);
  assert.deepEqual([changed.flags, changed.state.next.stalled], [[], { hash: 'new', since: WED_NOON }]);
});

test('beat: at most once per condition every 6 hours; quiet hours send nothing but a job that is down', () => {
  const s = [sess('a', 2 * H)];
  const first = beat([], s, [], none(), WED_NOON, TZ);
  assert.equal(first.flags.length, 1);
  assert.deepEqual(beat([], s, [], first.state, WED_NOON + 5 * H, TZ).flags, [], 'five hours later: not again');
  assert.equal(beat([], [sess('a', 8 * H)], [], first.state, WED_NOON + 6 * H, TZ).flags.length, 1, 'six hours later: again');
  const night = beat([], s, [{ label: 'rotator', running: false }, { label: 'runner', running: true }], none(), WED_NIGHT, TZ);
  assert.deepEqual([night.note, night.flags.map((f) => [f.text, f.anytime])], [null, [['Scheduled job rotator is not running', true]]]);
  // A condition gone for over a day is forgotten.
  const later = beat([], [], [], first.state, WED_NOON + 31 * H, TZ);
  assert.deepEqual(later.state.flags, {});
});

test('nextHash: the tasks and their dates, nothing else', () => {
  assert.equal(nextHash([{ task: 'a' }]), nextHash([{ task: 'a' }]));
  assert.notEqual(nextHash([{ task: 'a' }]), nextHash([{ task: 'a', due: '2026-12-04' }]));
});

test('a priority project is flagged after three quiet weekday hours', () => {
  const projects = [proj('alpha', WED_NOON - 4 * H, { nextHash: 'h' }), proj('other', WED_NOON - 4 * H)];
  const prev: HeartState = { flags: {}, next: { alpha: { hash: 'h', since: WED_NOON - 40 * H }, other: { hash: 'h-other', since: WED_NOON - 40 * H } } };
  const r = beat(projects, [], [], prev, WED_NOON, TZ, 'mission-control', ['alpha']);
  assert.deepEqual(r.flags.map((f) => [f.key, f.text]), [['priority', '1 priority project quiet for over three hours (no commit or merge, next unchanged): ALPHA (4 h)']]);
  assert.deepEqual(beat(projects, [], [], prev, WED_NOON, TZ, 'mission-control', []).flags, [], 'not without priority');
});
