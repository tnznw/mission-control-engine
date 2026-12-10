// Away mode (2026-12-07): the owner is away from the desk, following every
// session from a phone on the Mission Control page, where a question box can be answered and a
// question at the end of a message cannot. While it is on, every session is told to ask with
// question boxes, to carry on with work that can be undone, and to stop only before outward-facing
// steps.
//
// Switched by typing just "away" or "back" in any session (the UserPromptSubmit hook catches it, so
// no Claude turn is used), by `mc away on|off`, or on the page (the hub keeps it; `mc away --sync`
// brings it here once a minute while sessions are active). The hooks never wait on the network: they
// read the copy in ~/.mission-control/away.json.
//
// A session hears it in its starting context, with its next prompt, or at its next stop: the Stop
// hook holds the stop once and gives Claude the rules. The same hold catches a session that ends a
// message with a question while away mode is on.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mcHome } from './config.ts';
import { saysDone, saysWaiting } from './drive.ts';

/** `at`: when it was last switched, epoch seconds (the hub's clock once the hub has it). `sent`: the
 *  hub has this switch (a switch made here waits for the next `mc away --sync` until then). */
export interface AwayState { on: boolean; at: number; sent: boolean }

const OFF: AwayState = { on: false, at: 0, sent: true };
export const awayFile = () => join(mcHome(), 'away.json');
const toldDir = () => join(mcHome(), 'away-told');

/** This laptop's copy. Off when there is none or it can't be read. Never throws. */
export function readAway(): AwayState {
  try {
    const s = JSON.parse(readFileSync(awayFile(), 'utf8')) as Partial<AwayState>;
    return typeof s.on === 'boolean' && Number.isFinite(s.at) ? { on: s.on, at: Number(s.at), sent: s.sent !== false } : OFF;
  } catch {
    return OFF;
  }
}

/** Written whole (a temp file, then renamed), so a hook never reads half of it. */
export function writeAway(s: AwayState): void {
  mkdirSync(mcHome(), { recursive: true, mode: 0o700 });
  const tmp = awayFile() + '.' + process.pid;
  writeFileSync(tmp, JSON.stringify(s) + '\n', { mode: 0o600 });
  renameSync(tmp, awayFile());
}

/** A prompt that is only the switch word: "away" or "back", any case, with a full stop or "!" after
 *  it (dictation adds one). Anything longer is an ordinary message. */
export function awayWord(prompt: unknown): 'away' | 'back' | null {
  if (typeof prompt !== 'string') return null;
  const m = /^\s*(away|back)\s*[.!]?\s*$/i.exec(prompt);
  return m ? (m[1].toLowerCase() as 'away' | 'back') : null;
}

/** What a session is told while away mode is on. Kept short: every session that sees it pays for it. */
export function awayRules(owner: string): string {
  return [
    `- AWAY MODE is on: ${owner} is away from the desk and follows every session from a phone, on the Mission Control page. ${owner} types "back" to end it. Until then:`,
    `  • Ask every question with the AskUserQuestion tool (2 to 4 options, your recommendation first), never as a question in your message: ${owner} can tick an answer on the page but cannot reply to text.`,
    `  • Where a choice can be undone and stays inside this project, don't stop to ask: take your recommended option, carry on, and say in a line what you picked.`,
    `  • Still stop before anything outward-facing (email, messages, publishing, deleting, spending money, or changing a live client account): ask with AskUserQuestion, saying exactly what will happen.`,
    `  • End a finished turn with one plain line saying what is done, so it reads well on a phone.`,
  ].join('\n');
}

/** What the word's hold says on screen (the message itself never reaches Claude). */
export function switchedMessage(on: boolean): string {
  return on
    ? 'Mission Control: away mode is on for every session. They will ask with question boxes you can answer on the Mission Control page, carry on with work that can be undone, and stop before anything outward-facing. Type "back" when you are back.'
    : 'Mission Control: away mode is off. Sessions ask in their messages again.';
}

const sid = (s: string) => s.replace(/[^\w-]/g, '_').slice(0, 100);

/** Whether this session has the away rules and has not heard that they ended (backNote()). Not
 *  matched to the period's time: a hub may keep its own time for a switch made here, and every
 *  session told before that sync would be told, and held, again. */
export function told(session: string, dir = toldDir()): boolean {
  return existsSync(join(dir, sid(session)));
}

const TOLD_KEPT = 30 * 86400_000;

/** Note that this session has the away rules. The note outlives the session: one that ended and is
 *  resumed (a background worker at its next nudge) still has the rules in its transcript, and must
 *  still hear that away mode ended. Only backNote() removes it, and a note a month old goes here,
 *  so the folder stays small. Best effort. */
export function markTold(session: string, dir = toldDir()): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, sid(session)), '', { mode: 0o600 });
    for (const f of readdirSync(dir)) if (Date.now() - statSync(join(dir, f)).mtimeMs > TOLD_KEPT) rmSync(join(dir, f), { force: true });
  } catch { /* told again at the next stop: harmless */ }
}

/** What a session that was given the away rules is told, once, with its next prompt after away mode
 *  ended: "back" is held by the hook, or typed in another session, so no session sees it. Null when
 *  away mode is on or the session never had the rules. However long after: a session resumed weeks
 *  later still has the rules in its transcript. The note goes here, before the line is known to
 *  have reached the session: a hook cut off after this leaves one session untold, which costs less
 *  than a note that could stay and tell it with every prompt. */
export function backNote(session: string, away: AwayState, owner: string, dir = toldDir()): string | null {
  if (away.on || !told(session, dir)) return null;
  try { rmSync(join(dir, sid(session)), { force: true }); } catch { /* told once more: harmless */ }
  return `[Mission Control] Away mode is off: ${owner} is back at the desk. The away-mode rules no longer apply.`;
}

/** Whether a message ends by asking something: its last paragraph has a question mark outside code,
 *  other than one inside a link's address (a letter, a digit or one of = & % # / comes straight
 *  after that one). A code block is three or more backticks at the start of a line with no
 *  backtick after them on it, closed by as many (three named in a sentence, or around a few words
 *  on one line, open nothing); one left open is code to the end. */
export function endsWithQuestion(message: unknown): boolean {
  if (typeof message !== 'string') return false;
  const text = message
    .replace(/^[ \t]*(`{3,})[^`\n]*\n[\s\S]*?^[ \t]*\1`*[ \t]*$/gm, ' ')
    .replace(/^[ \t]*`{3,}[^`\n]*$(?:\n[\s\S]*)?/m, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .trimEnd();
  const last = text.split(/\n\s*\n/).filter((p) => p.trim()).pop() ?? '';
  return /\?(?![A-Za-z0-9=&%#/])/.test(last);
}

/** The Stop hook's output while away mode is on: hold the stop once, either to tell a session that
 *  has not heard yet, or to have a question in the message asked again in a question box. Null lets
 *  the stop through. Never holds a stop that a hold already continued (stop_hook_active), so a
 *  session is held at most once per stop. Never holds a background worker's ending either ([done],
 *  [waiting on #12]: src/drive.ts): the drive reads the worker's last words, and what Claude says
 *  after a hold would replace them. Such a session is told with its next prompt instead. That goes
 *  for any session ending so, a worker or not: the hook does not know whose it is, and only a
 *  worker's brief asks for those endings. */
export function stopHold(
  input: { session_id?: string; last_assistant_message?: string; stop_hook_active?: boolean },
  away: AwayState, owner: string, dir = toldDir(),
): string | null {
  if (!away.on || !input.session_id || input.stop_hook_active) return null;
  const said = typeof input.last_assistant_message === 'string' ? input.last_assistant_message : '';
  if (saysDone(said) || saysWaiting(said)) return null;
  if (!told(input.session_id, dir)) {
    markTold(input.session_id, dir);
    return JSON.stringify({
      decision: 'block',
      reason: `[Mission Control] ${owner} has switched on away mode.\n${awayRules(owner)}\nIf your last message asks ${owner} anything, ask it again now with AskUserQuestion. If not, end your turn.`,
    });
  }
  if (!endsWithQuestion(input.last_assistant_message)) return null;
  return JSON.stringify({
    decision: 'block',
    reason: `[Mission Control] Away mode is on: ${owner} is on a phone and cannot answer a question in your message. If you are waiting on ${owner}, ask it now with AskUserQuestion (2 to 4 options, your recommendation first). If not, end your turn without a question.`,
  });
}
