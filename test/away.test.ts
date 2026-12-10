// Away mode (src/away.ts): the switch word, the rules a session is given, the Stop hook's hold, the
// laptop's copy, and the real hook and `mc away` end to end against a stand-in hub. Every test works
// in a fresh temp folder with its own MC_HOME.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { reloadConfig } from '../src/config.ts';
import { awayFile, awayRules, awayWord, backNote, endsWithQuestion, readAway, stopHold, told, writeAway } from '../src/away.ts';
import { sessionContext } from '../src/protocol.ts';

function world() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'mc-away-')));
  process.env.MC_HOME = join(home, '.mission-control');
  mkdirSync(process.env.MC_HOME, { recursive: true });
  reloadConfig();
  return home;
}

test('away: only a message that is just the word switches it', () => {
  for (const w of ['away', 'Away', ' AWAY ', 'away.', 'Away!', 'away\n']) assert.equal(awayWord(w), 'away', w);
  for (const w of ['back', 'Back.', 'BACK!']) assert.equal(awayWord(w), 'back', w);
  for (const w of ['go away', 'away for an hour', 'back up the database', 'awayy', '', undefined, 42]) assert.equal(awayWord(w), null, String(w));
});

test('away: a message ends on a question when its last paragraph asks one, outside code', () => {
  assert.equal(endsWithQuestion('Done the tests.\n\nShall I push to staging?'), true);
  assert.equal(endsWithQuestion('Which one?\n\nI went with the first. Tests pass.'), false, 'an earlier question was answered');
  assert.equal(endsWithQuestion('Pushed.\n\n```\nwhy?\n```'), false, 'a question mark in code');
  assert.equal(endsWithQuestion('Ran `ls -la foo?`'), false);
  assert.equal(endsWithQuestion('Want me to deploy it? It takes two minutes.  \n'), true);
  assert.equal(endsWithQuestion('Is this the one you meant ("staging")?'), true);
  assert.equal(endsWithQuestion('**Shall I push?**'), true);
  assert.equal(endsWithQuestion('The run is at https://ci.example/runs?id=42 and it passed.'), false, 'a question mark in a link');
  assert.equal(endsWithQuestion('The output so far:\n\n```\nok ? 1 : 0'), false, 'a code block left open');
  for (const q of ['You want me to delete the branch?!', 'Should I push now (or wait for CI?).', 'Which one do you want?:\n- the first\n- the second', 'Shall I merge [this PR?](https://x.y/pull/1)', '_Shall I push?_', 'Shall I push?<br>'])
    assert.equal(endsWithQuestion(q), true, q);
  assert.equal(endsWithQuestion('Wrap it in ``` fences.\n\n```\nnpm test\n```\n\nShall I push?'), true, 'three backticks named in a sentence open nothing');
  assert.equal(endsWithQuestion('````\n```\ninner\n```\n````\n\nShall I push?'), true, 'a longer fence holds a shorter one');
  assert.equal(endsWithQuestion('```npm test``` is the command.\n\nShall I push?'), true, 'three backticks around a few words on one line');
  assert.equal(endsWithQuestion('```npm test```\n\nShall I push?'), true);
  assert.equal(endsWithQuestion('```npm test```'), false);
  assert.equal(endsWithQuestion('Ran it:\n\n```sh\nnpm test -- --grep "what?"\n```'), false, 'a block that names its language');
  assert.equal(endsWithQuestion('Shall I run this?\n\n```\nnpm test\n```'), true, 'a question above the command it asks about');
  assert.equal(endsWithQuestion(''), false);
  assert.equal(endsWithQuestion(undefined), false);
});

test('away: the laptop copy is off until written, survives a bad file, and is read back whole', () => {
  world();
  assert.deepEqual(readAway(), { on: false, at: 0, sent: true });
  writeAway({ on: true, at: 1_800_000_000, sent: false });
  assert.deepEqual(readAway(), { on: true, at: 1_800_000_000, sent: false });
  writeFileSync(awayFile(), '{not json');
  assert.deepEqual(readAway(), { on: false, at: 0, sent: true });
});

test('away: a stop is held once to tell the session, then only when it ends on a question', () => {
  const dir = join(world(), 'told');
  const on = { on: true, at: 1_800_000_000, sent: true };
  const stop = (m: string, extra: object = {}) => stopHold({ session_id: 's1', last_assistant_message: m, ...extra }, on, 'Tenzin', dir);

  assert.equal(stopHold({ session_id: 's1', last_assistant_message: 'Shall I?' }, { ...on, on: false }, 'Tenzin', dir), null, 'off: never');
  const first = JSON.parse(stop('All done.')!);
  assert.equal(first.decision, 'block');
  assert.match(first.reason, /switched on away mode[\s\S]*AskUserQuestion[\s\S]*If not, end your turn/);
  assert.ok(told('s1', dir));

  assert.equal(stop('All done.'), null, 'told already, no question: the stop goes through');
  assert.match(JSON.parse(stop('Tests pass.\n\nShall I push?')!).reason, /cannot answer a question in your message/);
  assert.equal(stop('Shall I push?', { stop_hook_active: true }), null, 'a held stop is never held again');
  assert.equal(stopHold({ last_assistant_message: 'x?' }, on, 'Tenzin', dir), null, 'no session');

  // The hub keeping its own time for a switch made here tells nobody again.
  assert.equal(stopHold({ session_id: 's1', last_assistant_message: 'Done.' }, { ...on, at: on.at + 2 }, 'Tenzin', dir), null);

  // A background worker's ending is never held, told or not: the drive reads its last words, and
  // what Claude says after a hold would replace them.
  for (const end of ['Merged and deployed.\n\n[done]', 'Pull request 12 is open. Is it right? [waiting on #12]', 'All I have left waits.\n[waiting on acme/shop#7].']) {
    assert.equal(stopHold({ session_id: 'w1', last_assistant_message: end }, on, 'Tenzin', dir), null, end);
    assert.equal(stop(end), null, end);
  }
  assert.equal(told('w1', dir), false, 'it is told with its next prompt instead');

  // Away mode ended: a session that had the rules hears so once; one that never had them, nothing.
  const off = { ...on, on: false, at: on.at + 900 };
  assert.equal(backNote('s1', on, 'Tenzin', dir), null, 'still on');
  assert.match(backNote('s1', off, 'Tenzin', dir)!, /Away mode is off: Tenzin is back/);
  assert.equal(backNote('s1', off, 'Tenzin', dir), null, 'once');
  assert.equal(backNote('w1', off, 'Tenzin', dir), null);
  // Switched on again: a new away period, so the session is told again.
  assert.match(JSON.parse(stopHold({ session_id: 's1', last_assistant_message: 'Done.' }, { ...on, at: on.at + 1800 }, 'Tenzin', dir)!).reason, /switched on away mode/);
});

test('away: a session that starts while it is on gets the rules, wherever it starts', () => {
  const rules = /AWAY MODE is on: Tenzin is away[\s\S]*AskUserQuestion[\s\S]*outward-facing/;
  assert.match(sessionContext('p', [], { owner: 'Tenzin', away: true }), rules);
  assert.match(sessionContext(null, null, { root: true, owner: 'Tenzin', away: true }), rules);
  assert.match(sessionContext(null, null, { owner: 'Tenzin', away: true }), rules);
  assert.doesNotMatch(sessionContext('p', [], { owner: 'Tenzin' }), /AWAY MODE/);
  assert.match(awayRules('Sam'), /Sam types "back"/);
});

/** Run the real `mc` with arguments (and stdin), as Claude Code or a person does. */
function run(args: string[], env: Record<string, string>, stdin = ''): Promise<{ code: number | null; out: string }> {
  const mc = fileURLToPath(new URL('../bin/mc', import.meta.url));
  return new Promise((resolve) => {
    const p = spawn('/bin/sh', [mc, ...args], { env: { ...process.env, ...env } });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ code, out }));
    p.stdin.end(stdin);
  });
}
const hook = (input: object, env: Record<string, string>) => run(['hook'], env, JSON.stringify(input));
const until = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 100)); };

/** A stand-in hub that keeps away mode as a real hub does: the newest switch wins. */
async function standIn(opts: { noAway?: boolean } = {}) {
  let v = 0; // at * 2 + on, as hub_meta keeps it
  const posts: { on: boolean; at?: number; ago?: number }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/away' && !opts.noAway) {
        if (req.method === 'POST') {
          const b = JSON.parse(body) as { on: boolean; at?: number; ago?: number };
          posts.push(b);
          v = Math.max(v, (b.at ?? Math.floor(Date.now() / 1000)) * 2 + (b.on ? 1 : 0));
        }
        return res.end(JSON.stringify({ on: v % 2 === 1, at: Math.floor(v / 2) }));
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, posts, set: (on: boolean, at: number) => { v = Math.max(v, at * 2 + (on ? 1 : 0)); }, close: () => server.close() };
}

test('hook, end to end: "away" in a session switches every session, and "back" ends it', async () => {
  const home = world();
  const hub = await standIn();
  const env = { MC_HOME: join(home, '.mission-control'), MC_HUB_URL: hub.url, MC_HUB_TOKEN: 't' };
  try {
    const on = await hook({ hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: home, prompt: 'Away.' }, env);
    assert.equal(on.code, 0);
    const held = JSON.parse(on.out);
    assert.equal(held.decision, 'block', 'the word never reaches Claude');
    assert.match(held.reason, /away mode is on for every session/);
    assert.equal(readAway().on, true);
    await until(() => hub.posts.length > 0 && readAway().sent); // the hub hears in the background
    assert.deepEqual(hub.posts.map((p) => p.on), [true]);
    assert.equal(readAway().sent, true);

    // Another session, already running: told with its next prompt, and not again.
    const p2 = await hook({ hook_event_name: 'UserPromptSubmit', session_id: 's2', cwd: home, prompt: 'carry on with the tests' }, env);
    assert.match(p2.out, /^\[Mission Control\]\n- AWAY MODE is on/);
    assert.equal((await hook({ hook_event_name: 'UserPromptSubmit', session_id: 's2', cwd: home, prompt: 'and the docs' }, env)).out, '');
    assert.ok(existsSync(join(home, '.mission-control', 'away-slots')), 'the hooks keep the copy in step with this hub, each minute');
    // A background worker, not told yet, ends as the drive reads it: never held.
    assert.equal((await hook({ hook_event_name: 'Stop', session_id: 'w1', cwd: home, last_assistant_message: 'Opened it. Is 12 the one?\n\n[waiting on #12]' }, env)).out, '');
    // A third, mid-turn: held at its stop and told; a question in its next message is held too.
    const s3 = await hook({ hook_event_name: 'Stop', session_id: 's3', cwd: home, last_assistant_message: 'Shall I push?' }, env);
    assert.match(JSON.parse(s3.out).reason, /switched on away mode/);
    assert.equal((await hook({ hook_event_name: 'Stop', session_id: 's3', cwd: home, last_assistant_message: 'Shall I push?', stop_hook_active: true }, env)).out, '');
    assert.match(JSON.parse((await hook({ hook_event_name: 'Stop', session_id: 's3', cwd: home, last_assistant_message: 'Shall I push now?' }, env)).out).reason, /cannot answer/);
    // A new session starts with the rules.
    assert.match((await hook({ hook_event_name: 'SessionStart', session_id: 's4', cwd: home }, env)).out, /AWAY MODE is on/);

    // A session that has the rules ends, to be resumed later (a worker between nudges): its note is kept.
    await hook({ hook_event_name: 'SessionEnd', session_id: 's4', cwd: home }, env);

    const off = await hook({ hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: home, prompt: 'back' }, env);
    assert.match(JSON.parse(off.out).reason, /away mode is off/);
    assert.equal(readAway().on, false);
    await until(() => hub.posts.length > 1 && readAway().sent);
    assert.deepEqual(hub.posts.map((p) => p.on), [true, false]);
    assert.ok(hub.posts.every((p) => Number.isInteger(p.ago) && p.ago! >= 0 && p.ago! < 60), 'each says how long ago it was made, for a hub that takes that over this laptop\'s clock');
    assert.equal((await hook({ hook_event_name: 'Stop', session_id: 's3', cwd: home, last_assistant_message: 'Shall I push?' }, env)).out, '', 'off: stops go through');
    // A session that was given the rules hears that they ended, with its next prompt, once.
    assert.match((await hook({ hook_event_name: 'UserPromptSubmit', session_id: 's2', cwd: home, prompt: 'next' }, env)).out, /^\[Mission Control\] Away mode is off: \S+ is back at the desk/);
    assert.equal((await hook({ hook_event_name: 'UserPromptSubmit', session_id: 's2', cwd: home, prompt: 'and then' }, env)).out, '');
    // So does the one that ended while away mode was on, when it is resumed.
    await hook({ hook_event_name: 'SessionStart', session_id: 's4', cwd: home, source: 'resume' }, env);
    assert.match((await hook({ hook_event_name: 'UserPromptSubmit', session_id: 's4', cwd: home, prompt: 'carry on' }, env)).out, /Away mode is off: \S+ is back at the desk/);
    // "back" while it is off is an ordinary message (it may answer "forward or back?").
    assert.equal((await hook({ hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: home, prompt: 'back' }, env)).out, '');
  } finally {
    hub.close();
  }
});

test('mc away: switches and shows it; a switch on the page reaches this laptop; a hub without it is left alone', async () => {
  const home = world();
  const hub = await standIn();
  const env = { MC_HOME: join(home, '.mission-control'), MC_HUB_URL: hub.url, MC_HUB_TOKEN: 't' };
  try {
    assert.match((await run(['away'], env)).out, /^Away mode is off\./);
    const on = await run(['away', 'on'], env);
    assert.match(on.out, /Away mode is on \(since /);
    assert.deepEqual([readAway().on, readAway().sent], [true, true]);

    // Switched off on the page a minute later: the next sync copies it here.
    const at = readAway().at + 60;
    hub.set(false, at);
    assert.equal((await run(['away', '--sync'], env)).code, 0);
    assert.deepEqual(readAway(), { on: false, at, sent: true });

    // A switch here that the hub has not heard of yet is sent, not overwritten.
    writeAway({ on: true, at: at + 30, sent: false });
    await run(['away', '--sync'], env);
    assert.deepEqual(readAway(), { on: true, at: at + 30, sent: true });
    assert.equal((await run(['away', 'maybe'], env)).code, 1);
  } finally {
    hub.close();
  }

  const old = await standIn({ noAway: true });
  const env2 = { MC_HOME: join(home, '.mission-control'), MC_HUB_URL: old.url, MC_HUB_TOKEN: 't' };
  try {
    assert.equal((await run(['away', '--sync'], env2)).code, 1);
    assert.ok(existsSync(join(home, '.mission-control', 'hub-no-away')), 'asked again in an hour, not every minute');
    assert.match((await run(['away'], env2)).out, /does not keep away mode yet/);
    assert.equal(JSON.parse(readFileSync(awayFile(), 'utf8')).on, true, 'the laptop copy still works');
    await hook({ hook_event_name: 'UserPromptSubmit', session_id: 's9', cwd: home, prompt: 'hello' }, env2);
    assert.equal(existsSync(join(home, '.mission-control', 'away-slots')), false, 'and the hooks start no sync for it meanwhile');
  } finally {
    old.close();
  }
});
