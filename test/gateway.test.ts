import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeEnv } from '../src/workers.ts';
import { gatewayEnv, gatewayId, gatewayReading, keyOf, spendOf, takesJob, validGateway, type Gateway } from '../src/gateway.ts';
import { limitOwner, pickOpen, pickTarget, railsOf, refusal, type Sub } from '../src/mover.ts';

const NOW = 1_800_000_000;
const G: Gateway = { name: 'glm', url: 'https://openrouter.ai/api', keyVar: 'TEST_OPENROUTER_KEY', model: 'z-ai/glm-5.3', cap: 200, jobs: ['docs-*', 'tests-*', 'tidy-readme'] };

test('gateway: valid settings, the jobs it takes, a stable id', () => {
  assert.ok(validGateway(G));
  assert.ok(!validGateway({ ...G, url: 'http://openrouter.ai/api' }), 'https only');
  assert.ok(!validGateway({ ...G, url: 'https://api.example.com/v1' }), 'OpenRouter only: its spend is what the cap reads');
  assert.ok(!validGateway({ ...G, cap: 0 }));
  assert.ok(!validGateway({ ...G, keyVar: 'sk-or-v1-abc' }), 'a variable name, never a key');
  assert.ok(!validGateway({ ...G, keyVar: 'PROXMOX_VE_API_TOKEN' }), 'only a variable that names OpenRouter, so a typo never sends another secret there');
  assert.ok(takesJob(G, 'docs-2') && takesJob(G, 'tidy-readme') && !takesJob(G, 'tidy-readme-2') && !takesJob(G, 'billing-1'));
  assert.ok(!takesJob({ ...G, jobs: [] }, 'docs-1'), 'no jobs listed: takes none');
  const small = { ...G, jobs: ['*docs*', '*test*', 'tidy-*', 'small-fixes*'] };
  assert.ok(takesJob(small, 'site-docs') && takesJob(small, 'staging-tests-3') && takesJob(small, 'tidy-readme') && takesJob(small, 'small-fixes-2'));
  assert.ok(!takesJob(small, 'checkout-rework') && !takesJob(small, 'hostname-cleanup'), 'feature work waits for a subscription');
  assert.ok(!takesJob({ ...G, jobs: ['a.b'] }, 'axb'), 'only * is special');
  assert.match(gatewayId('glm'), /^[0-9a-f]{12}$/);
  assert.equal(gatewayId('glm'), gatewayId('glm'));
});

test('gateway: the key by name from the environment or the key file, never another variable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-'));
  try {
    const file = join(dir, 'keys.env');
    writeFileSync(file, '# keys\nOTHER=nope\nexport TEST_OPENROUTER_KEY="k-123"  # pasted in chat, rotate\nPLAIN_KEY=k-456 # a note\nSINGLE_KEY=\'k-789\'\n');
    delete process.env.TEST_OPENROUTER_KEY;
    assert.equal(keyOf('TEST_OPENROUTER_KEY', file), 'k-123');
    assert.equal(keyOf('PLAIN_KEY', file), 'k-456', 'a comment after the value is not part of it');
    writeFileSync(join(dir, 'twice.env'), 'TWICE_KEY=old\nTWICE_KEY=new\n');
    assert.equal(keyOf('TWICE_KEY', join(dir, 'twice.env')), 'new', 'the last definition wins, as in a shell');
    assert.equal(keyOf('SINGLE_KEY', file), 'k-789');
    assert.equal(keyOf('MISSING_KEY', file), null);
    process.env.TEST_OPENROUTER_KEY = 'from-env';
    assert.equal(keyOf('TEST_OPENROUTER_KEY', file), 'from-env', 'the environment first');
    delete process.env.TEST_OPENROUTER_KEY;
    assert.equal(keyOf('TEST_OPENROUTER_KEY', join(dir, 'none.env')), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gateway: every model name goes to its model, the API key emptied', () => {
  const env = gatewayEnv(G, 'k');
  assert.deepEqual([env.ANTHROPIC_BASE_URL, env.ANTHROPIC_AUTH_TOKEN, env.ANTHROPIC_API_KEY], ['https://openrouter.ai/api', 'k', '']);
  assert.ok(['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL'].every((k) => env[k] === 'z-ai/glm-5.3'));
});

test('gateway: this month\'s spend from OpenRouter, the provider\'s limit, and failures said', async () => {
  const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  assert.deepEqual(await spendOf(G, 'k', answer(200, { data: { usage_monthly: 12.5, limit: 200 } })), { month: 12.5, limit: 200 });
  assert.deepEqual(await spendOf(G, 'k', answer(200, { data: { usage_monthly: 3, usage: 900, limit: null } })), { month: 3, limit: null });
  assert.deepEqual(await spendOf(G, 'k', answer(200, { data: { usage: 900 } })), { error: 'OpenRouter gave no spend for this month' }, 'all-time spend is not the month\'s');
  assert.deepEqual(await spendOf(G, 'k', answer(401, {})), { error: 'OpenRouter answered 401' });
  assert.match((await spendOf({ ...G, url: 'https://example.com/api' }, 'k', answer(200, {})) as { error: string }).error, /OpenRouter only/);
  const r = gatewayReading(G, 50, NOW, NOW + 86400);
  assert.deepEqual([r.id, r.plan, r.windows[0].kind, r.windows[0].label, r.windows[0].percent], [gatewayId('glm'), 'gateway', 'monthly_spend', 'US$50.00 of US$200', 25]);
  assert.equal(gatewayReading(G, 191.5849, NOW, NOW + 86400).windows[0].usd, 191.58, 'the month\'s spend as a number too, to the cent');
  const odd = gatewayReading(G, 1.115, NOW, NOW + 86400).windows[0];
  assert.equal(odd.label, `US$${odd.usd!.toFixed(2)} of US$200`, 'the words and the number are one rounding');
});

test('rails: a gateway at its cap or for a job it does not take is refused; picked only with --paid and no subscription room', () => {
  const sub = (name: string, session: number, extra: Partial<Sub> = {}): Sub => ({ dir: '/p/' + name, id: name + 'id', name, windows: [{ kind: 'session', label: 'Session', percent: session, resetsAt: NOW + 3600, active: false }, { kind: 'weekly_all', label: 'Weekly', percent: 10, resetsAt: NOW + 86400, active: false }], at: NOW - 60, reserved: false, ...extra });
  const gw = (name: string, spent: number, providerLimit: number | null = 200): Sub => ({ ...gatewayReading({ ...G, name }, spent, NOW - 60, NOW + 86400, providerLimit), dir: '/g/' + name, name, reserved: false, gateway: { ...G, name }, providerLimit });
  assert.match(refusal(gw('glm', 10, null), 0, 0, NOW, undefined, 'docs-1')!, /needs a hard limit of US\$200 or less set on its key at OpenRouter first, or keep the cap here \(mc config gateway-cap here, with mc drive on\)$/);
  assert.match(refusal(gw('glm', 10, 500), 0, 0, NOW, undefined, 'docs-1')!, /\(it is US\$500\), or keep the cap here \(mc config gateway-cap here, with mc drive on\)$/);
  assert.match(refusal(gw('glm', 200), 0, 0, NOW, undefined, 'docs-1')!, /spent its US\$200 for the month/);
  assert.match(refusal(gw('glm', 10), 0, 0, NOW, undefined, 'billing-1')!, /takes only docs-\*, tests-\*, tidy-readme, not billing-1/);
  assert.equal(refusal(gw('glm', 10), 0, 0, NOW, undefined, 'docs-1'), null);
  // A gateway has no week, so it runs the base number of workers, or its own limit (mc config account-workers <name>=<n>).
  assert.match(refusal(gw('glm', 10), 3, 3, NOW, undefined, 'docs-1')!, /already runs 3 workers \(at most 3\)/);
  const seven = railsOf({ accountWorkers: { [gatewayId('glm')]: 7 } });
  assert.equal(refusal(gw('glm', 10), 6, 6, NOW, seven, 'docs-1'), null, 'its own limit lifts the base');
  assert.match(refusal(gw('glm', 10), 7, 7, NOW, seven, 'docs-1')!, /already runs 7 workers \(at most 7, its own limit \(mc config account-workers\)\)/);
  assert.match(refusal(gw('glm', 200), 0, 0, NOW, seven, 'docs-1')!, /spent its US\$200 for the month/, 'and its cap still ends it');
  assert.match(refusal(gw('flash', 10), 3, 3, NOW, seven, 'docs-1')!, /at most 3\)/, 'another gateway keeps the base');
  // The name given to mc config account-workers: a subscription by label, folder or id, a gateway by name or id.
  const subsNamed = [{ id: 'acct-1', names: ['Work', 'work-dir'] }, { id: 'acct-2', names: ['default'] }], gws = [{ id: gatewayId('glm'), name: 'glm' }];
  assert.deepEqual(limitOwner('glm', subsNamed, gws), { id: gatewayId('glm') }, 'a gateway by its name');
  assert.deepEqual(limitOwner(gatewayId('glm'), subsNamed, gws), { id: gatewayId('glm') }, 'or by its id');
  assert.deepEqual([limitOwner('Work', subsNamed, gws), limitOwner('work-dir', subsNamed, gws), limitOwner('acct-2', subsNamed, gws)], [{ id: 'acct-1' }, { id: 'acct-1' }, { id: 'acct-2' }], 'a subscription as before');
  assert.equal(limitOwner('flash', subsNamed, gws), null, 'nobody: refused');
  assert.deepEqual(limitOwner('glm', [...subsNamed, { id: 'acct-3', names: ['glm'] }], gws), { clash: { subscription: 'acct-3', gateway: gatewayId('glm') } }, 'a subscription later named like a gateway: refused, never guessed, and both ids given');
  const both = [sub('home', 10), gw('glm', 10), gw('flash', 5)];
  assert.equal(pickTarget(both, new Map(), 0, null, NOW, undefined, 'docs-1', true)!.name, 'home', 'a subscription with room first, even with --paid');
  const full = [sub('home', 95), gw('glm', 10), gw('flash', 5)];
  assert.equal(pickTarget(full, new Map(), 0, null, NOW, undefined, 'docs-1', false), null, 'without --paid, never a gateway');
  assert.equal(pickTarget(full, new Map(), 0, null, NOW, undefined, 'docs-1', true)!.name, 'flash', 'with --paid, the least spent gateway that takes the job');
  assert.equal(pickTarget(full, new Map(), 0, null, NOW, undefined, 'billing-1', true), null, 'nor one that does not take the job');
  // A subscription with room that cannot start a worker in this folder is not "no room": nothing is paid for to get round it.
  const shut = (...names: string[]) => (x: Sub) => names.includes(x.name);
  assert.deepEqual(pickOpen(both, shut('home'), new Map(), 0, null, NOW, undefined, 'docs-1', true), { lost: [both[0]] }, 'home has room but is shut here: no gateway, and home is named');
  assert.deepEqual(pickOpen(full, shut('home'), new Map(), 0, null, NOW, undefined, 'docs-1', true), { to: full[2] }, 'home is full anyway: the gateway, as before');
  assert.deepEqual(pickOpen(full, shut('flash'), new Map(), 0, null, NOW, undefined, 'docs-1', true), { to: full[1] }, 'a gateway shut here: the next gateway');
  assert.deepEqual(pickOpen(full, shut('glm', 'flash'), new Map(), 0, null, NOW, undefined, 'docs-1', true), { lost: [full[1], full[2]] });
  assert.deepEqual(pickOpen(full, shut('glm', 'flash'), new Map(), 0, null, NOW, undefined, 'docs-1', false), { lost: [] }, 'without --paid a gateway was never where it would go');
});

test('a gateway worker\'s environment never reaches what mc starts under another sign-in', () => {
  const keep = { ...process.env };
  try {
    Object.assign(process.env, gatewayEnv(G, 'secret-token'), { ANTHROPIC_API_KEY: 'sk-ant-x', KEEP_ME: '1' });
    const env = claudeEnv('/p/home');
    assert.deepEqual(Object.keys(env).filter((k) => k.startsWith('ANTHROPIC_')), []);
    assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, undefined);
    assert.deepEqual([env.CLAUDE_CONFIG_DIR, env.KEEP_ME], ['/p/home', '1']);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k];
    Object.assign(process.env, keep);
  }
});

test('a session in a gateway\'s folder runs on the gateway\'s account', async () => {
  const { currentAccount } = await import('../src/account.ts');
  const keep = { MC_HOME: process.env.MC_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  try {
    process.env.MC_HOME = '/tmp/mc-home-test';
    process.env.CLAUDE_CONFIG_DIR = '/tmp/mc-home-test/gateways/glm';
    assert.equal(currentAccount(), gatewayId('glm'));
    process.env.CLAUDE_CONFIG_DIR = '/elsewhere/gateways/glm';
    assert.notEqual(currentAccount(), gatewayId('glm'), 'only under this Mission Control\'s own folder');
  } finally {
    for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('cap kept here: no provider limit needed, no new worker from 90%, none at the cap', () => {
  const at = (spent: number) => ({ ...gatewayReading(G, spent, NOW - 60, NOW + 86400, null), dir: '/g/glm', name: 'glm', reserved: false, gateway: G, providerLimit: null, capHere: true }) as Sub;
  assert.equal(refusal(at(20), 0, 0, NOW, undefined, 'docs-1'), null, 'no provider limit, fine when kept here');
  assert.match(refusal(at(180), 0, 0, NOW, undefined, 'docs-1')!, /at 90% of its US\$200 for the month \(no new worker from 90% while the cap is kept here\)/);
  assert.match(refusal(at(200), 0, 0, NOW, undefined, 'docs-1')!, /has spent its US\$200 for the month/);
  assert.match(refusal({ ...at(20), capHere: false }, 0, 0, NOW, undefined, 'docs-1')!, /needs a hard limit .* or keep the cap here \(mc config gateway-cap here/);
});

test('cap pass: on its own, from each gateway\'s own listing; at the cap or with no reading every worker stops; flags once', async () => {
  const { capPass } = await import('../src/gateway.ts');
  const H = { ...G, name: 'h' };
  const run = async (spent: (number | null)[], lists: any[], stops = true, flagged: Record<string, number> = {}, now = NOW) => {
    const log: string[] = [];
    const said = await capPass([G, H], now, {
      list: (g) => lists[g === G ? 0 : 1],
      spent: async (g) => spent[g === G ? 0 : 1],
      mine: (_g, session) => session !== 'theirs',
      stop: async (g, w) => { log.push(`stop ${g.name} ${w.id}`); return stops; },
      flag: async (k) => { log.push('flag ' + k); },
      flagged,
    });
    return { said, log };
  };
  const two = [{ id: 'a1', name: 'docs-1', kind: 'background', sessionId: 's1' }, { id: 'x', kind: 'interactive', sessionId: 's2' }, { id: 'o', kind: 'background', sessionId: 'theirs' }];
  assert.deepEqual((await run([50, 50], [two, []])).log, [], 'under the cap: nothing');
  assert.deepEqual((await run([100, 0], [two, []])).log, ['stop glm a1'], 'at the cap: its background workers stop');
  assert.deepEqual((await run([null, 0], [two, []])).log, ['stop glm a1'], 'no reading: counted as at the cap');
  assert.deepEqual((await run([null, null], [[], []])).log, [], 'no workers: the spend is not even read');
  const flagged: Record<string, number> = {};
  assert.deepEqual((await run([100, 0], [two, null], false, flagged)).log, ['stop glm a1', 'flag stop:a1', 'flag list:h']);
  assert.deepEqual((await run([100, 0], [two, null], false, flagged, NOW + 60)).log, ['stop glm a1'], 'flagged once, not every pass; a session the folder lists but does not hold is never stopped');
  assert.deepEqual(Object.keys(flagged).sort(), ['list:h', 'stop:a1']);
  await run([50, 50], [[], []], true, flagged, NOW + 7 * 3600);
  assert.deepEqual(flagged, {}, 'old flags are dropped');
});

test('keyOf from the key file only, as the launchd drive reads it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-keys-'));
  writeFileSync(join(dir, 'k.env'), 'export IN_FILE=abc\n');
  process.env.ONLY_SHELL = 'xyz';
  try {
    assert.equal(keyOf('ONLY_SHELL', join(dir, 'k.env')), 'xyz');
    assert.equal(keyOf('ONLY_SHELL', join(dir, 'k.env'), false), null, 'not in the file');
    assert.equal(keyOf('IN_FILE', join(dir, 'k.env'), false), 'abc');
  } finally { delete process.env.ONLY_SHELL; }
});

test('a gateway has no week: at most 3 workers, never the fourth a roomy subscription gets', () => {
  const r = gatewayReading(G, 10, NOW - 60, NOW + 86400, 200);
  const g = { ...r, windows: [...r.windows, { kind: 'weekly_all', label: 'Weekly', percent: 10, resetsAt: null, active: true }], dir: '/g/glm', name: 'glm', reserved: false, gateway: G, providerLimit: 200 } as Sub;
  assert.match(refusal(g, 3, 3, NOW, undefined, 'docs-1')!, /already runs 3 workers \(at most 3\)$/);
});
