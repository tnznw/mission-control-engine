import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matches, pageMovePass, pickTarget, promptFor, RAILS, refusal, skipped, startedId, subsOf, WORKER_BUSY, type Sub } from '../src/mover.ts';
import { limitsJson, type LimitWindow } from '../src/limits.ts';
import { allRunning } from '../src/workers.ts';

const NOW = 1_800_000_000;
const win = (kind: string, percent: number, resetsAt: number | null = NOW + 3600): LimitWindow => ({ kind, label: kind === 'session' ? 'Session' : kind === 'weekly_all' ? 'Weekly' : 'Opus weekly', percent, resetsAt, active: false });
const sub = (name: string, session: number, weekly: number, extra: Partial<Sub> = {}): Sub => ({ dir: '/p/' + name, id: name + 'id', name, windows: [win('session', session), win('weekly_all', weekly, NOW + 5 * 86400)], at: NOW - 60, reserved: false, ...extra });

test('rails: reserved, no fresh reading, 90% of a window for every model, 3 on one (4 under 60% weekly), 12 in all', () => {
  assert.match(refusal(sub('a', 10, 10, { reserved: true }), 0, 0, NOW)!, /reserved/);
  assert.match(refusal(sub('a', 10, 10, { at: NOW - 16 * 60 }), 0, 0, NOW)!, /no usage reading/);
  assert.match(refusal(sub('a', 90, 10), 0, 0, NOW)!, /at 90% of its session window/);
  assert.match(refusal(sub('a', 10, 95), 0, 0, NOW)!, /at 95% of its weekly window/);
  assert.equal(refusal(sub('a', 95, 10, { windows: [win('session', 95, NOW - 1), win('weekly_all', 10)] }), 0, 0, NOW), null, 'a window that has reset no longer holds it');
  assert.equal(refusal(sub('a', 10, 10, { windows: [win('session', 10), win('weekly_all', 10), win('weekly_opus', 100)] }), 0, 0, NOW), null, 'one model\'s own window does not stop the others');
  assert.equal(refusal(sub('a', 10, 10), 3, 3, NOW), null, 'under 60% of its week: a fourth');
  assert.match(refusal(sub('a', 10, 10), 4, 4, NOW)!, /already runs 4 workers \(at most 4 while its week is under 60% used\)/);
  assert.match(refusal(sub('a', 10, 60), 3, 3, NOW)!, /already runs 3 workers \(at most 3\)$/, '60% used: back to 3');
  assert.match(refusal(sub('a', 10, 59.6), 3, 3, NOW)!, /at most 3\)$/, 'as the list shows it: 60%');
  assert.match(refusal(sub('a', 10, 10), 0, 12, NOW)!, /12 workers are running in all/);
  assert.equal(refusal(sub('a', 10, 10), 0, 11, NOW), null);
  assert.equal(refusal(sub('a', 10, 10, { windows: [win('five_hour', 10), win('seven_day', 10)] }), 3, 3, NOW), null, 'the older reading names the week seven_day');
  assert.equal(refusal(sub('a', 10, 70, { windows: [win('session', 10), win('weekly_all', 70, NOW - 1)] }), 3, 3, NOW), null, 'a week that has reset: a fourth');
  assert.equal(refusal(sub('a', 10, 10), 0, null, NOW), null, 'a move adds none, so the total is not checked');
  assert.equal(refusal(sub('a', 89, 89), 2, 9, NOW), null);
});

test('target: past the rails, never the one it comes from, most weekly room less two points a worker', () => {
  const subs = [sub('busy', 10, 20), sub('quiet', 10, 30), sub('full', 95, 5), sub('mine', 0, 0, { reserved: true })];
  assert.equal(pickTarget(subs, new Map(), 0, null, NOW)!.name, 'busy');
  assert.equal(pickTarget(subs, new Map([['busyid', 4]]), 4, null, NOW)!.name, 'quiet', 'four there already');
  assert.equal(pickTarget(subs, new Map([['busyid', 6]]), 6, null, NOW)!.name, 'quiet', 'over its limit of workers');
  assert.equal(pickTarget([sub('busy', 10, 28), sub('quiet', 10, 30)], new Map([['busyid', 2]]), 2, null, NOW)!.name, 'quiet', '28% and two workers (32) loses to 30%');
  assert.equal(pickTarget([sub('busy', 10, 20), sub('quiet', 10, 30)], new Map([['busyid', 2]]), 2, null, NOW)!.name, 'busy', '20% and two workers (24) still beats 30%');
  assert.equal(pickTarget(subs, new Map(), null, 'busyid', NOW)!.name, 'quiet', 'never back where it was');
  assert.equal(pickTarget([sub('full', 95, 5), sub('mine', 0, 0, { reserved: true })], new Map(), 0, null, NOW), null);
});

test('subscriptions: each account on a profile folder before the default sign-in, named, reserved by name, id or folder', () => {
  const acct: Record<string, string | null> = { '': 'aaa', '/p/home': 'aaa', '/p/work': 'bbb', '/p/empty': null };
  const read = [{ id: 'aaa', plan: 'max', windows: [win('session', 1)], at: NOW }, { id: 'bbb', plan: 'team', windows: [win('session', 2)], at: NOW }];
  const subs = subsOf(read, ['', '/p/home', '/p/work', '/p/empty'], (d) => acct[d], (id) => (id === 'bbb' ? 'Work' : null), ['home']);
  assert.deepEqual(subs.map((x) => [x.name, x.dir, x.reserved]), [['home', '/p/home', true], ['Work', '/p/work', false]]);
  assert.ok(matches(subs[1], 'work') && matches(subs[1], 'Work') && matches(subs[1], 'bbb') && !matches(subs[1], ''));
  assert.deepEqual(subsOf(read, ['', '/p/work'], (d) => acct[d], () => null, ['bbb']).map((x) => [x.name, x.reserved]), [['default', false], ['work', true]]);
  const json = limitsJson(read, [], {}, new Set(['aaa']));
  assert.deepEqual(json.accounts.map((a) => 'reserved' in a), [true, false], 'mc limits --json marks only the reserved one');
});

test('skip list, prompt and the new id', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mover-'));
  try {
    writeFileSync(join(dir, 'skip'), '# owned elsewhere\nagents-ux-*\nsolo\n');
    assert.ok(skipped('agents-ux-12', join(dir, 'skip')) && skipped('solo', join(dir, 'skip')));
    assert.ok(!skipped('solo-2', join(dir, 'skip')) && !skipped('x', join(dir, 'missing')));
    writeFileSync(join(dir, 'w-1.md'), 'Build the thing.');
    assert.equal(promptFor('w-1', join(dir, '{name}.md'), null, null), 'Build the thing.');
    assert.equal(promptFor('w-1', join(dir, '{name}.md'), null, 'Carry on.\n'), 'Carry on.\n\nBuild the thing.');
    assert.equal(promptFor('w-2', join(dir, '{name}.md'), null, 'Carry on.'), null, 'no brief: nothing to move with');
    assert.equal(promptFor('w-2', '', join(dir, 'w-1.md'), null), 'Build the thing.', 'a file given wins');
    writeFileSync(join(dir, 'w-3.md'), '  \n');
    assert.equal(promptFor('w-3', join(dir, '{name}.md'), null, 'Carry on.'), null, 'an empty brief is no brief');
    assert.equal(startedId('Started in the background.\n  claude attach 3f9a2c1e   claude stop 3f9a2c1e\n'), '3f9a2c1e');
    assert.equal(startedId('nothing'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('each worker keeps the folders whose listing names it, where it is stopped', () => {
  const lists: Record<string, any[]> = { '': [{ id: 'w1', name: 'w1', kind: 'background', sessionId: 's1' }], '/p/home': [], '/p/work': [{ id: 'w2', name: 'w2', kind: 'background', sessionId: 's2' }] };
  const r = allRunning(['', '/p/home', '/p/work'], (d) => lists[d], (d) => (d === '/p/work' ? 'bbb' : 'aaa'), new Map(), () => true, NOW)!;
  assert.deepEqual(r.running.map((a) => [a.name, a.dirs]), [['w1', ['']], ['w2', ['/p/work']]], 'the default sign-in lists w1, though /p/home has its account');
});

test('page moves: only a worker run here is taken; one a pass; busy waits; outcomes by exit; a bad ask is refused', async () => {
  const log: string[] = [];
  const deps = (runs: string[], took: boolean, code: number | null, out = 'moved w-1 from a to b') => ({
    runsHere: (n: string) => runs.includes(n),
    take: async (id: string) => { log.push('take ' + id); return took; },
    run: async (n: string, to: string) => { log.push(`run ${n} ${to}`); return { code, out, why: code === null ? 'timed out' : '' }; },
    report: async (o: any) => { log.push(`report ${o.id} ${o.state} ${o.message}`); },
  });
  const asks = [{ id: 'm1', name: 'elsewhere', to: 'abc' }, { id: 'm2', name: 'w-1', to: 'abc' }, { id: 'm3', name: 'w-2', to: 'abc' }];
  await pageMovePass(asks, deps(['w-1', 'w-2'], true, 0));
  assert.deepEqual(log.splice(0), ['take m2', 'run w-1 abc', 'report m2 done moved w-1 from a to b'], 'not another laptop\'s worker; one move a pass');
  await pageMovePass(asks, deps(['w-1'], false, 0));
  assert.deepEqual(log.splice(0), ['take m2'], 'taken by another laptop: left alone');
  await pageMovePass(asks, deps(['w-1'], true, WORKER_BUSY, 'busy: another worker start or move is running'));
  assert.deepEqual(log.splice(0), ['take m2', 'run w-1 abc'], 'busy: kept, not reported, tried again next pass');
  await pageMovePass(asks, deps(['w-1'], true, 2, 'refused: home already runs 3 workers (at most 3)'));
  assert.deepEqual(log.splice(0), ['take m2', 'run w-1 abc', 'report m2 refused refused: home already runs 3 workers (at most 3)']);
  await pageMovePass(asks, deps(['w-1'], true, null, ''));
  assert.deepEqual(log.splice(0), ['take m2', 'run w-1 abc', 'report m2 failed timed out']);
  await pageMovePass([{ id: 'm9', name: 'has space', to: 'abc' }, { id: 7, name: 'x', to: 'y' }], deps([], true, 0));
  assert.deepEqual(log.splice(0), ['take m9', 'report m9 refused not a worker name mc can move'], 'a bad ask is closed, not handed out every minute; a malformed one is skipped');
  await pageMovePass([{ id: 'r1', name: 'w-1', to: 'restart' }], deps(['w-1'], true, 0, 'nudged w-1'));
  assert.deepEqual(log.splice(0), ['take r1', 'run w-1 restart', 'report r1 done nudged w-1'], 'Restart: passed on as restart');
  await pageMovePass([{ id: 'r2', name: 'w-1', to: 'Restart!' }], deps(['w-1'], true, 0));
  assert.deepEqual(log.splice(0), ['take r2', 'report r2 refused not a subscription id'], 'only the exact word');
  const { pageRunArgv } = await import('../src/mover.ts');
  const { nudge } = await import('../src/drive.ts');
  assert.match(nudge('Sam', true), /^Mission Control: Sam pressed Restart on you from the page\. Check your plan/);
  assert.match(nudge('Sam'), /^Mission Control: you finished a turn and have been quiet a while\./);
  assert.deepEqual([pageRunArgv('w-1', 'restart'), pageRunArgv('w-1', 'abc')], [['worker', 'nudge', 'w-1', '--by', 'page'], ['worker', 'move', 'w-1', '--to', 'abc', '--by', 'page']]);
});

test('a brief the drive wrote is used for a move, never for a new start', async () => {
  const { promptFor } = await import('../src/mover.ts');
  const dir = mkdtempSync(join(tmpdir(), 'mc-home-'));
  const keep = process.env.MC_HOME;
  try {
    process.env.MC_HOME = dir;
    mkdirSync(join(dir, 'briefs'));
    writeFileSync(join(dir, 'briefs', 'foo.md'), 'last week\'s task');
    assert.equal(promptFor('foo', '', null, null), null, 'a start with no prompt file is refused');
    assert.equal(promptFor('foo', '', null, 'Carry on.', true), 'Carry on.\n\nlast week\'s task');
  } finally {
    if (keep === undefined) delete process.env.MC_HOME; else process.env.MC_HOME = keep;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('worker start: a job that ended before it began is no start; one that began is; one queued is watched', async () => {
  const { startCrash } = await import('../src/mover.ts');
  assert.deepEqual(startCrash(JSON.stringify({ state: 'failed', detail: "exit 1 before init: --agent 'ops-builder' not found" })), { crashed: "exit 1 before init: --agent 'ops-builder' not found", settled: true });
  assert.deepEqual(startCrash(JSON.stringify({ state: 'failed', detail: 'the provider refused the model' })), { crashed: 'the provider refused the model', settled: true }, 'any end before a transcript');
  assert.deepEqual(startCrash(JSON.stringify({ state: 'stopped' })), { crashed: 'stopped', settled: true });
  assert.deepEqual(startCrash(JSON.stringify({ state: 'done' })), { crashed: 'done', settled: true }, 'ended clean before a transcript: still no start');
  assert.deepEqual(startCrash(JSON.stringify({ state: 'failed', detail: 'tests failed', linkScanPath: '/x.jsonl' })), { crashed: null, settled: true }, 'a later failure is its own work');
  assert.deepEqual(startCrash(JSON.stringify({ state: 'working', linkScanPath: '/x.jsonl' })), { crashed: null, settled: true });
  assert.deepEqual(startCrash(JSON.stringify({ state: 'working' })), { crashed: null, settled: false }, 'no transcript yet: keep watching');
  assert.deepEqual(startCrash(null), { crashed: null, settled: false, unread: true });
  for (const bad of ['{"state": "wor', 'null', '5', '"stopped"']) assert.deepEqual(startCrash(bad), { crashed: null, settled: false, unread: true }, `${bad}: not a state, so no reading`);
  assert.deepEqual(startCrash(JSON.stringify({ state: 'failed', detail: { code: 1 } })), { crashed: '[object Object]', settled: true }, 'a detail that is not text still ends the watch');
  assert.deepEqual(startCrash(JSON.stringify({ state: 'working', tempo: 'blocked', detail: 'stuck on a startup dialog', needs: 'open this session to continue setup' })), { crashed: 'stuck on a startup dialog: open this session to continue setup', settled: false, held: true }, 'held for now: a slow start reads the same, so the watch goes on');
  assert.deepEqual(startCrash(JSON.stringify({ state: 'working', tempo: 'blocked', detail: 'stuck on a startup dialog', linkScanPath: '/x.jsonl' })), { crashed: null, settled: true }, 'begun: whatever holds it now is its own work');
  assert.deepEqual(startCrash(JSON.stringify({ state: 'working', tempo: 'active', detail: 'stuck on a startup dialog' })), { crashed: null, settled: false }, 'past the dialog, the words not yet cleared: keep watching');
});

test('worker start: a slow start that reads as held for a while is waited for; only one still held is stopped', async () => {
  const { watchStart, START_WATCH, HELD_WATCH } = await import('../src/mover.ts');
  const starting = JSON.stringify({ state: 'working', tempo: 'active', detail: 'starting' });
  const held = JSON.stringify({ state: 'working', tempo: 'blocked', detail: 'stuck on a startup dialog', needs: 'open this session to continue setup' });
  const clearing = JSON.stringify({ state: 'working', tempo: 'active', detail: 'stuck on a startup dialog' });
  const running = JSON.stringify({ state: 'working', tempo: 'active', linkScanPath: '/x.jsonl' });
  /** Watch a job whose state file reads as `at(second)` says. */
  const watch = (at: (s: number) => string | null) => { let s = 0; return { ...watchStart(() => at(s), () => { s++; }), seconds: s }; };

  // As measured: starting, held from 46 seconds, past it at 86, a transcript at 91.
  assert.deepEqual(watch((s) => s < 46 ? starting : s < 86 ? held : s < 91 ? clearing : running), { begun: true, crashed: null, held: false, seconds: 91 }, 'the label wore off: it began');
  assert.deepEqual(watch((s) => s < 46 ? starting : held), { begun: false, crashed: 'stuck on a startup dialog: open this session to continue setup', held: true, seconds: HELD_WATCH }, 'still held after the long watch: the caller stops it');
  assert.deepEqual(watch((s) => s < 3 ? null : running), { begun: true, crashed: null, held: false, seconds: 3 }, 'a quick start returns at once');
  assert.deepEqual(watch(() => starting), { begun: false, crashed: null, held: false, seconds: START_WATCH }, 'never held, not begun: a minute, and no verdict');
  assert.deepEqual(watch((s) => s < 5 ? starting : JSON.stringify({ state: 'failed', detail: 'exit 1 before init' })), { begun: false, crashed: 'exit 1 before init', held: false, seconds: 5 }, 'an end before it began');
  assert.deepEqual(watch((s) => s < 46 ? starting : s < 70 ? held : JSON.stringify({ state: 'stopped' })), { begun: false, crashed: 'stopped', held: false, seconds: 70 }, 'stopped by someone while held: an end, not a held job');
  assert.deepEqual(watch((s) => s < 46 ? starting : s < 86 ? held : clearing), { begun: false, crashed: null, held: false, seconds: HELD_WATCH }, 'past the dialog but no transcript by the end: not begun, and not stopped');
  assert.deepEqual(watch((s) => s < 46 ? starting : s < HELD_WATCH ? held : null), { begun: false, crashed: 'stuck on a startup dialog: open this session to continue setup', held: true, seconds: HELD_WATCH }, 'the last read failed: the last reading that could be read stands');
  assert.deepEqual(watch((s) => s < 46 ? starting : s % 2 ? '{"state": "wor' : held), { begun: false, crashed: 'stuck on a startup dialog: open this session to continue setup', held: true, seconds: HELD_WATCH }, 'half-written every other second: still held');
  assert.deepEqual(watch((s) => s < 46 ? starting : s < 70 ? held : null), { begun: false, crashed: 'its job was removed while it was held at a startup dialog', held: false, seconds: 80 }, 'its file gone for good after a held reading: removed, so an end and nothing to stop');
  assert.deepEqual(watch((s) => s < 46 ? starting : s < 70 ? held : s < 80 ? null : held), { begun: false, crashed: 'stuck on a startup dialog: open this session to continue setup', held: true, seconds: HELD_WATCH }, 'unreadable for ten seconds, then held again: still held');
  assert.deepEqual(watch((s) => s < 46 ? starting : s < 70 ? held : JSON.stringify({ state: 'failed', detail: 'stuck on a startup dialog' })), { begun: false, crashed: 'stuck on a startup dialog', held: false, seconds: 70 }, 'ended with the words still on it: an end, not held, so its sign-in is not left alone for a day');
});

test('rails: the owner may raise the total and give a subscription its own limit; the 90% ceiling still holds', async () => {
  const { railsOf } = await import('../src/mover.ts');
  const r = railsOf({ workerTotal: 14, accountWorkers: { workid: 6 } });
  assert.equal(refusal(sub('work', 10, 40), 5, 12, NOW, r), null, 'its own limit of 6, and 14 in all');
  assert.match(refusal(sub('work', 10, 40), 6, 12, NOW, r)!, /at most 6, its own limit \(mc config account-workers\)/);
  assert.match(refusal(sub('work', 10, 40), 2, 14, NOW, r)!, /14 workers are running in all \(at most 14\)/);
  assert.match(refusal(sub('work', 92, 40), 2, 12, NOW, r)!, /the rail is 90%/, 'the ceiling is not raised');
  assert.match(refusal(sub('other', 10, 40), 4, 12, NOW, r)!, /at most 4 while its week is under 60% used/, 'others keep the usual rails');
  assert.deepEqual(railsOf({}), { ...RAILS, accounts: {} });
  assert.match(refusal(sub('constructor', 10, 70), 3, 3, NOW, railsOf({ accountWorkers: {} }))!, /at most 3\)/, 'no inherited property is a limit');
});

test('rails: in the last day of its week with room left, a subscription may run 6 and takes new workers first', async () => {
  const { bursting, railsOf } = await import('../src/mover.ts');
  const last = (name: string, weekly: number) => sub(name, 20, weekly, { windows: [win('session', 20), win('weekly_all', weekly, NOW + 6 * 3600)] });
  const at = (weekly: number, hours: number, extra: LimitWindow[] = []) => sub('a', 20, weekly, { windows: [win('session', 20), win('weekly_all', weekly, NOW + hours * 3600), ...extra] });
  assert.equal(bursting(at(79, 23), NOW), false, '79% with 23 hours left would run out before the reset');
  assert.equal(bursting(at(40, 23), NOW), true, '40% with 23 hours left: room for it');
  assert.equal(bursting(at(79.6, 2), NOW), false, 'shown as 80%: no burst');
  assert.equal(bursting(at(40, 6, [win('weekly_scoped', 89, NOW + 6 * 3600)]), NOW), false, 'a model\'s own week nearly used');
  assert.equal(bursting(last('a', 50), NOW), true);
  assert.equal(bursting(last('a', 92), NOW), false, 'at the ceiling: nothing to use');
  assert.equal(bursting(sub('a', 20, 50), NOW), false, 'five days to go');
  assert.equal(refusal(last('a', 70), 5, 5, NOW), null, 'a sixth worker');
  assert.match(refusal(last('a', 70), 6, 6, NOW)!, /at most 6 in the last 24 hours of its week/);
  assert.match(refusal(last('a', 70), 3, 12, NOW)!, /12 workers are running in all/, 'the total still holds');
  assert.equal(refusal(last('a', 70), 6, 6, NOW, railsOf({ accountWorkers: { aid: 8 } })), null, 'an own limit above it stays');
  assert.match(refusal(last('a', 70), 2, 2, NOW, railsOf({ accountWorkers: { aid: 2 } }))!, /at most 2, its own limit/, 'an own limit below it stays too: the owner decides');
  assert.match(refusal(last('a', 70), 6, 6, NOW, railsOf({ accountWorkers: { aid: 6 } }))!, /its own limit/, 'the reason given is the own limit');
  assert.equal(bursting(last('a', 85), NOW), false, 'under 90% but little room: no burst');
  assert.equal(bursting(sub('a', 75, 50, { windows: [win('session', 75), win('weekly_all', 50, NOW + 6 * 3600)] }), NOW), false, 'its session window nearly full: no burst');
  const counts = new Map([['busyid', 0], ['endid', 4]]);
  assert.equal(pickTarget([sub('busy', 10, 10), last('end', 75)], counts, 4, null, NOW)?.name, 'end', 'its room is lost at the reset, so it goes first');
});

test('a sign-in that cannot start a worker in a folder is left alone there for a day', async () => {
  const { blockedStart, blockKey, BLOCKS_FILE, BLOCKED_FOR, startBlocks } = await import('../src/mover.ts');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  assert.ok(blockedStart('Workspace not trusted. Run `claude` in /p/app once and accept the trust prompt, then retry.'));
  assert.ok(!blockedStart('it stopped before it began: stuck on a startup dialog'), 'a job that ended with those words on it: the start itself says when one was held');
  assert.ok(!blockedStart("it stopped before it began: exit 1 before init: --agent 'ops-builder' not found") && !blockedStart('no key: GW_KEY is not set'), 'the worker\'s own trouble, or the gateway\'s everywhere: another sign-in is not tried for it');
  const was = process.env.MC_HOME;
  process.env.MC_HOME = mkdtempSync(join(tmpdir(), 'mc-blocks-'));
  try {
    assert.deepEqual(startBlocks(1000), {}, 'no file yet');
    const a = blockKey({ id: 'acct-a' }, '/p/app'), b = blockKey({ id: 'acct-b' }, '/p/app');
    writeFileSync(BLOCKS_FILE(), JSON.stringify({ [a]: 1000, [b]: 1000 - BLOCKED_FOR, junk: 'x' }));
    assert.deepEqual(startBlocks(1000 + BLOCKED_FOR - 1), { [a]: 1000 }, 'a day at most; anything that is no time is dropped');
    assert.deepEqual(startBlocks(1000 + BLOCKED_FOR), {});
    assert.notEqual(a, blockKey({ id: 'acct-a' }, '/p/other'), 'by folder: the same sign-in still starts workers elsewhere');
    const { realpathSync } = await import('node:fs');
    assert.equal(blockKey({ id: 'acct-a' }, process.env.MC_HOME + '/.'), blockKey({ id: 'acct-a' }, realpathSync(process.env.MC_HOME)), 'the folder itself, however a start or a move spells it');
    // Passed over when a worker is placed: the next sign-in with room takes it.
    const { pickOpen } = await import('../src/mover.ts');
    const roomy = sub('roomy', 10, 10), next = sub('next', 10, 40), full = sub('full', 95, 95), none = new Map<string, number>();
    const shutIds = (...ids: string[]) => (x: Sub) => ids.includes(x.id);
    assert.deepEqual(pickOpen([roomy, next, full], shutIds(), none, 0, null, NOW), { to: roomy });
    assert.deepEqual(pickOpen([roomy, next, full], shutIds('roomyid'), none, 0, null, NOW), { to: next }, 'the roomiest cannot start there: the next one');
    assert.deepEqual(pickOpen([roomy, next, full], shutIds('roomyid', 'nextid', 'fullid'), none, 0, null, NOW), { lost: [roomy, next] }, 'none left: the ones that had room are named, not the full one');
    assert.deepEqual(pickOpen([roomy, full], shutIds('roomyid'), none, RAILS.total, null, NOW), { lost: [] }, 'at the total: plain no room, whatever is shut');
    assert.deepEqual(pickOpen([roomy, next], shutIds('roomyid', 'nextid'), none, 0, 'roomyid', NOW), { lost: [next] }, 'never the one a move comes from');
  } finally {
    if (was === undefined) delete process.env.MC_HOME; else process.env.MC_HOME = was;
  }
});
