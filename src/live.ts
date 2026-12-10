// Live sessions (2026-11-24): what each open Claude Code session is doing, for the dashboard's
// cards of sessions waiting for the owner (the hub's /live routes).
//
// Off unless the settings say `live: true` (`mc config live on`): it sends Claude's last message
// off the laptop, which the engine's README promises other people it never does. The hooks never
// wait on the network for it: each update is written to its own file and sent by a detached
// `mc live-push`. The one exception is a permission request, whose hook waits for Allow or Deny
// from the dashboard while VS Code shows its own prompt; whichever is answered first wins.
//
// What was tested before this was built (2026-11-24, Claude Code 2.1.331 in VS Code): a reply sent
// back through a hook wakes a session, but Claude takes it as a background event, never as the
// owner's answer, so there is no free "reply" here. The Claude extension's link cannot open a running
// session either (it starts a new, empty one), so the dashboard only brings the window forward.
// A question box is different (tested 2026-11-24, 2.1.331): it raises a PermissionRequest while it is
// open, and a decision that allows it with `answers` in its input is taken as the owner's own answer.
// So a question can be answered from the dashboard, the same way as a permission request.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, realpathSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { mcHome, tilde } from './config.ts';
import { cacheState, type CacheState } from './cache.ts';
import { sessionTemp } from './scan.ts';
import { redact } from './digest.ts';

export type LiveState = 'working' | 'waiting' | 'permission' | 'question' | 'ended';

/** One update, as the hub's POST /live takes it. `seq` is this laptop's clock in ms: the hub keeps
 *  the newest, so updates may arrive in any order. */
export interface LiveUpdate {
  session: string; project: string; cwd: string; state: LiveState; since: number; seq: number;
  text?: string;
  request?: { id: string; tool: string; summary: string; auto?: boolean; why?: string };
  questions?: { question: string; options: string[]; multiSelect?: boolean }[];
  cache?: CacheState; // a session waiting on the owner: when its prompt cache closes (src/cache.ts)
  home?: string; // the project it was opened in, when it is working in another project's folder now
  title?: string; // the session's own name (sessionTitle): the card's main name, its project beneath
}

export interface HookInput {
  hook_event_name?: string; session_id?: string; cwd?: string; tool_name?: string;
  tool_input?: Record<string, unknown>; last_assistant_message?: string; transcript_path?: string;
  /** Where the session is working now, when `cwd` was replaced by the folder it was opened in (the card's). */
  ranIn?: string;
}

const TITLE_READS = [256 * 1024, 1024 * 1024, 4 * 1024 * 1024]; // bytes from the end, tried in turn
const TITLE_MAX = 120;

/** The session's own name, so three sessions in one project can be told apart: the name it was given
 *  with /rename, else the title Claude Code writes for the conversation (the one VS Code lists it by).
 *  Claude Code writes both again every twenty or so lines, so the end of the transcript has them: read
 *  back further only when it does not, up to 4 MB. Null until Claude Code has made one. Secrets are
 *  taken out as in the digests (it comes from what was asked). Never throws. */
export function sessionTitle(transcript: string | undefined): string | null {
  if (!transcript) return null;
  try {
    const size = statSync(transcript).size;
    const fd = openSync(transcript, 'r');
    try {
      for (const want of TITLE_READS) {
        const start = Math.max(0, size - want);
        const buf = Buffer.alloc(size - start);
        readSync(fd, buf, 0, buf.length, start);
        let custom: string | null = null, ai: string | null = null;
        for (const line of buf.toString('utf8').split('\n')) {
          if (!line.includes('-title"')) continue;
          let e: { type?: string; customTitle?: unknown; aiTitle?: unknown };
          try { e = JSON.parse(line); } catch { continue; } // the first line, cut
          if (e.type === 'custom-title' && typeof e.customTitle === 'string' && e.customTitle.trim()) custom = e.customTitle;
          if (e.type === 'ai-title' && typeof e.aiTitle === 'string' && e.aiTitle.trim()) ai = e.aiTitle;
        }
        const t = custom ?? ai;
        if (t) {
          const clean = redact(t.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim());
          return clean.length > TITLE_MAX ? clean.slice(0, TITLE_MAX - 1) + '…' : clean;
        }
        if (start === 0) return null;
      }
      return null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** The state a hook event puts its session in, or null for events live sessions don't follow. */
export function liveStateFor(input: HookInput): LiveState | null {
  switch (input.hook_event_name) {
    case 'UserPromptSubmit': return 'working';
    case 'Stop': return 'waiting';
    case 'SessionEnd': return 'ended';
    case 'PermissionRequest': return 'permission';
    // The question box: the turn does not end while it is open, so Stop never says so.
    case 'PreToolUse': return input.tool_name === 'AskUserQuestion' ? 'question' : null;
    case 'PostToolUse': return input.tool_name === 'AskUserQuestion' ? 'working' : null;
    default: return null;
  }
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** The end of a long message, which is where Claude's question usually is. */
export function lastPart(s: string, max = 3500): string {
  return s.length > max ? '…' + s.slice(-(max - 1)) : s;
}

/** What a tool wants to do, in a line or two, for a permission card. */
export function summarize(tool: string, input: Record<string, unknown> = {}): string {
  const str = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '');
  let s = '';
  if (tool === 'Bash') s = str('command');
  else if (['Edit', 'MultiEdit', 'Write', 'Read', 'NotebookEdit'].includes(tool)) s = tilde(str('file_path') || str('notebook_path'));
  else if (tool === 'WebFetch') s = str('url');
  else if (tool === 'WebSearch') s = str('query');
  if (!s) {
    try { s = JSON.stringify(input); } catch { s = ''; }
  }
  return clip(s, 1500);
}

// Autopilot (2026-11-28): with it on at the hub, a permission request allows itself after a short
// wait on the page unless the owner denies it. The laptop says which requests autopilot may allow,
// since only it sees the whole call. That is an exact list, not a judgement of what a command does:
// six reviews of broader rules each found a general program (cat, grep, diff, rg, npx, git with any
// revision) with some way to read a key, run a program or reach outside the folder. So autopilot
// takes only the everyday steps behind most quick OKs, in the forms listed below, inside a project
// folder that is its own git repository; anything else waits for the owner. A command is read word
// by word: each word plain, or a whole quoted string the shell cannot expand, joined only by &&, | and ;.
// It may also read named files under ~/Projects (readRoots), since a session often reads another project's plan,
// and the files its own background tasks and scratchpad left in its temp folder (tempFile).
// File tools: read inside the folder, write inside it except dotfiles, config and keys. The limit, as
// with the owner's own Allow: code a session wrote and then runs through its tests can do anything.
const KEPT_FILES = /(^|[\s/'"=:<>])(\.claude(\/|\.json\b|\b)|\.mcp\.json\b|[^\s/'"]*\.env(\b|\.)|\.envrc\b|\.dev\.vars\b|secrets?\.(json|ya?ml|toml)\b|[^\s/'"]+\.(tfvars|tfstate)\b|\.ssh\b|id_(rsa|ed25519|ecdsa)\b|\.mission-control\b|\.git\b|\.git(config|modules)\b|\.config(\/|\b)|\.npmrc\b|\.yarnrc|\.netrc\b|\.pypirc\b|credentials|\.(zshrc|zshenv|zprofile|zlogin|zlogout|bashrc|bash_profile|bash_login|profile)\b|launch(agents|daemons)\b|\.(husky|githooks|vscode|cargo|aws|kube|docker|gnupg)\b|\.(zsh_history|bash_history|psql_history|python_history|node_repl_history|pgpass|my\.cnf)\b|\bLibrary\/|[^\s/'"]+\.(pem|key|p12|pfx)\b)/i;
// Files whose contents a build, test, commit or git step acts on, and Claude's own instructions: Write and
// Edit to them wait (so do dotfiles). CLAUDE.md is only text to read, like a plan.
// Secrets kept in files with ordinary-looking paths (a client's wp-config.php, a service account's JSON):
// checked on each file a step reads, not on the command, so a search for the word TOKEN is still a search.
const SECRET_NAMES = /(wp-config\.php|htpasswd|service[-_]?account|adminsdk|secret|token|passw(or)?d|cred|auth|key|settings|private|vault|cert|^id_|\.(keystore|jks|p8|p12|pfx|pem|ppk|asc|ovpn|kdbx)$)/i;
// In another project, a folder can say what it holds as plainly as a file name does (secrets/, keys/, a dot folder).
const SECRET_DIRS = /^(\..+|keys?|vault|certs?|secrets?|private|credentials?)$/i;

/** Whether a file outside the session's folder looks like a secret: its name, or any folder it sits in. */
function secretPath(p: string, roots: string[]): boolean {
  // Only the part below the folder of projects counts: what sits above it (/private/var, the home folder) says nothing.
  const at = real(p), root = roots.map(real).find((r) => at.startsWith(r + sep));
  if (!root) return false; // not a read autopilot takes anyway, for a plainer reason
  const segs = at.slice(root.length + 1).split('/').filter(Boolean);
  const file = segs[segs.length - 1] ?? '';
  return file.startsWith('.') || SECRET_NAMES.test(file) || segs.slice(0, -1).some((d) => SECRET_DIRS.test(d) || SECRET_NAMES.test(d));
}
const NOT_WRITTEN = /(^|\/)(CLAUDE(\.local)?\.md|AGENTS\.md|package\.json|package\.yaml|config|Makefile|pyproject\.toml|setup\.(py|cfg)|conftest\.py|pytest\.ini|tox\.ini|Cargo\.toml|build\.rs|rust-toolchain(\.toml)?|go\.(mod|work)|[tj]sconfig[^/]*\.json|prettier\.config\.[^/]+|eslint\.config\.[^/]+|babel\.config\.[^/]+|jest\.config\.[^/]+|lefthook\.ya?ml|[^/]+\.config\.[cm]?[jt]s(on)?)$|(^|\/)node_modules\//i;

const PLAIN = /^[A-Za-z0-9_./:@%+,=-]+$/;
const HEREDOC_SRC = `"\\$\\(cat <<'(\\w+)'\\n((?:(?!\\n\\1(?:\\n|$))[\\s\\S])*?)\\n\\1\\n[ \\t]*\\)"`;

/** The command's simple commands, each as its words as the program will get them; null when any
 *  part of it is not plain enough to read with certainty. A quoted string is one word with its
 *  quotes taken off. Only &&, | and ; may join them (each one met goes into `seps`). */
export function commandParts(cmd: string, seps: string[] = []): string[][] | null {
  // A backslash joins what the shell reads as one word (or splits it): any outside a quoted string waits.
  const s = cmd;
  // A commit message in a quoted here-document, Claude's usual form, is its text: nothing in it is
  // expanded. The shell ends it at the first line that is only the delimiter.
  const HEREDOC = new RegExp(HEREDOC_SRC, 'y');
  // An option may take a whole quoted value (--format='%h %s'): one word to the shell.
  // In double quotes a backslash escapes only $ ` " \ and a line break; before anything else (grep "a\|b")
  // the shell keeps it as written.
  const QUOTE = /(--?[A-Za-z][-A-Za-z]*=)?(?:'([^']*)'|"((?:[^"$`\\!]|\\[^"$`\\!\n])*)")/y;
  const REDIRECT = /(2>&1|[12]?>[ \t]*\/dev\/null)/y;
  const SEP = /&&|;|\|(?!\|)/y;
  const WORD = /[^ \t;&|\n'"<>()]+/y;
  const ends = (i: number) => i >= s.length || /[ \t&|;]/.test(s[i]);
  const parts: string[][] = [[]];
  let at = 0;
  const take = (re: RegExp) => { re.lastIndex = at; const m = re.exec(s); if (m) at = re.lastIndex; return m; };
  while (true) {
    while (s[at] === ' ' || s[at] === '\t') at++;
    if (at >= s.length) break;
    let m: RegExpExecArray | null;
    if ((m = take(REDIRECT)) && ends(at)) continue;
    if (m) return null;
    if ((m = take(SEP))) { seps.push(m[0]); parts.push([]); continue; }
    let word: string;
    if ((m = take(HEREDOC))) { const prev = parts[parts.length - 1]; if (!['-m', '--message'].includes(prev[prev.length - 1])) return null; word = m[2]; }
    else if ((m = take(QUOTE))) word = (m[1] ?? '') + (m[2] ?? m[3] ?? '');
    else if ((m = take(WORD)) && PLAIN.test(m[0]) && !m[0].startsWith('=')) word = m[0];
    // ~/ at the start of a word is the home folder to every shell; ~name and a ~ anywhere else still wait.
    else if (m && /^~\//.test(m[0]) && (m[0].length === 2 || PLAIN.test(m[0].slice(2)))) word = homedir() + m[0].slice(1);
    else return null;
    if (!ends(at)) return null; // glued to more of the same word, or a ; newline < > ( that joins or redirects
    parts[parts.length - 1].push(word);
  }
  return parts.every((p) => p.length) ? parts : null;
}

/** Whether `p` is strictly inside the folder `root`, with every link in both followed. */
function within(root: string, p: string): boolean { return real(p).startsWith(real(root) + sep); }

/** The path with every link in it followed, as far as it exists: a link inside the folder may point out of it. */
function real(p: string): string {
  // The native call gives each name as the disk keeps it: macOS finds AGENTS.md by agents.md or AGENTſ.md too.
  try { return realpathSync.native(p); } catch { const up = dirname(p); return up === p ? p : join(real(up), basename(p)); }
}

/** A project's folder: not the home folder or one above it, where "inside" would mean everything. */
function ownFolder(cwd: string): boolean {
  const home = real(homedir()), at = real(cwd);
  return at !== home && at !== sep && !home.startsWith(at + sep);
}

const NPM_SCRIPT = /^(test|lint|typecheck|type-check|check|build|format)(:(unit|e2e|ci|all))?$/;
// A revision: no path into a tree (HEAD:../x), no climbing out, never an option.
const REV = /^(?![-/])(?!.*:)(?!(.*\/)?\.\.(\/|$))[A-Za-z0-9_./~^-]+$/;

/** Folders whose files autopilot may read as well as the session's own: ~/Projects, the usual folder
 *  of projects (a session often reads a plan in another project), or MC_AUTOPILOT_READS (folders joined by :). */
function readRoots(): string[] {
  return (process.env.MC_AUTOPILOT_READS ?? join(homedir(), 'Projects')).split(':').filter(Boolean);
}

/** Whether `p` is a file the session's own background tasks or scratchpad left in its temp folder
 *  (`temp`, from sessionTemp): one level down only, since a scratchpad can hold a browser profile,
 *  whose cookie and password stores have names no list of secrets knows. Secret-looking names wait. */
function tempFile(p: string, temp: string | undefined): boolean {
  // claude-<uid>/<folder>/<session> are real folders, never links that could lead anywhere.
  try { if (!temp || [temp, dirname(temp), dirname(dirname(temp))].some((d) => !lstatSync(d).isDirectory())) return false; } catch { return false; }
  const rel = real(p).startsWith(real(temp) + sep) ? real(p).slice(real(temp).length + 1).split(sep) : [];
  if (rel.length !== 2 || !['tasks', 'scratchpad'].includes(rel[0]) || rel[1].startsWith('.') || SECRET_NAMES.test(rel[1])) return false;
  try { return statSync(p).isFile(); } catch { return false; }
}

// The programs that only read the files they are given: each option listed, each file named (no
// folder, no search through one) and checked. `takes` are options followed by a value. `script`: what
// each pattern must be, when it is a program and not only text to find (sed's w, r and e write, read and run).
const READERS: Record<string, { flags: RegExp; takes?: RegExp; pattern?: boolean; script?: RegExp }> = {
  cat: { flags: /^-n$/ },
  head: { flags: /^-\d+$/, takes: /^-n$/ },
  tail: { flags: /^-\d+$/, takes: /^-n$/ },
  wc: { flags: /^-[lwcm]+$/ },
  cut: { flags: /^-([cfd].+|s)$/, takes: /^-[cfd]$/ },
  sort: { flags: /^-([nrufbV]+|k.+|t.)$/, takes: /^-[kt]$/ },
  grep: { flags: /^-([EinvclHhowFxsq]+|[ABCm]\d+)$/, takes: /^-[ABCme]$/, pattern: true },
  // Only printing lines by number: sed -n 1,100p, 5p;9p, 40,$p.
  sed: { flags: /^-n$/, takes: /^-e$/, pattern: true, script: /^(\d+|\$)(,(\d+|\$))?p(;(\d+|\$)(,(\d+|\$))?p)*$/ },
};

/** A word of the command as a reason may show it: never a value after =, never more than 40 characters,
 *  since the reason goes to the page and requests.log (KEY=sk-..., --token=...). */
const said = (x: string | undefined, max = 40) => {
  // A URL's user and password run to its last @ before the path, and may hold @ or a space.
  const w = (x ?? '').replace(/\/\/[^/]*@/g, '//…@').replace(/=.*/s, '=…');
  return w.length > max ? w.slice(0, max - 1) + '…' : w;
};

/** Why autopilot leaves one simple command to the owner; '' when it may allow it. `missingOk`: judged as it
 *  would run had the cd before it failed, where a file that is not there is only an error. */
function partWhy(w: string[], cur: string, root: string, roots: string[], temp: string | undefined, missingOk = false): string {
  const [prog, ...args] = w;
  const inRoot = (p: string) => real(p) === real(root) || within(root, p);
  const readable = (p: string) => inRoot(p) || roots.some((r) => real(p) === real(r) || within(r, p)) || tempFile(p, temp);
  const inside = (x: string) => !x.startsWith('-') && !x.startsWith('~') && inRoot(resolve(cur, x));
  const fileWhy = (x: string) => {
    const p = resolve(cur, x);
    if (x.startsWith('~')) return `${said(x, 160)} starts with ~`;
    if (KEPT_FILES.test(x) || KEPT_FILES.test(real(p)) || (!inRoot(p) && secretPath(p, roots))) return `${said(x, 160)} looks like a key, password or settings file`;
    if (!readable(p)) return `reads ${said(x, 160)}, outside the session's folder and ~/Projects`;
    try { if (!statSync(p).isFile()) return `${said(x, 160)} is not a file`; } catch { return missingOk ? '' : `${said(x, 160)} does not exist`; }
    return '';
  };
  const name = prog === 'egrep' || prog === 'fgrep' ? 'grep' : prog;
  const spec = Object.hasOwn(READERS, name) ? READERS[name] : undefined;
  if (spec) {
    // grep takes its options in any order: with an -e anywhere, every other word is a file.
    let patternSeen = !spec.pattern || args.includes('-e');
    const files: string[] = [];
    const scriptWhy = (x: string) => (spec.script && !spec.script.test(x) ? `${prog} with a script other than printing lines by number` : '');
    let operands = false;
    for (let i = 0; i < args.length; i++) {
      const x = args[i];
      // macOS head, cat and sed stop reading options at the first other word and take the rest as files
      // (sed 'w f' -e 1p runs w f; head a -n ../x reads ../x), while grep and sort read on: options come first.
      if (operands && x.startsWith('-')) return `${prog} ${said(x)} after a file or pattern, which some programs read as a file`;
      if (spec.takes?.test(x)) {
        const v = args[++i];
        if (v === undefined) return `${prog} ${said(x)} needs a value`;
        if (x === '-e' && scriptWhy(v)) return scriptWhy(v);
        continue;
      }
      if (x.startsWith('-')) { if (!spec.flags.test(x)) return `${prog} ${said(x)} is not an option autopilot takes`; continue; }
      operands = true;
      if (!patternSeen) { patternSeen = true; if (scriptWhy(x)) return scriptWhy(x); continue; }
      files.push(x);
    }
    for (const f of files) { const why = fileWhy(f); if (why) return why; }
    return '';
  }
  if (prog === 'pwd') return args.length ? 'pwd with arguments' : '';
  if (prog === 'ls') {
    for (const x of args) {
      if (/^-[alhtrS1]+$/.test(x)) continue;
      if (x.startsWith('-')) return `ls ${said(x)} is not an option autopilot takes`;
      if (x.startsWith('~') || KEPT_FILES.test(x) || !readable(resolve(cur, x))) return `lists ${said(x, 160)}, outside the session's folder and ~/Projects`;
      if (!inRoot(resolve(cur, x)) && secretPath(resolve(cur, x), roots)) return `lists ${said(x, 160)}, which looks like a folder of keys or settings`;
    }
    return '';
  }
  // Steps that run or change something happen only in the session's own folder.
  const runs = ['git', 'npm', 'npx', 'node', 'gh'].includes(prog); // gh runs git in its folder
  if (runs && !inRoot(cur)) return `runs ${prog} outside the session's folder`;
  switch (prog) {
    case 'git': return gitMay(args, inside) ? '' : `git ${said(args[0])} in a form autopilot does not take`;
    case 'npm': {
      const rest = args.filter((x) => x !== '--silent');
      // npm walks up to the nearest package.json: it must be in the folder the command runs in.
      if (!existsSync(join(cur, 'package.json'))) return 'npm with no package.json in its folder';
      return (rest.length === 1 && rest[0] === 'test') || (rest.length === 2 && rest[0] === 'run' && NPM_SCRIPT.test(rest[1])) ? '' : `npm ${rest.slice(0, 2).map((w) => said(w)).join(' ')}${rest.length > 2 ? ' with more' : ''} is not a listed script`;
    }
    case 'npx': {
      // npx installs and runs a package unless the project's own copy is a file it can run.
      const ok = (args.join(' ') === 'tsc --noEmit' || args.join(' ') === 'vitest run');
      try { if (ok && statSync(real(join(cur, 'node_modules', '.bin', args[0]))).isFile()) return ''; } catch { /* below */ }
      return `npx ${said(args[0])} is not the project's own tsc or vitest`;
    }
    case 'node': {
      const rest = args[0] === '--import' && args[1] === 'tsx' ? args.slice(2) : args;
      return rest[0] === '--test' && rest.slice(1).every(inside) ? '' : 'node other than --test on the project\'s files';
    }
    case 'gh': {
      const [a, b, ...more] = args;
      const ok = (a === 'pr' && ['view', 'checks', 'diff', 'list'].includes(b)) || (a === 'run' && ['list', 'view'].includes(b));
      for (let i = 0; i < more.length; i++) {
        const x = more[i];
        // --repo names a repository on github.com only (gh also takes HOST/OWNER/REPO); no --jq, which reads the environment.
        const [flag, val] = x.includes('=') ? [x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1)] : [x, more[i + 1]];
        if (/^--(json|limit|state|repo)$/.test(flag)) {
          if (val === undefined || !(flag === '--repo' ? /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/ : /^[A-Za-z0-9_,]+$/).test(val)) return `gh ${flag} with a value autopilot does not take`;
          if (!x.includes('=')) i++;
          continue;
        }
        if (x === '--log-failed') continue;
        if (!/^[A-Za-z0-9_./-]+$/.test(x) || x.startsWith('-')) return `gh ${said(x)} is not an option autopilot takes`;
      }
      return ok ? '' : `gh ${said(a)} ${said(b)} is not a read autopilot takes`;
    }
  }
  return prog.includes('=') ? 'sets a variable for the command' : `uses ${said(prog)}, which autopilot does not run`;
}

function gitMay(args: string[], inside: (x: string) => boolean): boolean {
  const [sub, ...rest] = args;
  const dashes = rest.indexOf('--'), before = dashes < 0 ? rest : rest.slice(0, dashes), paths = dashes < 0 ? [] : rest.slice(dashes + 1);
  if (!paths.every(inside)) return false;
  const flags = (re: RegExp) => before.every((x) => re.test(x) || (!x.startsWith('-') && REV.test(x)));
  switch (sub) {
    case 'status': return before.every((x) => /^(-s|--short|--porcelain|-b|--branch)$/.test(x));
    case 'diff': return flags(/^--(stat|cached|staged|name-only|name-status|shortstat|numstat)$/);
    case 'log': return flags(/^(--oneline|--stat|--graph|--decorate|-p|--patch|-n|-\d+|--reverse|--no-merges|--first-parent|--format=.*|--pretty=.*)$/);
    case 'show': return flags(/^(--stat|--name-only|--oneline|--format=.*|--pretty=.*)$/);
    case 'branch': return rest.length === 1 && rest[0] === '--show-current';
    case 'add': return rest.every((x) => /^(-A|--all|-u|--update)$/.test(x) || inside(x));
    case 'commit': {
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '-m' || rest[i] === '--message') { i++; continue; }
        if (rest[i] !== '-a') return false;
      }
      return rest.includes('-m') || rest.includes('--message');
    }
  }
  return false;
}

/** Whether autopilot may allow this tool call by itself. */
export function autopilotMay(tool: string, input: Record<string, unknown> = {}, cwd?: string, temp?: string): boolean {
  return autopilotWhy(tool, input, cwd, temp) === '';
}

/** Why autopilot leaves this tool call to the owner, in a few words for the page; '' when it may allow it.
 *  `cwd` is where the call runs; `temp`, the session's own temp folder (sessionTemp), when known. */
export function autopilotWhy(tool: string, input: Record<string, unknown> = {}, cwd?: string, temp?: string): string {
  // A project folder that is its own git repository: in a folder inside another repository (the home
  // folder is one) git reads all of it, and a folder of projects (~/Projects) holds every client's files.
  if (!cwd) return 'no folder';
  if (!ownFolder(cwd)) return 'the session is in the home folder or above it';
  if (!existsSync(join(cwd, '.git'))) return 'the session\'s folder is not a git repository of its own';
  const roots = readRoots();
  const readable = (p: string) => real(p) === real(cwd) || within(cwd, p) || roots.some((r) => real(p) === real(r) || within(r, p)) || tempFile(p, temp);
  if (tool === 'Bash') {
    const cmd = typeof input.command === 'string' ? input.command : '';
    if (!cmd.trim()) return 'an empty command';
    // A commit message is text: what it mentions (.env, say) does not make the command wait.
    if (KEPT_FILES.test(cmd.replace(new RegExp(HEREDOC_SRC, 'g'), '""'))) return 'names a key or settings file';
    const seps: string[] = [];
    const parts = commandParts(cmd, seps);
    if (!parts || !parts.length) return 'has shell syntax autopilot does not read: globs, $, a ~ other than ~/, backslashes, ||, &, <, >, brackets, a line break or an empty step';
    // With ; a step runs even when the cd before it failed, so each step must be safe from both folders.
    const hasCd = parts[0][0] === 'cd';
    const run = (cdWorks: boolean): string => {
      let cur = real(cwd);
      for (const [i, w] of parts.entries()) {
        if (w[0] === 'cd') {
          if (i > 0) return 'a cd after the first step';
          if (w.length !== 2 || seps[0] !== '&&') return 'a cd not followed by &&';
          // A real folder by its path: zsh reads cd -P, -q or - as the home or last folder, and a bare name may be found through CDPATH.
          if (!/^(\/|\.\/)/.test(w[1])) return 'a cd to a folder not named by its path';
          const to = resolve(cur, w[1]);
          try { if (!statSync(to).isDirectory()) return `a cd to ${said(w[1], 160)}, which is not a folder`; } catch { return `a cd to ${said(w[1], 160)}, which does not exist`; }
          if (!readable(to)) return 'a cd out of the session\'s folder and ~/Projects';
          if (cdWorks) cur = real(to);
          continue;
        }
        const why = partWhy(w, cur, cwd, roots, temp, !cdWorks);
        if (why) return why;
      }
      return '';
    };
    return run(true) || (hasCd && seps.includes(';') ? run(false) : '');
  }
  for (const k of ['file_path', 'notebook_path', 'path', 'glob', 'pattern']) {
    const v = input[k];
    if (typeof v === 'string' && (k !== 'pattern' || tool === 'Glob') && KEPT_FILES.test(v)) return 'a key or settings file';
  }
  if (tool === 'Glob') {
    const at = resolve(cwd, typeof input.path === 'string' ? input.path : '.'), pattern = typeof input.pattern === 'string' ? input.pattern : '';
    if (!pattern || /^[/~]/.test(pattern) || pattern.split('/').includes('..')) return 'a Glob pattern that leaves its folder';
    return real(at) === real(cwd) || within(cwd, at) ? '' : 'a Glob outside the session\'s folder';
  }
  if (tool === 'Grep') {
    // A search through a folder reads every file in it, key files with other names included; one named file is a read.
    const at = typeof input.path === 'string' ? resolve(cwd, input.path) : '';
    try { if (!at || !statSync(at).isFile()) return 'Grep through a folder searches every file in it'; } catch { return 'Grep on a file that does not exist'; }
    if (KEPT_FILES.test(real(at)) || (!within(cwd, at) && secretPath(at, roots))) return 'Grep on a file that looks like a key, password or settings file';
    return readable(at) ? '' : 'Grep outside the session\'s folder and ~/Projects';
  }
  const path = input.file_path ?? input.notebook_path;
  if (tool === 'Read') {
    if (typeof path !== 'string') return 'a Read with no file';
    const p = resolve(cwd, path);
    if (KEPT_FILES.test(real(p)) || (!within(cwd, p) && secretPath(p, roots))) return 'reads a file that looks like a key, password or settings file';
    return readable(p) ? '' : 'reads outside the session\'s folder and ~/Projects';
  }
  if (!['Edit', 'MultiEdit', 'Write', 'NotebookEdit'].includes(tool)) return `${tool} is not something autopilot does`;
  if (typeof path !== 'string' || !within(cwd, resolve(cwd, path))) return 'writes outside the session\'s folder';
  // Dotfiles (.ignore, .gitignore, hook and tool settings) and config change what other steps do.
  // Judged by the name it was given and by the file it leads to: CLAUDE.md is often a link to AGENTS.md.
  // Its folder with links followed, its own name as given: only the file itself may be a link.
  const at = resolve(cwd, path), rel = real(at).slice(real(cwd).length + 1), named = relative(real(cwd), join(real(dirname(at)), basename(at)));
  if ([rel, named].map((r) => r.normalize('NFKC')).some((r) => r.split(sep).some((seg) => seg.startsWith('.')) || NOT_WRITTEN.test(r))) return 'writes a dotfile or a config file other steps act on';
  // Claude's instructions under another name: a CLAUDE.md anywhere in the project that links to this file.
  const leads = instructionLinks(cwd);
  if (!leads) return 'a project too big to check for CLAUDE.md links';
  const target = fold(real(at));
  return leads.some((l) => target === l || target.startsWith(l + sep)) ? 'writes a file a CLAUDE.md links to' : '';
}

/** A path as a case-insensitive disk matches it: macOS finds docs/Future.md by docs/future.md. */
const fold = (p: string) => p.normalize('NFKC').toLowerCase();

// Folders of dependencies and build output: Claude Code reads no instructions there, and they hold most of a tree.
const NOT_WALKED = new Set(['node_modules', 'vendor', 'venv', 'target', 'dist', 'build', 'out', 'coverage', '__pycache__', 'pods', 'deriveddata']);

/** Where the links among Claude's instructions in the project lead (folded): CLAUDE.md, CLAUDE.local.md and
 *  AGENTS.md in any folder (any of them may be a link to another name, in another folder, or to a file not
 *  made yet), and every link in .claude/ (skills, hooks, rules), whose folder targets cover all below them.
 *  Null when the project is too big to walk while a card waits. Other dot folders are skipped. */
function instructionLinks(cwd: string): string[] | null {
  const found = new Set<string>(), todo: [string, boolean][] = [[cwd, false]];
  const named = (n: string) => ['claude.md', 'claude.local.md', 'agents.md'].includes(n.normalize('NFKC').toLowerCase());
  let seen = 0;
  while (todo.length) {
    const [d, kept] = todo.pop()!;
    let entries: import('node:fs').Dirent[] = [];
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { continue; }
    if ((seen += entries.length) > 50_000) return null;
    for (const e of entries) {
      const at = join(d, e.name);
      if (e.isDirectory() && !NOT_WALKED.has(fold(e.name)) && (!e.name.startsWith('.') || kept || fold(e.name) === '.claude')) todo.push([at, kept || e.name.startsWith('.')]);
      else if (e.isSymbolicLink() && (kept || named(e.name))) {
        // Followed one step by hand as well: a link to a file not made yet leads nowhere realpath can see.
        try { found.add(fold(real(resolve(d, readlinkSync(at))))); } catch { /* unreadable */ }
        found.add(fold(real(at)));
      }
    }
  }
  return [...found];
}

/** A question box's questions and the labels of their options. */
export function questionsOf(input: Record<string, unknown> = {}): { question: string; options: string[]; multiSelect?: boolean }[] {
  const qs: unknown[] = Array.isArray(input.questions) ? input.questions : [];
  return qs.slice(0, 5).map((q) => {
    const o = (q ?? {}) as { question?: unknown; options?: unknown; multiSelect?: unknown };
    const opts: unknown[] = Array.isArray(o.options) ? o.options : [];
    return {
      question: clip(String(o.question ?? ''), 900),
      options: opts.slice(0, 10).map((x) => clip(String(typeof x === 'string' ? x : (x as { label?: unknown })?.label ?? ''), 280)),
      ...(o.multiSelect === true ? { multiSelect: true } : {}),
    };
  });
}

/** The update a hook event makes, or null when it makes none. */
export function updateFor(input: HookInput, project: string, now = Date.now()): LiveUpdate | null {
  // A question box asks for permission while it is open: the dashboard can answer it.
  const asking = input.hook_event_name === 'PermissionRequest' && input.tool_name === 'AskUserQuestion';
  const state = asking ? 'question' : liveStateFor(input);
  if (!state || !input.session_id) return null;
  const u: LiveUpdate = { session: input.session_id, project, cwd: input.cwd ?? '', state, since: Math.floor(now / 1000), seq: now };
  if (state === 'waiting') u.text = lastPart(input.last_assistant_message ?? '');
  if (state === 'question') u.questions = questionsOf(input.tool_input);
  if (state === 'permission' || asking) {
    u.request = { id: randomUUID(), tool: input.tool_name ?? 'a tool', summary: asking ? '' : summarize(input.tool_name ?? '', input.tool_input) };
    // Judged where the call will run, not where the session was opened.
    if (!asking) {
      const why = autopilotWhy(input.tool_name ?? '', input.tool_input, input.ranIn ?? input.cwd, sessionTemp(input.transcript_path) ?? undefined);
      u.request.auto = !why;
      if (why) u.request.why = why.slice(0, 200);
    }
  }
  if (state === 'waiting' || state === 'permission' || state === 'question') {
    const c = cacheState(input.transcript_path);
    if (c) u.cache = c;
  }
  return u;
}

const liveDir = () => join(mcHome(), 'live');

/** Send an update from a detached process, so the hook returns at once. Each update gets its own
 *  file, so two in quick succession never overwrite each other. */
export function sendInBackground(u: LiveUpdate): void {
  mkdirSync(liveDir(), { recursive: true, mode: 0o700 });
  const file = join(liveDir(), `${u.seq}-${randomUUID().slice(0, 8)}.json`);
  writeFileSync(file, JSON.stringify(u), { mode: 0o600 });
  const mc = fileURLToPath(new URL('../bin/mc', import.meta.url));
  const child = spawn('/bin/sh', [mc, 'live-push', file], { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

/** What one send came to: the hub has it, or not; whether sending it again could help; and whether
 *  the hub is down (unreachable, or not answering as itself), so the other sends should wait too. */
export type PushOutcome = { sent: true } | { sent: false; retry: boolean; down: boolean; why: string };

/** A hub's answer to POST /live. Only its own JSON counts as taken: while the hub restarts for a
 *  deploy its address can answer with a page instead. A 4xx other than 408/429 will not change on
 *  a resend (an update it calls invalid, a token it refuses), so that one is dropped. A JSON error
 *  is about this update alone (one the database refuses, say), so the others still go. */
export function pushOutcome(status: number, type: string | null): PushOutcome {
  const ok = status >= 200 && status < 300, json = (type ?? '').includes('json');
  if (ok && json) return { sent: true };
  const permanent = status >= 400 && status < 500 && status !== 408 && status !== 429;
  return { sent: false, retry: !permanent, down: !json, why: ok ? `answered ${status} with ${type || 'no type'}, not the hub's JSON` : `hub answered ${status}` };
}

const LEFT_KEPT_MS = 86_400_000; // the hub stops showing a session silent for a day
const IN_FLIGHT_MS = 30_000; // a newer file may still be on its way with its own push
const RESENDS_PER_PUSH = 20;

/** `mc live-push <file>`: send this update, then any earlier one whose send failed, deleting each
 *  file only once the hub has it. Until 2026-11-26 every file went whether it was sent or not, so
 *  one lost send (a session's "finished" or "ended", say while the hub restarted for a deploy) left
 *  it on the page as Working for a day. The hub keeps only the newest seq per session, so a resend
 *  is harmless and only a session's newest leftover is worth sending, so one the hub keeps refusing
 *  is gone at that session's next update. With the hub down, the rest wait for the next push; each
 *  failure is one line in live-errors.log. */
export async function pushFile(file: string, post: (u: LiveUpdate) => Promise<PushOutcome>, now = Date.now()): Promise<{ sent: number; failed: number }> {
  const drop = (p: string) => rmSync(p, { force: true });
  const read = (p: string): LiveUpdate | null => {
    try { const u = JSON.parse(readFileSync(p, 'utf8')) as LiveUpdate; return u && u.session ? u : null; } catch { return null; }
  };
  const own = read(file);
  const queue: { path: string; u: LiveUpdate }[] = [];
  if (own) queue.push({ path: file, u: own });
  else drop(file);
  const best = new Map<string, { path: string; u: LiveUpdate; seq: number }>();
  let names: string[] = [];
  try { names = readdirSync(liveDir()); } catch { /* no leftovers */ }
  for (const f of names) {
    const path = join(liveDir(), f), seq = Number(f.split('-')[0]);
    if (path === file) continue;
    if (!(seq > 0) || seq < now - LEFT_KEPT_MS) { drop(path); continue; }
    if (seq > now - IN_FLIGHT_MS) continue;
    const u = read(path);
    if (!u || (own && u.session === own.session && u.seq <= own.seq)) { drop(path); continue; }
    const b = best.get(u.session);
    if (b && b.seq >= seq) { drop(path); continue; }
    if (b) drop(b.path);
    best.set(u.session, { path, u, seq });
  }
  queue.push(...[...best.values()].sort((a, b) => a.seq - b.seq).slice(-RESENDS_PER_PUSH));
  let sent = 0, failed = 0;
  for (const { path, u } of queue) {
    let r: PushOutcome;
    try { r = await post(u); } catch (e) { r = { sent: false, retry: true, down: true, why: e instanceof Error ? e.message : String(e) }; }
    if (r.sent) { sent++; drop(path); continue; }
    failed++;
    logFailure(`${new Date(now).toISOString()} ${u.session.slice(0, 8)} ${u.state} ${r.retry ? 'kept to resend' : 'dropped'}: ${r.why}`);
    if (!r.retry) drop(path);
    if (r.down) break;
  }
  return { sent, failed };
}

/** One line per failed send, so the next lost update has a reason on record. Kept small. */
function logFailure(line: string): void {
  try {
    const f = join(mcHome(), 'live-errors.log');
    appendFileSync(f, line + '\n', { mode: 0o600 });
    if (statSync(f).size > 64_000) writeFileSync(f, readFileSync(f, 'utf8').split('\n').slice(-200).join('\n'));
  } catch { /* the log helps; it never fails a push */ }
}

/** One line per permission card in requests.log, tab-separated: when it ended and when it was raised
 *  (epoch seconds), project, tool, how it ended, and whether autopilot may take it or why not, so what still waits
 *  is on record. The command itself is not kept; a reason may name a program, an option or a file in it, never a value (said). */
export function logRequest(u: LiveUpdate, end: DecisionEnd | 'stopped', out: string, now = Date.now()): void {
  if (u.state !== 'permission' || !u.request) return;
  const how = end === 'decided' ? (out.includes('"behavior":"allow"') ? 'allowed' : 'denied')
    : { answered: 'answered in Claude Code', expired: 'expired', stopped: 'stopped (Esc or the session ended)', none: 'not on the page' }[end];
  const line = [Math.floor(now / 1000), u.since, u.project, u.request.tool, how, u.request.auto ? 'autopilot may' : `waits: ${u.request.why ?? ''}`].map((x) => String(x).replace(/[\s\u0085]+/g, ' ')).join('\t');
  try {
    const f = join(mcHome(), 'requests.log');
    // Past the limit the log starts again and the last one is kept beside it: a rename, never a rewrite
    // that would drop a line another hook appends meanwhile. Two hooks renaming at once can lose the kept
    // copy; it is a record of what waited, and that is accepted.
    mkdirSync(mcHome(), { recursive: true, mode: 0o700 });
    try { if (statSync(f).size > 256_000) renameSync(f, f + '.1'); } catch { /* none yet */ }
    appendFileSync(f, line + '\n', { mode: 0o600 });
  } catch { /* a record only; it never holds up a request */ }
}

export interface DecisionCalls {
  post: (u: LiveUpdate) => Promise<boolean>;
  poll: (session: string, request: string) => Promise<{ pending: boolean; decision: 'allow' | 'deny' | null; answers?: unknown } | null>;
  /** The question box's own input, which an answer from the dashboard goes back into. */
  input?: Record<string, unknown>;
  /** True once the request was answered in Claude Code's own prompt (see watchAnswer). */
  answered?: () => boolean;
  /** Asked every round; true keeps the wait going past its usual end, up to `longest` (away mode is
   *  on: the owner answers from a phone, maybe hours later). Must not throw. */
  longer?: () => boolean;
  /** The longest wait in all, ms from the start: a minute short of when Claude Code stops the hook. */
  longest?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** How a wait ended: decided on the dashboard, answered in Claude Code's prompt, the wait ran out,
 *  or none (the hub could not be reached, or the session moved on). */
export type DecisionEnd = 'decided' | 'answered' | 'expired' | 'none';

/** The PermissionRequest hook: put the request on the dashboard, then wait for Allow or Deny there.
 *  `out` is what the hook prints: the decision, or '' to leave it to Claude Code's own prompt.
 *  The hub is asked every `everyMs` for `waitMs`; past that only while `calls.longer()` says so, and
 *  every `slowMs`: hours of waiting at a few seconds a round would be thousands of calls. */
export async function awaitDecision(u: LiveUpdate, calls: DecisionCalls, waitMs = 29 * 60_000, everyMs = 2000, slowMs = 10_000): Promise<{ out: string; end: DecisionEnd }> {
  const none = { out: '', end: 'none' as const };
  if ((u.state !== 'permission' && u.state !== 'question') || !u.request) return none;
  if (!(await calls.post(u).catch(() => false))) return none;
  const sleep = calls.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const clock = calls.now ?? Date.now;
  const start = clock(), until = start + waitMs, longest = start + Math.max(waitMs, calls.longest ?? 0);
  for (;;) {
    const t = clock();
    // Asked every round, not only at the end: the caller keeps its copy of away mode fresh this way.
    const more = calls.longer?.() ?? false;
    if (t >= until && !(more && t < longest)) break;
    await sleep(t < until ? everyMs : slowMs);
    // Claude Code does not stop this hook when its own prompt is answered (tested 2026-11-24): the
    // hook would wait until the session's turn ended, with the card still up.
    if (calls.answered?.()) return { out: '', end: 'answered' };
    const r = await calls.poll(u.session, u.request.id).catch(() => null);
    if (!r) continue; // a network blip: ask again
    if (!r.pending) return none;
    if (u.state === 'question') {
      if (r.decision === 'deny') return { out: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'Dismissed from Mission Control.' } } }), end: 'decided' };
      if (r.decision !== 'allow') continue;
      const updatedInput = answered(calls.input, r.answers);
      // Allowed without usable answers (a hub that only knows Allow): leave it to Claude Code's box.
      return updatedInput ? { out: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput } } }), end: 'decided' } : none;
    }
    if (r.decision === 'allow' || r.decision === 'deny') {
      const decision = r.decision === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: 'Denied from Mission Control.' };
      return { out: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }), end: 'decided' };
    }
  }
  // Answered in Claude Code during the last poll: say so, or the card would come back stale.
  return { out: '', end: calls.answered?.() ? 'answered' : 'expired' };
}

/** The question box's input with the dashboard's answers in it, keyed by each question's full text
 *  as Claude Code expects; null unless every question has an answer. The dashboard sends them in
 *  question order, since what it shows of a question may be cut short. */
export function answered(input: Record<string, unknown> | undefined, answers: unknown): Record<string, unknown> | null {
  const qs: unknown[] = Array.isArray(input?.questions) ? input.questions : [];
  if (!qs.length || !Array.isArray(answers) || answers.length !== qs.length) return null;
  const out: Record<string, string> = {};
  for (const [i, q] of qs.entries()) {
    const text = (q as { question?: unknown })?.question, given = answers[i];
    // Several picks of a multiSelect question come joined by ", " (Claude Code's own form); a list is joined here.
    const a = Array.isArray(given) && given.every((x) => typeof x === 'string') ? given.join(', ') : given;
    if (typeof text !== 'string' || typeof a !== 'string' || !a.trim()) return null;
    out[text] = a.trim().slice(0, 3200);
  }
  return { ...input, answers: out };
}

/** What identifies a tool call: its command, file or address, else its whole input. */
function callKey(tool: string, input: unknown): string {
  const o = (input ?? {}) as Record<string, unknown>;
  const key = tool === 'Bash' ? o.command
    : tool === 'Edit' ? [o.file_path, o.old_string]
    : ['MultiEdit', 'Write', 'Read', 'NotebookEdit'].includes(tool) ? o.file_path ?? o.notebook_path
    : tool === 'WebFetch' ? o.url
    : tool === 'WebSearch' ? o.query
    : o;
  return JSON.stringify(key ?? o);
}

/** Whether a permission request has been answered in Claude Code's own prompt. The hook is not told
 *  which tool call it is for, but the call is in the session's transcript already (same tool, same
 *  input); once the prompt is answered, allowed or denied, the call's result follows it there.
 *  Reads only what the transcript gains, from the last 512 KB on. Never throws. */
export function watchAnswer(transcript: string | undefined, tool: string, input: unknown): () => boolean {
  if (!transcript) return () => false;
  const want = callKey(tool, input);
  let offset = 0, rest = '', id: string | null = null, done = false;
  try { offset = Math.max(0, statSync(transcript).size - 512 * 1024); } catch { return () => false; }
  const check = (): boolean => {
    if (done) return true;
    try {
      const size = statSync(transcript).size;
      if (size <= offset) return false;
      const fd = openSync(transcript, 'r');
      const buf = Buffer.alloc(size - offset);
      try { readSync(fd, buf, 0, buf.length, offset); } finally { closeSync(fd); }
      offset = size;
      const lines = (rest + buf.toString('utf8')).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) {
        let e: { type?: string; message?: { content?: unknown } };
        try { e = JSON.parse(line); } catch { continue; } // the cut first line
        const blocks = Array.isArray(e.message?.content) ? (e.message!.content as Record<string, unknown>[]) : [];
        for (const b of blocks) {
          // The newest matching call is this request's: an earlier one with the same input (the
          // same command run twice) and its result do not count.
          if (e.type === 'assistant' && b.type === 'tool_use' && b.name === tool && callKey(tool, b.input) === want) { id = String(b.id); done = false; }
          if (e.type === 'user' && b.type === 'tool_result' && id && b.tool_use_id === id) done = true;
        }
      }
    } catch { /* unreadable for now: try again next time */ }
    return done;
  };
  check(); // find the call while it is fresh
  return check;
}
