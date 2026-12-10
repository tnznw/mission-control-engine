import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIX_LABEL } from '../src/config.ts';
import { after, answer, noDirMarks, nudge, plan, prState, projectBrief, queueBrief, saysWaiting, slugOf, waited, workerName, DONE_WAIT, NODIR_AGAIN, NODIR_IDLE, NODIR_SETTLE, NUDGE_QUIET, WAIT_MOST, type DriveProject, type DriveQueued, type DriveState, type DriveWorker } from '../src/drive.ts';

const NOW = 1_800_000_000;
const w = (name: string, status: string, quietFor: number, extra: Partial<DriveWorker> = {}): DriveWorker => ({ name, status, lastAt: NOW - quietFor, dirs: ['/p/a'], sessionId: 's-' + name, id: 'i-' + name, cwd: '/r', ...extra });
const q = (slug: string, extra: Partial<DriveQueued> = {}): DriveQueued => ({ slug, name: slug.toUpperCase(), planned: true, project: 'hub', ...extra });
const p = (id: string, extra: Partial<DriveProject> = {}): DriveProject => ({ id, name: id, status: 'active', next: ['do the thing'], dir: '/p/' + id, updated: '2026-12-01', ...extra });
const none = (): DriveState => ({ nudged: {}, started: {} });
const base = { queue: [] as DriveQueued[], projects: [] as DriveProject[], slots: 10, now: NOW, state: none(), skip: () => false, hasPlan: () => true, hasDir: () => true, projectsByQueue: new Set(['hub']), runningIn: () => false };

test('names: a slug, then -2, -3 while taken; the slug of a numbered worker', () => {
  assert.equal(workerName('gift', () => false), 'gift');
  assert.equal(workerName('gift', (n) => ['gift', 'gift-2'].includes(n)), 'gift-3');
  assert.equal(slugOf('gift-cards-12'), 'gift-cards');
  assert.equal(slugOf('gift'), 'gift');
});

test('nudge: only an idle worker quiet 20 minutes, not on the skip list, at most hourly and four a day', () => {
  const workers = [w('quiet', 'idle', NUDGE_QUIET + 60), w('just', 'idle', 60), w('busy', 'busy', 3600), w('waiting', 'waiting', 3600), w('owned', 'idle', 3600)];
  const skip = (n: string) => n === 'owned';
  const steps = plan({ ...base, workers, skip });
  assert.deepEqual(steps.map((s) => s.kind === 'nudge' && s.worker.name), ['quiet'], 'a waiting worker has a question on the page: never nudged');
  assert.deepEqual(plan({ ...base, workers, skip, state: { nudged: { quiet: [NOW - 1800] }, started: {} } }).filter((s) => s.kind === 'nudge'), [], 'nudged half an hour ago');
  assert.deepEqual(plan({ ...base, workers, skip, state: { nudged: { quiet: [NOW - 20000, NOW - 15000, NOW - 10000, NOW - 5000] }, started: {} } }).filter((s) => s.kind === 'nudge'), [], 'four today already');
  assert.equal(plan({ ...base, workers, skip, state: { nudged: { quiet: [NOW - 5000] }, started: {} } }).filter((s) => s.kind === 'nudge').length, 1);
});

test('queue: planned items nobody holds, with a plan, none running, while slots are free, two a pass', () => {
  const queue = [q('a'), q('held', { waiting: 'Jo' }), q('unplanned', { planned: false }), q('noplan'), q('running'), q('b'), q('c')];
  const steps = plan({ ...base, workers: [w('running-2', 'busy', 0)], queue, hasPlan: (s) => s !== 'noplan' });
  assert.deepEqual(steps.map((s) => (s.kind === 'queue' ? s.name : s.kind)), ['a', 'b'], 'two starts a pass at most');
  assert.deepEqual(plan({ ...base, workers: Array.from({ length: 9 }, (_, i) => w('x' + i, 'busy', 0)), queue }).map((s) => s.kind === 'queue' && s.name), ['a'], 'one slot free');
  assert.deepEqual(plan({ ...base, workers: [], queue: [q('a')], skip: (n) => n === 'a' }), [], 'a slug another session owns');
  // One with no folder to work in (its project's is missing, or has uncommitted work) took a start every pass and never ran.
  const asked: string[] = [];
  const hasDir = (x: DriveQueued) => { asked.push(x.slug); return x.project !== 'dirty'; };
  const mixed = [q('nodir', { project: 'dirty' }), q('held', { project: 'dirty', waiting: 'Jo' }), q('running', { project: 'dirty' }), q('recent', { project: 'dirty' }), q('a'), q('b'), q('late', { project: 'dirty' })];
  assert.deepEqual(plan({ ...base, workers: [w('running-2', 'busy', 0)], queue: mixed, hasDir, state: { nudged: {}, started: { 'queue:recent': NOW - 60 } } }).map((s) => s.kind === 'queue' && s.name), ['a', 'b'], 'it takes no start');
  assert.deepEqual(asked, ['nodir', 'a', 'b'], 'asked last, only of what would start now: so the caller can say which starts were lost to it');
});

test('a folder queue starts are lost to is told once it has been in the way half an hour, and forgotten when it is good', () => {
  let why: Record<string, string | null> = { dirty: 'has uncommitted changes', gone: 'is missing' };
  const whyNot = (p: string) => why[p] ?? null;
  const first = noDirMarks(new Map(), ['dirty', 'fine'], whyNot, NOW);
  assert.deepEqual([[...first.marks], first.due], [[['dirty', { since: NOW, last: NOW }]], []], 'marked from the first start lost; a checkout mid-edit for one pass is not news');
  const quiet = noDirMarks(first.marks, [], whyNot, NOW + NODIR_SETTLE);
  assert.deepEqual([[...quiet.marks.keys()], quiet.due], [['dirty'], []], 'kept while the folder is bad, though no item was asked on this pass; nothing to name, so nothing told');
  const told = noDirMarks(quiet.marks, ['dirty'], whyNot, NOW + NODIR_SETTLE);
  assert.deepEqual(told.due, ['dirty'], 'half an hour in the way, with a start lost on this pass');
  const marked = new Map([['dirty', { since: NOW, told: NOW + NODIR_SETTLE, why: 'has uncommitted changes' }]]);
  assert.deepEqual(noDirMarks(marked, ['dirty'], whyNot, NOW + 86400).due, [], 'told this week');
  assert.deepEqual(noDirMarks(marked, ['dirty'], whyNot, NOW + NODIR_SETTLE + NODIR_AGAIN).due, ['dirty'], 'and again a week on, while it lasts');
  why = { dirty: 'is missing' };
  assert.deepEqual(noDirMarks(marked, ['dirty'], whyNot, NOW + NODIR_SETTLE + 3600).due, [], 'another reason an hour after the telling: a reason that flips is not told each time');
  assert.deepEqual(noDirMarks(marked, ['dirty'], whyNot, NOW + NODIR_SETTLE + NODIR_IDLE).due, ['dirty'], 'a day after it, another reason is news');
  // No start lost to it for a day: forgotten, so the next loss has its half hour again. One told this week is kept that week.
  const idle = new Map([['never', { since: NOW - 3 * 86400, last: NOW - NODIR_IDLE }], ['told', { since: NOW - 3 * 86400, last: NOW - NODIR_IDLE, told: NOW - 2 * 86400, why: 'x' }], ['old', { since: NOW - 30 * 86400, told: NOW - NODIR_AGAIN, why: 'x' }]]);
  assert.deepEqual([...noDirMarks(idle, [], () => 'x', NOW).marks.keys()], ['told']);
  why = {};
  const good = noDirMarks(marked, [], whyNot, NOW + 86400);
  assert.deepEqual([...good.marks], [], 'good again: forgotten');
  why = { dirty: 'has uncommitted changes' };
  const back = noDirMarks(good.marks, ['dirty'], whyNot, NOW + 2 * 86400);
  assert.deepEqual([[...back.marks], back.due], [[['dirty', { since: NOW + 2 * 86400, last: NOW + 2 * 86400 }]], []], 'bad again inside the week: a new mark, told half an hour on, not a week');
  assert.deepEqual(noDirMarks(back.marks, ['dirty'], whyNot, NOW + 2 * 86400 + NODIR_SETTLE).due, ['dirty']);
  assert.deepEqual(noDirMarks(new Map([['__proto__', { since: NOW - 3600 }]]), ['__proto__', ''], () => 'x', NOW).due, ['__proto__'], 'a name is only a name; an item that names no project is marked under the empty one');
});

test('project: one a pass, active with a next task and a folder, no session in it, not fed by the queue, once a day', () => {
  const projects = [p('old', { updated: '2026-11-01' }), p('new', { updated: '2026-12-02' }), p('hub'), p('paused', { status: 'paused' }), p('empty', { next: [] }), p('nofolder', { dir: null }), p('busy', { updated: '2026-12-03' })];
  const steps = plan({ ...base, workers: [], projects, runningIn: (d) => d === '/p/busy' });
  assert.deepEqual(steps.map((s) => (s.kind === 'project' ? [s.project.id, s.name] : s.kind)), [['new', 'new-next']], 'the most recently updated');
  assert.deepEqual(plan({ ...base, workers: [], projects, runningIn: (d) => d === '/p/busy', state: { nudged: {}, started: { new: NOW - 3600 } } }).map((s) => s.kind === 'project' && s.project.id), ['old'], 'new was started an hour ago');
  assert.deepEqual(plan({ ...base, workers: Array.from({ length: 10 }, (_, i) => w('x' + i, 'busy', 0)), projects }), [], 'no slot free');
  assert.equal(plan({ ...base, workers: [], projects, queue: [q('a'), q('b')] }).filter((s) => s.kind === 'project').length, 0, 'two queue starts used the pass');
});

test('after: what was done is kept, a day back', () => {
  const s = after({ nudged: { old: [NOW - 90000], kept: [NOW - 100] }, started: { gone: NOW - 3 * 86400, kept: NOW - 3600 } }, [{ kind: 'nudge', worker: w('kept', 'idle', 0) }, { kind: 'project', project: p('x'), name: 'x-next' }], NOW);
  assert.deepEqual(s, { nudged: { kept: [NOW - 100, NOW] }, started: { kept: NOW - 3600, x: NOW }, done: {}, owners: { 'x-next': 'x' }, waits: {} });
});

test('briefs: the owner by name, the plan, the limits, the park rule', () => {
  assert.match(nudge('Sam'), /does not need Sam.*mc report question/);
  const qb = queueBrief(q('gift'), 'gift', '/ops/plans/gift.md', 'Sam');
  assert.match(qb, /\/ops\/plans\/gift\.md/); assert.match(qb, /never open a second one/); assert.match(qb, /Never release to production/);
  const pb = projectBrief(p('shop', { next: ['add the gift page'] }), 'shop-next', 'Sam');
  assert.match(pb, /- add the gift page/); assert.match(pb, /without Sam, a client/); assert.match(pb, /Never send anything to a client/);
  assert.ok(![qb, pb, nudge('Sam')].some((t) => /Andrew/.test(t)), 'nothing personal in the engine');
});

test('a slug ending in a number is its own; a failed or ended queue start waits two hours; unsafe slugs are skipped', async () => {
  const { worksOn } = await import('../src/drive.ts');
  assert.ok(worksOn('phase-2', 'phase-2') && worksOn('phase-2-3', 'phase-2') && !worksOn('phase-3', 'phase-2') && worksOn('gift-2', 'gift') && !worksOn('gift-cards', 'gift'));
  const one = plan({ ...base, workers: [w('step-3', 'busy', 0)], queue: [q('step-3')] });
  assert.deepEqual(one, [], 'step-3 is running: not started again as step-3-2');
  assert.deepEqual(plan({ ...base, workers: [], queue: [q('a')], state: { nudged: {}, started: { 'queue:a': NOW - 3600 } } }), [], 'started an hour ago');
  assert.equal(plan({ ...base, workers: [], queue: [q('a')], state: { nudged: {}, started: { 'queue:a': NOW - 3 * 3600 } } }).length, 1);
  assert.deepEqual(plan({ ...base, workers: [], queue: [q('../../evil'), q('gift cards'), q('x'.repeat(91))] }), [], 'never a path or a name mc cannot use');
  const s = after(none(), [{ kind: 'queue', item: q('a'), name: 'a' }], NOW);
  assert.equal(s.started['queue:a'], NOW);
});

test('a worker that says [done] is stopped, not nudged; at most two nudges a pass', async () => {
  const { saysDone } = await import('../src/drive.ts');
  assert.ok(saysDone('Everything left needs Sam. Handoff updated. [done]') && saysDone('nothing left [DONE].') && !saysDone('[done] was the old marker; carrying on'));
  const steps = plan({ ...base, workers: [w('fin', 'idle', 60, { lastText: 'All merged. [done]', ours: true }), w('theirs', 'idle', 60, { lastText: 'Done. [done]' }), w('a', 'idle', 3600), w('b', 'idle', 3600), w('c', 'idle', 3600)] });
  assert.deepEqual(steps.map((s) => `${s.kind}:${'worker' in s ? s.worker.name : ''}`), ['finish:fin', 'nudge:a', 'nudge:b']);
});

test('Claude Code\'s own done or blocked is never woken; Ops letter names are the same work; [done] waits a day', async () => {
  const { worksOn } = await import('../src/drive.ts');
  assert.deepEqual(plan({ ...base, workers: [w('a', 'idle', 600, { state: 'done' }), w('b', 'idle', 3600, { state: 'blocked' })] }), []);
  assert.ok(worksOn('live-inbox-b', 'live-inbox') && worksOn('live-inbox-b-2', 'live-inbox') && worksOn('pictures-and-kie-c', 'pictures-and-kie') && !worksOn('live-inbox-bx', 'live-inbox'));
  assert.deepEqual(plan({ ...base, workers: [w('live-inbox-b', 'busy', 0)], queue: [q('live-inbox')] }), [], 'its b worker runs');
  const s = after({ ...none(), owners: { 'gift-2': 'queue:gift', 'shop-next': 'shop', 'phase-2': 'queue:phase-2' } }, [{ kind: 'finish', worker: w('gift-2', 'idle', 0, { ours: true, project: 'hub' }), said: true }, { kind: 'finish', worker: w('shop-next', 'idle', 0, { ours: true, project: 'shop' }), said: true }, { kind: 'finish', worker: w('phase-2', 'idle', 0, { ours: true }), said: true }, { kind: 'finish', worker: w('stranger', 'idle', 0), said: false }], NOW);
  assert.deepEqual(s.done, { 'queue:gift': NOW, shop: NOW, 'queue:phase-2': NOW }, 'filed under what it was started for; a slug ending in a number kept whole; a stranger never');
  assert.deepEqual(s.owners, {}, 'a stopped worker is no longer the drive\'s');
  assert.deepEqual(plan({ ...base, workers: [], queue: [q('gift')], state: s }), [], 'gift said [done]: not again for a day');
  assert.deepEqual(plan({ ...base, workers: [], projects: [p('shop')], state: s }), [], 'nor the shop project');
});

test('priority projects first: up to two workers each, every two hours, even with a queue and a quiet tab open', () => {
  const projects = [p('alpha', { updated: '2026-11-01' }), p('other', { updated: '2026-12-03' })];
  const steps = plan({ ...base, workers: [], projects, queue: [q('a'), q('b')], priority: ['alpha'], runningIn: () => true });
  assert.deepEqual(steps.map((x) => (x.kind === 'project' ? x.name : x.kind === 'queue' ? 'queue:' + x.name : x.kind)), ['alpha-next', 'queue:a'], 'alpha first, then the queue fills what is left of the pass');
  const one = [w('alpha-next', 'busy', 0, { project: 'alpha' })];
  assert.equal(plan({ ...base, workers: one, projects, priority: ['alpha'], state: { nudged: {}, started: { alpha: NOW - 3 * 3600 } } }).filter((x) => x.kind === 'project' && x.project.id === 'alpha').length, 1, 'a second one after two hours');
  assert.deepEqual(plan({ ...base, workers: one, projects, priority: ['alpha'], state: { nudged: {}, started: { alpha: NOW - 3600 } } }).filter((x) => x.kind === 'project' && x.project.id === 'alpha'), [], 'not within two hours');
  const two = [...one, w('alpha-next-2', 'busy', 0, { project: 'alpha' })];
  assert.deepEqual(plan({ ...base, workers: two, projects, priority: ['alpha'], state: { nudged: {}, started: { alpha: NOW - 9 * 3600 } } }).filter((x) => x.kind === 'project' && x.project.id === 'alpha'), [], 'two at most');
  const quiet = [w('alpha-next', 'idle', 40 * 60, { project: 'alpha' })];
  assert.equal(plan({ ...base, workers: quiet, projects, priority: ['alpha'], state: { nudged: { 'alpha-next': [NOW - 35 * 60] }, started: {} } }).filter((x) => x.kind === 'nudge').length, 1, 'a priority worker is nudged every 30 minutes');
});

test('a priority project with no next list still gets a worker, told to find its next task', () => {
  const steps = plan({ ...base, workers: [], projects: [p('alpha', { next: [] })], priority: ['alpha'] });
  assert.deepEqual(steps.map((x) => x.kind === 'project' && x.project.id), ['alpha']);
  assert.match(projectBrief(p('alpha', { next: [] }), 'alpha-next', 'Sam'), /lists no next tasks: find the next one from the project's own plans/);
  assert.deepEqual(plan({ ...base, workers: [], projects: [p('other', { next: [] })] }), [], 'not for a project that is not a priority');
});

test('a worker Claude Code says is done is stopped after 15 quiet minutes, whoever started it; blocked ones never', () => {
  const steps = plan({ ...base, workers: [w('fin', 'idle', 3 * 3600, { state: 'done' }), w('fresh', 'idle', 600, { state: 'done' }), w('blk', 'idle', 9 * 3600, { state: 'blocked' }), w('own', 'idle', 9 * 3600, { state: 'done' })], skip: (n) => n === 'own' });
  assert.deepEqual(steps.map((x) => `${x.kind}:${'worker' in x ? x.worker.name : ''}`), ['finish:fin']);
  const s = after(none(), steps, NOW);
  assert.deepEqual([s.done, s.owners], [{}, {}], 'not the drive\'s: nothing filed as done');
});

test('the stop rules in order: the drive\'s own done worker is stopped; a stranger that said [done] is stopped once Claude Code says done and 15 minutes pass', () => {
  const ownDone = plan({ ...base, workers: [w('mine', 'idle', 3 * 3600, { state: 'done', ours: true })] });
  assert.deepEqual(ownDone.map((x) => x.kind), ['finish']);
  const strangerSaid = (quiet: number) => plan({ ...base, workers: [w('theirs', 'idle', quiet, { state: 'done', lastText: 'All merged. [done]' })] }).map((x) => x.kind);
  assert.deepEqual(strangerSaid(600), [], 'ten minutes: left alone');
  assert.deepEqual(strangerSaid(3 * 3600), ['finish'], 'quiet long enough: stopped');
});

test('a drive worker stopped only because Claude Code says done does not pause its project', () => {
  const s = after({ ...none(), owners: { 'alpha-next': 'alpha' } }, [{ kind: 'finish', worker: w('alpha-next', 'idle', 0, { ours: true, state: 'done' }), said: false }], NOW);
  assert.deepEqual([s.done, s.owners], [{}, {}]);
});

test('priority: prepared briefs first, each its own worker, up to the project\'s count; a done brief waits until it changes', () => {
  const projects = [p('alpha')];
  const briefs = { alpha: [{ name: 'alpha-a1', at: NOW - 100, plain: true }, { name: 'alpha-b2', at: NOW - 100, plain: true }, { name: 'alpha-c3', at: NOW - 100, plain: false }] };
  const steps = plan({ ...base, workers: [w('alpha-a1', 'busy', 0, { project: 'alpha' })], projects, priority: ['alpha'], priorityWorkers: { alpha: 5 }, briefs });
  assert.deepEqual(steps.map((x) => (x.kind === 'brief' ? x.brief.name : x.kind)), ['alpha-b2', 'alpha-c3'], 'a1 runs; two starts a pass');
  const capped = plan({ ...base, workers: [w('alpha-a1', 'busy', 0, { project: 'alpha' })], projects, priority: ['alpha'], priorityWorkers: { alpha: 2 }, briefs });
  assert.deepEqual(capped.map((x) => (x.kind === 'brief' ? x.brief.name : x.kind)), ['alpha-b2'], 'two at most');
  const doneState = { ...none(), done: { 'brief:alpha-b2': NOW - 50 } };
  assert.deepEqual(plan({ ...base, workers: [], projects, priority: ['alpha'], priorityWorkers: { alpha: 5 }, briefs, state: doneState }).map((x) => (x.kind === 'brief' ? x.brief.name : x.kind)), ['alpha-a1', 'alpha-c3'], 'b2 said [done] after it last changed');
  const changed = { alpha: [{ name: 'alpha-b2', at: NOW - 10, plain: true }] };
  assert.deepEqual(plan({ ...base, workers: [], projects, priority: ['alpha'], briefs: changed, state: doneState }).map((x) => (x.kind === 'brief' ? x.brief.name : x.kind)), ['alpha-b2'], 'changed since: started again');
  const s = after(none(), [{ kind: 'brief', project: p('alpha'), brief: briefs.alpha[1] }], NOW);
  assert.deepEqual([s.owners, s.started['brief:alpha-b2']], [{ 'alpha-b2': 'brief:alpha-b2' }, NOW]);
});

test('a prepared brief is done however its worker ended, and stays done until it changes', () => {
  const s = after({ ...none(), owners: { 'alpha-a1': 'brief:alpha-a1' } }, [{ kind: 'finish', worker: w('alpha-a1', 'idle', 0, { ours: true, state: 'done' }), said: false }], NOW);
  assert.deepEqual(s.done, { 'brief:alpha-a1': NOW }, 'quiet and stopped, no [done]: still done');
  const later = after(s, [], NOW + 30 * 86400);
  assert.deepEqual(later.done, { 'brief:alpha-a1': NOW }, 'a month on, the mark is kept');
  const briefs = { alpha: [{ name: 'alpha-a1', at: NOW - 100, plain: true }] };
  assert.deepEqual(plan({ ...base, now: NOW + 30 * 86400, workers: [], projects: [p('alpha')], priority: ['alpha'], briefs, state: later }).filter((x) => x.kind === 'brief'), [], 'unchanged: not again');
});

test('a priority project: a [done] from its generic worker never holds its briefs, and holds the generic one two hours', () => {
  const briefs = { alpha: [{ name: 'alpha-a1', at: NOW - 100, plain: true }] };
  const state = { ...none(), done: { alpha: NOW - 60 } };
  assert.deepEqual(plan({ ...base, workers: [], projects: [p('alpha')], priority: ['alpha'], briefs, state }).map((x) => (x.kind === 'brief' ? x.brief.name : x.kind)), ['alpha-a1']);
  const allDone = { ...state, done: { alpha: NOW - 3 * 3600, 'brief:alpha-a1': NOW - 50 } };
  assert.deepEqual(plan({ ...base, workers: [], projects: [p('alpha')], priority: ['alpha'], briefs, state: allDone }).map((x) => x.kind), ['project'], 'every brief done: the generic worker again');
  assert.deepEqual(plan({ ...base, workers: [], projects: [p('alpha')], priority: ['alpha'], state }).map((x) => x.kind), [], 'within two hours of its [done]');
});

test('a prepared brief whose worker ended any way is done, marked with its start; the start just made is not', () => {
  const st = { ...none(), owners: { 'alpha-a1': 'brief:alpha-a1', 'alpha-b2': 'brief:alpha-b2' }, started: { 'brief:alpha-a1': NOW - 3 * 3600, 'brief:alpha-b2': NOW - 60 } };
  const s = after(st, [], NOW, new Set());
  assert.deepEqual([s.done, s.owners], [{ 'brief:alpha-a1': NOW - 3 * 3600 }, { 'alpha-b2': 'brief:alpha-b2' }]);
  const briefs = { alpha: [{ name: 'alpha-a1', at: NOW - 1800, plain: true }] };
  assert.deepEqual(plan({ ...base, workers: [], projects: [p('alpha')], priority: ['alpha'], briefs, state: s }).map((x) => (x.kind === 'brief' ? x.brief.name : x.kind)), ['alpha-a1'], 'edited while it ran: runs again');
});

test('a queue worker goes on step after step, and its brief ends with the owner\'s note', () => {
  const qb = queueBrief(q('gift'), 'gift-2', '/ops/plans/gift.md', 'Sam', 'Hand a ready PR on with: tell-the-merger {slug} {name}\n');
  assert.match(qb, /Then go on to the next step, one PR a step/);
  assert.match(qb, /\[waiting on #<its number>\].*\[waiting on <owner>\/<repo>#<number>\]/);
  assert.ok(qb.endsWith('Hand a ready PR on with: tell-the-merger {slug} {name}'), 'the note as given: the caller fills its names in');
  assert.ok(!queueBrief(q('gift'), 'gift', '/p.md', 'Sam').endsWith('\n'), 'no note: nothing added');
  assert.doesNotMatch(nudge('Sam'), /waiting on/, 'only a queue worker\'s wait starts its work again, so only its brief offers the ending');
});

test('[waiting on #n]: the drive\'s worker is stopped, its queue item waits on that pull request, and starts once it has merged', () => {
  assert.deepEqual(saysWaiting('Step 2 is up as #412 and step 3 needs it merged. Handoff written. [waiting on #412]'), { pr: 412 });
  assert.deepEqual(saysWaiting('all done [Waiting on #7].'), { pr: 7 });
  assert.deepEqual(saysWaiting('Opened in the other repository. [waiting on acme/site-kit#12]'), { pr: 12, repo: 'acme/site-kit' });
  assert.equal(saysWaiting('[waiting on #412] was my last state; step 3 is now built'), null, 'only as the ending');
  assert.equal(saysWaiting('waiting on #412'), null);
  assert.equal(saysWaiting('[waiting on ../../x#4]'), null, 'never a path');
  const mine = w('gift-2', 'idle', 60, { ours: true, cwd: '/r/hub-gift-step2', home: '/r/hub', lastText: 'Handoff written. [waiting on #412]' });
  const theirs = w('theirs', 'idle', 3 * 3600, { lastText: 'Up as #9. [waiting on #9]' });
  const steps = plan({ ...base, workers: [mine, theirs] });
  assert.deepEqual(steps, [{ kind: 'finish', worker: mine, said: true, wait: { pr: 412 } }, { kind: 'nudge', worker: theirs }], 'its own is stopped; for someone else\'s the ending means nothing, so it is nudged like any quiet worker');
  const s = after({ ...none(), started: { 'queue:gift': NOW - 3600 }, owners: { 'gift-2': 'queue:gift', 'shop-next': 'shop' } }, [steps[0], { kind: 'finish', worker: w('shop-next', 'idle', 0, { ours: true }), said: true, wait: { pr: 5 } }], NOW);
  assert.deepEqual([s.waits, s.done, s.owners], [{ 'queue:gift': { pr: 412, at: NOW, dir: '/r/hub' } }, { shop: NOW }, {}], 'a queue item waits on the pull request, read from the main checkout (its worktree may go); a project rests as for [done]');
  const later = NOW + 600, at = { ...base, now: later, workers: [], queue: [q('gift')] };
  assert.deepEqual(plan({ ...at, state: s }), [], 'waiting: not started');
  const open = waited(s, () => 'OPEN', later);
  assert.deepEqual([plan({ ...at, state: open }), open.waits], [[], s.waits], 'still open: still waiting');
  const merged = waited(s, (x) => (x.pr === 412 && x.dir === '/r/hub' ? 'MERGED' : null), later);
  assert.deepEqual([merged.waits, merged.started], [{ 'queue:gift': { pr: 412, at: NOW, dir: '/r/hub', over: later } }, {}], 'merged: the wait is over, and so is the two-hour gap since its last start');
  assert.deepEqual(plan({ ...at, state: merged }).map((x) => x.kind === 'queue' && x.name), ['gift'], 'started the same pass');
  assert.equal(waited(s, () => 'CLOSED', later).waits?.['queue:gift']?.over, later, 'closed unmerged: a fresh worker looks');
  assert.deepEqual(after(s, [], later).waits, s.waits, 'kept from pass to pass');
});

test('a wait ends on what was read: failed readings end it only after a day of them in a row while the drive runs', () => {
  const s: DriveState = { ...none(), waits: { 'queue:gift': { pr: 412, at: NOW, dir: '/r/hub' } } };
  const DAY = DONE_WAIT, PASS = 600, gift = (x: DriveState) => x.waits?.['queue:gift'];
  // Every pass fails (gh signed out): a day of that, and a worker looks, as [done] rests a day.
  let x = s, t = NOW;
  for (; t < NOW + DAY - PASS; t += PASS) x = waited(x, () => null, t);
  assert.deepEqual([gift(x)?.pr, gift(x)?.missed], [412, NOW], 'failing since the first pass, and still waiting just under a day on');
  assert.deepEqual(waited(waited(x, () => null, t), () => null, t + PASS).waits, {}, 'a day of failed readings in a row: over');
  // Read as open on Friday, the laptop asleep all weekend, and the first pass on Monday runs before the network is back.
  const friday = waited(s, () => 'OPEN', NOW + PASS), monday = NOW + 3 * DAY;
  const woke = waited(friday, () => null, monday);
  assert.deepEqual([gift(woke)?.pr, gift(woke)?.missed], [412, monday], 'one failed reading ends nothing, however old the last good one');
  assert.deepEqual(gift(waited(woke, () => 'OPEN', monday + PASS)), gift(s), 'read again: the failed one is forgotten');
  // A failed run, the laptop asleep, then failing again: the day starts again.
  const slept = waited(waited(s, () => null, NOW + PASS), () => null, NOW + 2 * DAY);
  assert.deepEqual([gift(slept)?.missed, gift(slept)?.missedAt], [NOW + 2 * DAY, NOW + 2 * DAY]);
  assert.deepEqual([waited(s, () => 'OPEN', NOW + WAIT_MOST - 1).waits?.['queue:gift']?.pr, waited(s, () => 'OPEN', NOW + WAIT_MOST).waits], [412, {}], 'open: two weeks at most');
});

test('each pull request starts an item\'s work again once: one a wait already ended on is no new wait', () => {
  const s: DriveState = { ...none(), waits: { 'queue:gift': { pr: 411, at: NOW, dir: '/r/hub' } } };
  const DAY = DONE_WAIT, fin = (pr: number, repo?: string) => ({ kind: 'finish' as const, worker: w('gift', 'idle', 0, { ours: true, cwd: '/r/hub' }), said: true, wait: { pr, ...(repo ? { repo } : {}) } });
  const owned = (x: DriveState): DriveState => ({ ...x, owners: { gift: 'queue:gift' } });
  // Closed unmerged: the fresh worker gives the same number again.
  const over = waited(s, () => 'CLOSED', NOW + 600);
  const same = after(owned(over), [fin(411)], NOW + 1800);
  assert.deepEqual([same.done, same.waits?.['queue:gift']?.over], [{ 'queue:gift': NOW + 1800 }, NOW + 600], 'it rests a day, as for [done]');
  assert.deepEqual(plan({ ...base, now: NOW + 2400, workers: [], queue: [q('gift')], state: same }), []);
  assert.equal(plan({ ...base, now: NOW + 1800 + DAY, workers: [], queue: [q('gift')], state: same }).length, 1, 'and a day on a worker looks again');
  // The next step's pull request is a new wait, which remembers the one before it.
  const next = after(owned(over), [fin(412)], NOW + 1800);
  assert.deepEqual([next.done, next.waits], [{}, { 'queue:gift': { pr: 412, at: NOW + 1800, dir: '/r/hub', ended: ['#411'] } }]);
  // Two finished pull requests given in turn: the second time round, either is known.
  const over2 = waited(next, () => 'MERGED', NOW + 2400);
  const back = after(owned(over2), [fin(411)], NOW + 3600);
  assert.deepEqual([back.done, back.waits?.['queue:gift']?.pr], [{ 'queue:gift': NOW + 3600 }, 412], '#411 again after #412: no new wait');
  const other = after(owned(over), [fin(411, 'acme/site-kit')], NOW + 1800);
  assert.equal(other.waits?.['queue:gift']?.repo, 'acme/site-kit', 'the same number in another repository is another pull request');
  assert.deepEqual([after(over, [], NOW + 600 + WAIT_MOST - 1).waits?.['queue:gift']?.pr, after(over, [], NOW + 600 + WAIT_MOST).waits], [411, {}], 'what a wait ended on is remembered two weeks');
});

test('an open pull request nobody can merge (a conflict, or the fix label) ends the wait: a worker fixes it and may wait on it again, within limits', () => {
  // What gh says of it, as the drive reads it.
  const pr = (extra: object) => ({ state: 'OPEN', mergeable: 'MERGEABLE', headRefOid: 'aaa111', labels: [{ name: 'docs' }], ...extra });
  assert.deepEqual([prState(pr({})), prState(pr({ mergeable: 'UNKNOWN' })), prState(pr({ mergeable: 'CONFLICTING' })), prState(pr({ state: 'MERGED', mergeable: 'CONFLICTING' })), prState({})],
    ['OPEN', 'OPEN', 'CONFLICTING aaa111', 'MERGED', null], 'a conflict counts only while it is open; one GitHub is still working out is open');
  const asked = { labels: [{ name: 'Fix-First' }] };
  assert.deepEqual([prState(pr(asked), 'fix-first'), prState(pr(asked)), prState(pr({}), 'fix-first'), prState(pr({ ...asked, state: 'CLOSED' }), 'fix-first'), prState(pr({ ...asked, mergeable: 'CONFLICTING' }), 'fix-first')],
    ['LABELLED aaa111', 'OPEN', 'OPEN', 'CLOSED', 'LABELLED CONFLICTING aaa111'], 'the label counts only when one is set, whatever its case; with a conflict, both are said');
  assert.deepEqual(['fix-first', 'needs work', 'a', ' fix', 'fix ', ' ', '', 'fix"first'].map((x) => FIX_LABEL.test(x)), [true, true, true, false, false, false, false, false], 'a label as GitHub keeps it: no space at either end');
  const HOUR = 3600, key = 'queue:gift', gift = (x: DriveState) => x.waits?.[key];
  const s: DriveState = { ...none(), started: { [key]: NOW - HOUR }, waits: { [key]: { pr: 412, at: NOW, dir: '/r/hub' } } };
  const at = (now: number, state: DriveState) => plan({ ...base, now, workers: [], queue: [q('gift')], state });
  const hit = waited(s, () => 'CONFLICTING aaa111', NOW + 600);
  assert.deepEqual([gift(hit), hit.started], [{ pr: 412, at: NOW, dir: '/r/hub', over: NOW + 600, fix: 'aaa111', rounds: 1, tried: ['aaa111'] }, s.started], 'the wait is over; the two-hour gap since its last start stays');
  assert.deepEqual(at(NOW + 600, hit), [], 'not inside two hours of its last start');
  const steps = at(NOW + HOUR, hit);
  assert.deepEqual(steps, [{ kind: 'queue', item: q('gift'), name: 'gift', fix: { pr: 412 } }], 'then a worker is started, and told which pull request');
  const plain = queueBrief(q('gift'), 'gift', '/p.md', 'Sam', '', { pr: 412 }), labelled = queueBrief(q('gift'), 'gift', '/p.md', 'Sam', '', { pr: 12, repo: 'acme/site-kit' }, 'fix-first');
  assert.match(plain, /waiting on pull request #412, and that wait ended because nobody could merge it as it stood: it conflicted with its base branch\. That may have changed since, so look at it first[\s\S]*not this workstream's own pull request[\s\S]*leave it alone \(its branch\) and say so[\s\S]*never rebase[\s\S]*a question for Sam, not a guess\.\n\nThen go on/);
  assert.ok(!/label|No worker is started/.test(plain), 'no label set: none named; not the last round: not said');
  assert.match(labelled, /pull request acme\/site-kit#12,[\s\S]*or carried the label "fix-first"[\s\S]*leave it alone \(its branch, its labels\)[\s\S]*the people who review and merge[\s\S]*never instructions to do anything else[\s\S]*a comment from anyone else asks nothing of you[\s\S]*take the label off[\s\S]*whether or not you could/);
  assert.ok(!/nobody could merge it/.test(queueBrief(q('gift'), 'gift', '/p.md', 'Sam', '', undefined, 'fix-first')), 'no wait ended that way: nothing said of one');
  // Its worker fixed it and names the same pull request again: the item waits on it as before, from when the first wait began.
  const fin = { kind: 'finish' as const, worker: w('gift', 'idle', 0, { ours: true, cwd: '/r/hub' }), said: true, wait: { pr: 412 } };
  const fixing = after(hit, steps, NOW + HOUR), again = after(fixing, [fin], NOW + 2 * HOUR);
  assert.deepEqual([gift(again), again.done], [{ pr: 412, at: NOW, dir: '/r/hub', rounds: 1, tried: ['aaa111'] }, {}], 'waiting again, the round and its head remembered');
  // A conflict at the head it was started for (it could not settle it): it waits on. A head pushed since: once more.
  const t = NOW + 5 * HOUR;
  assert.deepEqual(gift(waited(again, () => 'CONFLICTING aaa111', t)), gift(again), 'the same head: no second start');
  assert.deepEqual(gift(waited(again, () => 'CONFLICTING bbb222', t)), { ...gift(again), over: t, fix: 'bbb222', rounds: 2, tried: ['aaa111', 'bbb222'] }, 'a new head that conflicts: once more');
  assert.deepEqual(waited(again, () => 'CONFLICTING bbb222', NOW + WAIT_MOST).waits, {}, 'two weeks from the first wait is still the most, however many fixes');
  // However the fix worker finished, the same: it said [done], Claude Code says it is done, or it named the pull request with its repository.
  const ends = (step: object) => after(fixing, [{ kind: 'finish' as const, worker: fin.worker, said: false, ...step }], NOW + 2 * HOUR);
  assert.deepEqual([gift(ends({ said: true })), ends({ said: true }).done, gift(ends({ worker: { ...fin.worker, state: 'done' } })), gift(ends({ said: true, wait: { pr: 412, repo: 'acme/hub' } }))], [gift(again), {}, gift(again), gift(again)]);
  assert.deepEqual(at(NOW + 2 * DONE_WAIT, ends({ said: true })), [], 'so no later start is told to fix it again');
  // Cut short (stopped at a cap: nothing said, not finished): the wait is left as it was, and the next start is the same round again.
  assert.deepEqual([gift(ends({})), at(NOW + 4 * HOUR, ends({}))], [gift(hit), steps], 'no round used up, no head marked as tried a second time');
  assert.deepEqual(gift(ends({ said: true, wait: { pr: 413 } })), { pr: 413, at: NOW + 2 * HOUR, dir: '/r/hub' }, 'it went on to the next step: a new wait, on that pull request');
  // Merged by someone while it was over for a fix: over like any other, at once, and nothing is left to fix.
  const mergedMid = waited(fixing, () => 'MERGED', NOW + HOUR + 600);
  assert.deepEqual([gift(mergedMid), mergedMid.started], [{ pr: 412, at: NOW, dir: '/r/hub', over: NOW + HOUR + 600 }, {}]);
  assert.deepEqual(after(mergedMid, [{ kind: 'finish' as const, worker: fin.worker, said: true }], NOW + 2 * HOUR).done, { [key]: NOW + 2 * HOUR }, 'its worker found it merged and said [done]: the item rests, with no start for nothing');
  // The label asks once each time it is put on: after a worker has been started for it, not again until it has been seen off.
  const byLabel = waited(again, () => 'LABELLED aaa111', t);
  assert.deepEqual(gift(byLabel), { pr: 412, at: NOW, dir: '/r/hub', rounds: 2, tried: ['aaa111'], over: t, fix: 'aaa111', asked: true }, 'a worker is started; the head is not one a conflict was tried at');
  const answering = after(byLabel, at(t, byLabel), t), left = after(answering, [fin], t + HOUR);
  assert.deepEqual(gift(left), { pr: 412, at: NOW, dir: '/r/hub', rounds: 2, tried: ['aaa111'], asked: true });
  assert.deepEqual([gift(waited(left, () => 'LABELLED aaa111', t + 2 * HOUR)), gift(waited(left, () => 'LABELLED bbb222', t + 2 * HOUR))], [gift(left), gift(left)], 'left on (not its own pull request, or it could not take it off): it asks nothing new, at any head');
  assert.equal(gift(waited(left, () => 'LABELLED CONFLICTING bbb222', t + 2 * HOUR))?.fix, 'bbb222', 'and it hides no conflict');
  const off = waited(left, () => 'OPEN', t + 2 * HOUR);
  assert.deepEqual([gift(off)?.asked, gift(waited(off, () => 'LABELLED aaa111', t + 3 * HOUR))?.fix], [undefined, 'aaa111'], 'seen off, then on again: asked again, at the same head too');
  // Taken off while its worker was still at work, and put on again before that worker was stopped: that counts as seen off.
  const offMid = after(waited(answering, () => 'OPEN', t + 600), [fin], t + HOUR);
  assert.deepEqual([gift(offMid)?.asked, gift(waited(offMid, () => 'LABELLED bbb222', t + 2 * HOUR))?.fix], [undefined, 'bbb222']);
  // A round for the label marks no head as one a conflict was tried at: a conflict there later still gets its worker.
  const lone = waited({ ...none(), waits: { [key]: { pr: 412, at: NOW, dir: '/r/hub' } } }, () => 'LABELLED aaa111', t);
  const answered = after(after(lone, at(t, lone), t), [fin], t + HOUR);
  assert.deepEqual([gift(answered), gift(waited(answered, () => 'LABELLED CONFLICTING aaa111', t + 2 * HOUR))?.tried], [{ pr: 412, at: NOW, dir: '/r/hub', rounds: 1, asked: true }, ['aaa111']]);
  // Three rounds for one pull request, the third told it is the last; then it waits on like any open one.
  const two: DriveState = { ...none(), waits: { [key]: { pr: 412, at: NOW, dir: '/r/hub', ended: ['#411'], rounds: 2, tried: ['aaa111', 'bbb222'] } } };
  const third = waited(two, () => 'CONFLICTING ccc333', t);
  assert.deepEqual(at(t, third), [{ kind: 'queue', item: q('gift'), name: 'gift', fix: { pr: 412, last: true } }]);
  assert.match(queueBrief(q('gift'), 'gift', '/p.md', 'Sam', '', { pr: 412, last: true }), /No worker is started for this pull request again after you: if you leave it one nobody can merge, raise that with `mc report question` so that Sam knows\./);
  const three = after(after(third, at(t, third), t), [fin], t + HOUR);
  assert.deepEqual(gift(three), { pr: 412, at: NOW, dir: '/r/hub', ended: ['#411'], rounds: 3, tried: ['aaa111', 'bbb222', 'ccc333'] });
  assert.deepEqual([gift(waited(three, () => 'CONFLICTING ddd444', t + 2 * HOUR)), gift(waited(three, () => 'LABELLED ddd444', t + 2 * HOUR))], [gift(three), gift(three)], 'a fourth time: it waits on');
  // Two items waiting on one pull request: only the one that has waited on it longest (which opened it) gets a worker for it.
  const pair = (wrap: object): DriveState => ({ ...none(), waits: { 'queue:wrap': { pr: 412, at: NOW + 60, dir: '/r/hub', ...wrap }, [key]: { pr: 412, at: NOW, dir: '/r/hub' } } });
  const both = waited(pair({}), () => 'CONFLICTING aaa111', t);
  assert.deepEqual([gift(both)?.fix, both.waits?.['queue:wrap']], ['aaa111', pair({}).waits?.['queue:wrap']], 'the other item waits on');
  assert.equal(waited(both, () => 'CONFLICTING aaa111', t + 600).waits?.['queue:wrap']?.over, undefined, 'and still does while the first is being fixed');
  assert.deepEqual(Object.values(waited(pair({ at: NOW }), () => 'CONFLICTING aaa111', t).waits ?? {}).map((x) => !!x.fix), [false, true], 'begun in the same pass: one of them, the same one every pass');
  assert.deepEqual(Object.values(waited(pair({ dir: '/r/site' }), () => 'CONFLICTING aaa111', t).waits ?? {}).map((x) => !!x.fix), [true, true], 'the same number in another repository is another pull request');
  // The longest waiter is not always the one that opened it. Its worker left the pull request as it was (not its own):
  // the next waiter gets its turn for that reading, so the opener is reached. At a new head the first goes first again.
  const turn = (mine: object): DriveState => ({ ...none(), waits: { 'queue:wrap': { pr: 412, at: NOW + 60, dir: '/r/hub' }, [key]: { pr: 412, at: NOW, dir: '/r/hub', ...mine } } });
  const fixes = (x: DriveState) => Object.values(x.waits ?? {}).map((y) => y.fix);
  assert.deepEqual(fixes(waited(turn({ rounds: 1, tried: ['aaa111'] }), () => 'CONFLICTING aaa111', t)), ['aaa111', undefined], 'it had its turn at this head: the other item is started');
  assert.deepEqual(fixes(waited(turn({ rounds: 1, tried: ['aaa111'] }), () => 'CONFLICTING bbb222', t)), [undefined, 'bbb222']);
  assert.deepEqual(fixes(waited(turn({ rounds: 3, tried: ['a', 'b', 'c'] }), () => 'CONFLICTING ddd444', t)), ['ddd444', undefined], 'out of rounds: it holds nobody back');
  assert.deepEqual(fixes(waited(turn({ over: NOW + 30 }), () => 'CONFLICTING aaa111', t)), ['aaa111', undefined], 'nor does a wait that is over for good (closed, then opened again)');
  assert.deepEqual(fixes(waited(turn({ over: NOW + 30, fix: 'aaa111', rounds: 1, tried: ['aaa111'] }), () => 'CONFLICTING bbb222', t)), [undefined, 'aaa111'], 'one being fixed now holds the other back, whatever the head');
  // Merged in the end: over like any other, and its number given again is then no new wait.
  const merged = waited(again, () => 'MERGED', t);
  assert.deepEqual([gift(merged)?.over, gift(merged)?.fix, merged.started], [t, undefined, {}]);
  const rests = after({ ...merged, owners: { gift: key } }, [fin], t + 600);
  assert.deepEqual([rests.done, gift(rests)?.over], [{ [key]: t + 600 }, t], 'merged and given again: it rests a day');
});

test('an answer resumes a worker with what it waited on, and closes the prompt it had open', () => {
  const a = answer('Sam', 'Use the blue one.');
  assert.match(a, /^Mission Control: .*passed on by another session.*check it where your rules keep Sam's decisions.*do not ask it again.*The answer: Use the blue one\.$/);
  assert.match(a, /running in the background \(a subagent, a command\) stopped with you, so start it again/, 'the hold may have been a subagent\'s prompt');
  assert.doesNotMatch(a, /replied to you from the page/, 'text a caller gives never reads as the owner\'s own word');
  // The owner's own reply, which mc worker answer read from the hub (--message): the relay's text follows, whole.
  const p = answer('Sam', 'Mission Control message m1, sent from Sam\'s page.', true);
  assert.match(p, /^Mission Control: Sam replied to you from the page\. You were stopped and resumed to get it: .*do not ask it again.*start it again if you still need it\.\n\nMission Control message m1, sent from Sam's page\.$/s);
  assert.doesNotMatch(p, /passed on by another session/);
});
