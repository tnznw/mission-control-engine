import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountId } from '../src/account.ts';
import { jsonWait, limitDirs, limitsJson, parseUsage, readLimits } from '../src/limits.ts';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, rmSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const answer = {
  subscription_type: 'team',
  rate_limits: {
    five_hour: { utilization: 64, resets_at: '2026-11-24T14:10:00.08+00:00' },
    limits: [
      { kind: 'session', percent: 64, resets_at: '2026-11-24T14:10:00.5+00:00', scope: null, is_active: false },
      { kind: 'weekly_all', percent: 61, resets_at: '2026-11-24T12:00:00.5+00:00', scope: null, is_active: true },
      { kind: 'weekly_scoped', percent: 21, resets_at: null, scope: { model: { id: null, display_name: 'Fable' } }, is_active: false },
      { kind: 'session_scoped', percent: 3, resets_at: null, scope: { model: { id: null, display_name: 'Fable' } }, is_active: false },
      { kind: 'session', percent: 'n/a' },
      { kind: 'session', percent: NaN },
      { kind: ' ', percent: 5 },
    ],
  },
};

test('limits: the windows as the Claude panel lists them, with reset times in epoch seconds', () => {
  assert.deepEqual(parseUsage(answer), {
    plan: 'team',
    windows: [
      { kind: 'session', label: 'Session', percent: 64, resetsAt: Date.parse('2026-11-24T14:10:00Z') / 1000, active: false },
      { kind: 'weekly_all', label: 'Weekly', percent: 61, resetsAt: Date.parse('2026-11-24T12:00:00Z') / 1000, active: true },
      { kind: 'weekly_scoped', label: 'Fable weekly', percent: 21, resetsAt: null, active: false },
      { kind: 'session_scoped', label: 'Fable session', percent: 3, resetsAt: null, active: false },
    ],
  });
  // An older Claude Code without the list: the two windows it has.
  assert.deepEqual(parseUsage({ rate_limits: { five_hour: { utilization: 120, resets_at: 'x' }, seven_day: { utilization: 5 } } })!.windows.map((w) => [w.label, w.percent, w.resetsAt]), [['Session', 100, null], ['Weekly', 5, null]]);
  assert.equal(parseUsage({ subscription_type: 'pro' }), null, 'no limits: an API key, or not signed in');
  assert.equal(parseUsage(null), null);
});

test('limits: sign-in folders, a folder of them, and each account read once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mc-limits-'));
  const signIn = (name: string, uuid: string) => {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: uuid } }));
  };
  signIn('b', 'u-1');
  signIn('a', 'u-2');
  signIn('c', 'u-1'); // the same account signed in twice
  mkdirSync(join(root, 'empty'));
  writeFileSync(join(root, 'file'), '');
  assert.deepEqual(limitDirs(['default', `${root}/*`, join(root, 'a')]), ['', join(root, 'a'), join(root, 'b'), join(root, 'c')]);
  assert.deepEqual(limitDirs([join(root, 'missing') + '/*']), []);
  assert.deepEqual(limitDirs(['rel/x']), [join(process.cwd(), 'rel/x')], 'a relative folder is made absolute once');

  const asked: string[] = [];
  const got = await readLimits([join(root, 'a'), join(root, 'b'), join(root, 'c'), join(root, 'empty')], async (d) => { asked.push(d); return d.endsWith('a') ? { usage: { rate_limits: {} } } : { usage: answer }; }, () => 7);
  assert.deepEqual(asked, [join(root, 'a'), join(root, 'b')], 'c is b\'s account; empty has no sign-in');
  assert.deepEqual(got.accounts.map((a) => [a.id, a.plan, a.windows.length, a.at]), [[accountId('u-1'), 'team', 4, 7]], 'a with no windows is left out');
  assert.deepEqual(got.missed.map((m) => [m.dir, m.why.split(' ')[0]]), [[join(root, 'a'), 'no'], [join(root, 'empty'), 'no']]);
  const failed = await readLimits([join(root, 'b')], async () => ({ error: 'could not start Claude Code (claude): spawn claude ENOENT' }));
  assert.deepEqual(failed, { accounts: [], missed: [{ dir: join(root, 'b'), why: 'could not start Claude Code (claude): spawn claude ENOENT' }] }, 'why it failed is kept');
});

/** A laptop in a temp folder: one signed-in folder, one with no sign-in (and `extra` more), and a
 *  stand-in for Claude Code that answers get_usage as the real one does. */
const made: string[] = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
function jsonLaptop(extra: string[] = [], cfg: object = {}) {
  const home = mkdtempSync(join(tmpdir(), 'mc-limits-json-'));
  made.push(home);
  const dir = join(home, 'profiles', 'work');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'u-work', emailAddress: 'sam@example.com', fullName: 'Sam Example' } }));
  const mcHome = join(home, '.mission-control');
  mkdirSync(mcHome);
  writeFileSync(join(mcHome, 'config.json'), JSON.stringify({ accountDirs: [join(home, 'profiles') + '/*', join(home, 'nobody'), ...extra], timezone: 'Australia/Sydney', ...cfg }));
  writeFileSync(join(mcHome, 'accounts.json'), JSON.stringify({ [accountId('u-work')]: { email: 'sam@example.com', name: 'Sam', org: '', first: 1, last: 1, label: 'work' } }));
  const fake = join(home, 'claude');
  writeFileSync(fake, `#!/usr/bin/env node
let buf = '';
process.stdin.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
  if (m.request.subtype === 'get_usage') { process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'usage', response: ${JSON.stringify(answer)} } }) + '\\n'); }
} });
`);
  chmodSync(fake, 0o755);
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, MC_HOME: mcHome, CLAUDE_CODE_EXECPATH: fake };
  return { home, mcHome, env, mc: join(import.meta.dirname, '..', 'bin', 'mc') };
}
/** Run mc without blocking this process (a test's own server must answer it). */
function run(mc: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const p = spawn(mc, args, { env });
    let stdout = '', stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('close', (status) => done({ status, stdout, stderr }));
  });
}

test('limits --json: the figures for a script, with the names given and nothing from the sign-in', () => {
  const { env, mc } = jsonLaptop();
  const r = spawnSync(mc, ['limits', '--json'], { env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(out), ['accounts', 'missed']);
  assert.equal(out.accounts.length, 1);
  const a = out.accounts[0];
  assert.deepEqual([a.id, a.label, a.plan], [accountId('u-work'), 'work', 'team']);
  assert.deepEqual(Object.keys(a).sort(), ['at', 'id', 'label', 'plan', 'windows']);
  assert.deepEqual(a.windows.map((w: any) => [w.label, w.percent, typeof w.resetsAt]), parseUsage(answer)!.windows.map((w) => [w.label, w.percent, typeof w.resetsAt]));
  assert.deepEqual(Object.keys(a.windows[0]).sort(), ['active', 'kind', 'label', 'percent', 'resetsAt']);
  assert.deepEqual(out.missed, [{ dir: '~/nobody', why: 'no signed-in account' }], 'a folder that gave none, with the home folder as ~');
  assert.ok(!/sam@example\.com|Sam Example|u-work/.test(r.stdout), 'no email, name or account uuid');
});

test('limits --json: waits for another reading to finish rather than fail', async () => {
  const { mcHome, env, mc } = jsonLaptop();
  const lock = join(mcHome, 'limits.lock');
  writeFileSync(lock, '');
  const freed = setTimeout(() => unlinkSync(lock), 2000);
  const r = await run(mc, ['limits', '--json'], env);
  clearTimeout(freed);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).accounts.length, 1);
});

test('limits --json: waits as long as another reading may take; still busy, exit 1 with the reason on stderr only', () => {
  assert.equal(jsonWait(1, undefined), 30_000);
  assert.equal(jsonWait(8, undefined), 170_000, '20 s a folder and a margin');
  assert.equal(jsonWait(8, '5'), 5_000, 'MC_LIMITS_WAIT, for a script that would rather retry sooner');
  assert.equal(jsonWait(1, ''), 30_000, 'set but empty: as if unset');
  assert.equal(jsonWait(1, ' '), 30_000);
  const { mcHome, env, mc } = jsonLaptop();
  writeFileSync(join(mcHome, 'limits.lock'), '');
  const r = spawnSync(mc, ['limits', '--json'], { env: { ...env, MC_LIMITS_WAIT: '1' }, encoding: 'utf8', timeout: 30_000 });
  assert.deepEqual([r.status, r.stdout], [1, ''], 'nothing on stdout a script could take for figures');
  assert.match(r.stderr, /try again/);
});

test('limits --answers (the page\'s Refresh) waits for another reading too, rather than lose the answer', async () => {
  const { mcHome, env, mc } = jsonLaptop();
  const lock = join(mcHome, 'limits.lock');
  writeFileSync(lock, '');
  const freed = setTimeout(() => unlinkSync(lock), 2000);
  const r = await run(mc, ['limits', '--answers', '3'], env);
  clearTimeout(freed);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!/Another mc limits/.test(r.stdout) && /work/.test(r.stdout), r.stdout);
});

test('limits --json --push: exit 1 when the hub does not take the reading, the figures still printed', async () => {
  const server = createServer((_q, res) => { res.statusCode = 500; res.end('{}'); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { env, mc } = jsonLaptop([], { hubUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/hub`, hubToken: 'mcl_test' });
  try {
    const r = await run(mc, ['limits', '--json', '--push'], env);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).accounts.length, 1);
    assert.match(r.stderr, /did not take/);
  } finally {
    server.close();
  }
});

test('limits --json --push: exit 1 when nothing was sent (no hub)', () => {
  const { env, mc } = jsonLaptop();
  const r = spawnSync(mc, ['limits', '--json', '--push'], { env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).accounts.length, 1, 'the figures still printed');
  assert.match(r.stderr, /nothing was sent/);
});

test('limits --json: a reader that goes away early ends it quietly', async () => {
  const many = Array.from({ length: 400 }, (_, i) => join(tmpdir(), 'mc-no-such-sign-in-' + 'x'.repeat(150) + i));
  const { env, mc } = jsonLaptop(many);
  const r = await new Promise<{ status: number | null; stderr: string }>((done) => {
    const p = spawn(mc, ['limits', '--json'], { env });
    let stderr = '';
    p.stderr.on('data', (d) => (stderr += d));
    p.stdout.once('data', () => p.stdout.destroy());
    p.on('close', (status) => done({ status, stderr }));
  });
  assert.equal(r.stderr, '', 'no stack trace');
  assert.equal(r.status, 0);
});

test('limits --json: a large answer reaches a pipe whole', () => {
  const many = Array.from({ length: 400 }, (_, i) => join(tmpdir(), 'mc-no-such-sign-in-' + 'x'.repeat(150) + i));
  const { env, mc } = jsonLaptop(many);
  const r = spawnSync(mc, ['limits', '--json'], { env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.length > 65536, `big enough to pass the pipe buffer (${r.stdout.length})`);
  assert.equal(JSON.parse(r.stdout).missed.length, 401);
});

test('limits --json: an account with no name given has label null', () => {
  const got = limitsJson([{ id: 'abc', plan: null, windows: [], at: 5 }], [{ dir: '', why: 'x' }], {});
  assert.deepEqual(got, { accounts: [{ id: 'abc', label: null, plan: null, at: 5, windows: [] }], missed: [{ dir: '~ (default sign-in)', why: 'x' }] });
  const w = { kind: 'monthly_spend', label: 'US$50.00 of US$200', percent: 25, resetsAt: 9, active: false };
  const gw = limitsJson([{ id: 'g', plan: 'gateway', windows: [{ ...w, usd: 50 }, w], at: 5 }], [], {}).accounts[0].windows;
  assert.deepEqual(gw, [{ ...w, usd: 50 }, w], 'a gateway\'s spend is there as a number; a window without one gains no field');
});
