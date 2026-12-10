// A session's own name (src/live.ts sessionTitle): read from Claude Code's title records at the end of
// its transcript, a /rename winning, and sent with every live update so the page can tell sessions in
// one project apart. Every test works in a fresh temp folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { sessionTitle, type LiveUpdate } from '../src/live.ts';

const home = () => realpathSync(mkdtempSync(join(tmpdir(), 'mc-title-')));
const ai = (t: string) => JSON.stringify({ type: 'ai-title', aiTitle: t, sessionId: 's1' }) + '\n';
const renamed = (t: string) => JSON.stringify({ type: 'custom-title', customTitle: t, sessionId: 's1' }) + '\n';
const turn = (n: number) => JSON.stringify({ type: 'user', message: { content: 'x'.repeat(n) } }) + '\n';

test('title: Claude Code\'s latest title for the session, and a /rename wins over it', () => {
  const dir = home(), t = join(dir, 's1.jsonl');
  assert.equal(sessionTitle(undefined), null);
  assert.equal(sessionTitle(join(dir, 'none.jsonl')), null, 'no transcript yet');
  writeFileSync(t, turn(100));
  assert.equal(sessionTitle(t), null, 'no title yet: the page shows the project');
  writeFileSync(t, ai('UI changes plan') + turn(100) + ai('Fix the flaky upload test') + turn(100));
  assert.equal(sessionTitle(t), 'Fix the flaky upload test');
  writeFileSync(t, renamed('Data science') + ai('Exploring the notebooks') + turn(100) + renamed('Data science') + ai('Exploring the notebooks'));
  assert.equal(sessionTitle(t), 'Data science', 'renamed: both are written, the rename is the name');
});

test('title: found further back when the end has none, up to 4 MB', () => {
  const dir = home(), t = join(dir, 's1.jsonl');
  writeFileSync(t, ai('Deep title') + turn(600_000) + turn(600_000));
  assert.equal(sessionTitle(t), 'Deep title', 'past the first 256 KB read');
  writeFileSync(t, ai('Too deep') + Array.from({ length: 9 }, () => turn(500_000)).join(''));
  assert.equal(sessionTitle(t), null, 'more than 4 MB back: not looked for');
});

test('title: one line, cut to 120 characters, secrets taken out', () => {
  const dir = home(), t = join(dir, 's1.jsonl');
  writeFileSync(t, ai('Fix the\nlogin\tpage   now'));
  assert.equal(sessionTitle(t), 'Fix the login page now');
  writeFileSync(t, ai('Tidy the session cards '.repeat(10)));
  assert.equal(sessionTitle(t)!.length, 120);
  assert.ok(sessionTitle(t)!.endsWith('…'));
  writeFileSync(t, ai('Rotate key sk-abcdefghijklmnopqrstuvwx for Xero'));
  assert.equal(sessionTitle(t), 'Rotate key [key] for Xero');
});

test('hook, end to end: each live update carries the session\'s title', async () => {
  const dir = home();
  process.env.MC_HOME = join(dir, '.mission-control');
  mkdirSync(process.env.MC_HOME, { recursive: true });
  writeFileSync(join(process.env.MC_HOME, 'config.json'), JSON.stringify({ live: true }));
  const transcript = join(dir, 's1.jsonl');
  writeFileSync(transcript, turn(50) + ai('Tidy the settings page') + turn(50));
  const got: LiveUpdate[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => { if (req.url === '/live') got.push(JSON.parse(body)); res.setHeader('Content-Type', 'application/json'); res.end('{"ok":true}'); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const env = { ...process.env, MC_HOME: process.env.MC_HOME, MC_HUB_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`, MC_HUB_TOKEN: 't' };
  const mc = fileURLToPath(new URL('../bin/mc', import.meta.url));
  const hook = (input: object) => new Promise<void>((resolve) => {
    const p = spawn('/bin/sh', [mc, 'hook'], { env });
    p.on('close', () => resolve());
    p.stdin.end(JSON.stringify(input));
  });
  try {
    await hook({ hook_event_name: 'Stop', session_id: 's1', cwd: dir, transcript_path: transcript, last_assistant_message: 'Done.' });
    for (let i = 0; i < 100 && !got.length; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(got.map((u) => [u.state, u.title]), [['waiting', 'Tidy the settings page']]);
    await hook({ hook_event_name: 'UserPromptSubmit', session_id: 's2', cwd: dir, prompt: 'hi' });
    for (let i = 0; i < 100 && got.length < 2; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(got[1]?.title, undefined, 'no transcript, no title: the hub keeps the last one it had');
  } finally {
    server.close();
  }
});
