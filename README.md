# Mission Control engine

`mc`, the command behind Mission Control: one page over every project you work on with Claude Code.
What each one is, what's next, and where your hours go. Your Claude Code sessions keep a short
summary of each project and time themselves; `mc` sends both to your own page.

This repository is published from Mission Control's own one. Changes made here are overwritten.

## Install

You need Node 20 or later, git, Claude Code, and a hub for `mc` to send to: your own, run on your
Awesomate account from https://github.com/tnznw/mission-control-hub (its README has Claude Code set it
up). Nobody needs to invite you or give you a key.

```sh
git clone https://github.com/tnznw/mission-control-engine ~/mission-control-engine
cd ~/mission-control-engine && npm install

~/mission-control-engine/bin/mc init ~/mission-control --owner "Your name"
# a laptop key made on your hub's server and piped straight in (it never shows):
ssh <your hosting> 'cd ~/apps/missioncontrol-prod && PATH=/opt/cpanel/ea-nodejs22/bin:$PATH node dist/admin.js key "Your name"' \
  | ~/mission-control/bin/mc connect https://<your hub's address>

cd ~/mission-control && claude
# then say: set me up
```

"Set me up" connects Claude Code on this laptop, after showing you exactly what it will change. It
lists the projects you've worked on lately and asks which ones to include. Then it writes a short
summary of each, in your Mission Control folder, and sends them to your page. `mc open` opens the
page.

To update: `cd ~/mission-control-engine && git pull && npm install`.

Already set up a Mission Control of your own, for example from a setup prompt? Don't start a second
one: `mc init <that folder> --owner "Your name" --adopt` switches it to this engine, keeps your
project summaries where they are, and keeps what it replaces. The steps below cover it.

## Set up with Claude Code

You can hand all of it to Claude Code. Paste this into Claude Code, in any folder:

> Set me up on Mission Control. Clone https://github.com/tnznw/mission-control-engine into
> ~/mission-control-engine (git pull if it's already there), run npm install in it, then follow
> "Steps for Claude" in its README.md. My name is <your name>. My hub is https://<your hub's address>.

There is nothing to copy: Claude makes your laptop key on your hub's server and hands it straight to
`mc`, so it never goes into the chat.

### Steps for Claude

Tell the person in a line what you did after each step.

1. **Check** Node 20 or later and git.
2. **Look for an earlier Mission Control** on this laptop, and say what you find:
   - `~/.mission-control/config.json`;
   - hooks in `~/.claude/settings.json` that run some `…/bin/mc hook`;
   - `~/.claude/skills/project-summary`;
   - a Mission Control folder (often `~/Projects/mission-control`), with `PROJECT.md` files in the
     projects beside it.
3. **Make their Mission Control folder.**
   - **Nothing earlier:** `~/mission-control-engine/bin/mc init ~/mission-control --owner "<name>"`.
   - **An earlier, home-made one:** with their OK, run
     `~/mission-control-engine/bin/mc init <that folder> --owner "<name>" --adopt`. What happens:
     - its project summaries stay where they are;
     - its `CLAUDE.md`, `bin/mc` and settings are kept beside the new ones, as `*.before-engine`;
     - if it kept a time log, `<folder>/bin/mc import-events` brings the earlier hours across.

     Commands only the home-made one had (such as `mc due` or `mc send`) are gone: say so, and say
     that the page shows what's next instead. If `~/Projects/CLAUDE.md` or other notes name those
     commands, offer to update them.
4. **Connect** to their hub. Never ask for a key in the chat. If this laptop already sends to another
   hub (an earlier setup), say which, and with their OK add `--replace` to the `mc connect` below.
   - **Their own hub on Awesomate** (the usual): make the laptop key on the hub's server and pipe it
     straight into `mc connect`, which saves it without showing it. With Awesomate's SSH helper (the
     awesomate-hosting skill's `scripts/ssh-connect.sh`, which runs one command):
     `~/.claude/skills/awesomate-hosting/scripts/ssh-connect.sh 'cd ~/apps/<hub app>-prod && PATH=/opt/cpanel/ea-nodejs22/bin:$PATH node dist/admin.js key "<name>"' | <folder>/bin/mc connect https://<their hub's address>`.
     Never run the key command without the pipe: the key would land in your output. The first run
     makes them the hub's owner; on another laptop, the same line gives that laptop a key of its own.
     No hub yet? Set one up first from https://github.com/tnznw/mission-control-hub.
   - **Someone else's hub, by invite:** they open the invite link, press "Create my Mission Control"
     and copy the laptop key it shows. Then run `<folder>/bin/mc connect https://<that hub> --paste`,
     which reads it from the clipboard.
5. **Connect Claude Code.** Run `<folder>/bin/mc setup --dry-run` and say what it will change, then
   run `<folder>/bin/mc setup`. If it reports another setup's hooks or skill, ask, then run it with
   `--replace`, which keeps a copy of what it swaps out.
6. **Hand over.** Tell them to open the Mission Control folder in VS Code, or `cd` there and run
   `claude`, and say "set me up". That folder's CLAUDE.md finds their projects, writes the missing
   summaries, and sends everything to their page.
7. **Live sessions, only if they ask for them.** Tell them what it sends (see "Live sessions"
   below), then run `<folder>/bin/mc config live on` and `<folder>/bin/mc setup`. If their Claude
   Code will not let you change its hooks, ask them to run `<folder>/bin/mc setup` in a terminal.

## What it does on your laptop

- **`mc init`** makes your Mission Control folder: `CLAUDE.md` (which makes Claude your Mission
  Control agent there), `projects/` (one summary per project), and `bin/mc`. Your settings go in
  `~/.mission-control/config.json` (readable by you only).
- **`mc setup`** shows a dry run first. It adds to `~/.claude/settings.json`, after a backup:
  - hooks that time each Claude Code session and give it Mission Control's short rules;
  - leave to edit your summaries folder and to run `mc` without asking each time;
  - a link to the project-summary skill.
- **`mc discover`** reads only the start of each Claude Code transcript (`~/.claude/projects`), to
  learn which folders you work in, and git's own files under the folders you name. It writes nothing.
- **After each session** it reads the token counts Claude Code recorded in its transcripts since the
  last run. It keeps the counts only, never the conversation.

Nothing is written into your project folders unless you ask for a summary to live there.

## What it sends to your page

- **Your project summaries:** the YAML header and the short body of each `PROJECT.md`. Your
  laptop's absolute paths are dropped.
- **Session events:** a session id, the project id, the kind (start, prompt, stop, end), a time,
  and the folder.
- **Token counts per Claude response:** the message id, the model, the counts, and the session.
  These are numbers only, never the conversation.
- **Anything a session reports with `mc report`.**
- **Only with live sessions on:** each open session's state, Claude's last message while it waits
  for you, what a permission request wants to run, a question box's questions, and the session's
  folder. See "Live sessions".

Hours are worked out on the page from the session events: the gaps between events, each capped at
15 minutes.

## Live sessions (optional)

Your page can show which Claude Code sessions are waiting for you, and let you answer their
permission requests from there, from your phone too:

- **Waiting for you:** the end of Claude's last message, and for how long.
- **Needs permission:** what Claude wants to run, with **Allow** and **Deny**. Claude Code shows its
  own prompt as well; whichever you answer first wins.
- **Asking you:** a question box's question and options.
- **Open in VS Code** brings the project's window forward. The session is one of its Claude tabs.

Claude Code takes a reply sent back through a hook as a background event, never as your own
answer, so a reply typed on the page goes as a **message** instead: the relay below.

**The relay: sending a message to a project's session.** Your page can send a message to a
project (a blocked worker's "Send to …" button, or a reply on a waiting session's card). A
watcher started at each Stop (`bin/mc-inbox-wait`, a background hook that may wake its session)
waits for messages until the session's next Stop. Once a minute this laptop fetches the messages
no session has claimed, and claims each on your page for a session whose watcher is running: the
one the message names, else the project's most recent, in any Claude sign-in on the laptop. Only
one claim wins, on any laptop. The watcher wakes the session with it within about 15 seconds, and
the session does it as it does an inbox message, then closes it with `mc done <id> "<what it
did>"`. Your page shows each message as sent, with a session, and done with that reply. One no
session can take yet waits for a session of the project to stop, or for its next session, which
claims it at its start. A message is never taken from a session that saw it; one put for a
session whose watcher stopped before taking it is given back. One named for a session that has
ended stays with it: withdraw it on the page and send it again. A watcher
stops when its session ends, at its next Stop, or after 12 hours.

It is off unless you switch it on, because it sends Claude's messages off your laptop. Your page
keeps each one only while the session waits on it, and forgets a session three days after it
was last heard from. To switch it on:

```sh
~/mission-control/bin/mc config live on
~/mission-control/bin/mc setup     # adds four hooks; shows them first with --dry-run
```

The hooks: a permission request waits up to 30 minutes for your answer on the page (while away mode
is on, until it ends, up to 12 hours), and a question box is followed while it is open. Set up before
December 2026? Run `mc setup` again to give the hook its 12 hours. Every other update is sent in the background, so no session waits
on the network for it. `mc config live off` stops it.

## Commands

```
mc init <folder> --owner "Name"   make your Mission Control folder (--adopt: switch an earlier one over)
mc import-events [file]           bring an earlier setup's time log across
mc connect <address> [--paste]    connect this laptop with its key (piped in, or --paste from the clipboard; never shown)
mc setup [--dry-run] [--replace]  connect Claude Code on this laptop
mc discover                       projects worked on lately, and which have a summary
mc scan                           check every summary
mc push                           send every summary
mc open                           open your page
mc report flag|question|note "…"  put something under "Needs you" on your page
mc config [key value]             show or change settings (never shows your key); live on|off
mc account [list | name <id> <name>]   the Claude account signed in; every one seen here; name one
mc usage --since YYYY-MM-DD       also count AI use from before Mission Control, once
mc usage --since YYYY-MM-DD --again   send subagents' AI use from that day on once more (rows sent before they carried the subagent mark)
mc progress < file.json           where every project stands, from one status feeder
mc limits [--push] [--json]       each account's usage limits (session, weekly, per model); --json for a script
mc workers [--push]               background workers (claude --bg) running now, and the queue
mc worker list | start | move    put background workers onto the subscription with room, past the rails
mc heartbeat [--dry-run]          is every project moving: one note and flags for what has stopped
mc answers [--apply]              answers given on your page to a feeder's questions
mc digests [--since YYYY-MM-DD]   what each session was asked and answered, for your page's summaries
mc relays                         hand messages sent from your page to the sessions waiting for them
```

**Several people on one laptop.** Each person signs in to Claude Code with their own account. Every
session is counted toward the account signed in at the time, so your page splits hours and AI spend
by account. `mc account list` shows the accounts seen on this laptop with their emails (those stay
here); `mc account name <id> "Sam"` gives one the name your page shows.
`mc limits --json` prints every account's windows for a script (one that picks the subscription
with the most room for the next worker): `{"accounts": [{"id", "label", "plan", "at", "windows":
[{"kind", "label", "percent", "resetsAt", "active"}]}], "missed": [{"dir", "why"}]}`. `id` is the
account's short hash, `label` the name you gave it with `mc account name` (null without one), `percent`
0 to 100 and `resetsAt` epoch seconds (null: not started). `missed[].dir` is each sign-in folder that gave
no reading, as a path (`~/...`), and `why` the reason. It has no email, account uuid or token. While
another `mc limits` is reading, it waits for it, as long as that reading may take (20 seconds a
sign-in folder, and 10 more; `MC_LIMITS_WAIT=<seconds>` sets another wait, and empty counts as unset;
an answer to the page's Refresh waits the same way). Exit 1 with nothing on
stdout means that reading did not finish in time: try again. With `--push`, it exits 1 when nothing
reached the hub (no hub, nothing read, or the hub refused it), the figures still printed.

**Starting and moving workers.** With several Claude subscriptions signed in (`mc config accounts`),
`mc worker list` shows each one's session and weekly use, the workers on it, and whether a worker may
go there. `mc worker start <name> --cwd <folder> [--to <subscription>]` starts `claude --bg` under that
subscription's sign-in; `mc worker move <name> [--to <subscription>]` stops a running worker by its id
under its own sign-in, then starts it again under the same name, in the same folder, on another. With
no `--to`, it goes where the weekly window has the most room, less two points for each worker already
there. The rails: never onto a subscription reserved for you (`mc config reserve "<name:name>"`, by the
name given with `mc account name`, the account id or the folder name; `mc limits --json` marks it
`"reserved": true`), nor one at 90% or more of a window that stops every model (session or weekly), nor
one without a reading from the last 15 minutes; at most 3 workers on one subscription (4 while its weekly window is under 60% used, and 6 in the last 24 hours before its week resets with room left, when it also takes new workers first, as its room is lost at the reset) and 12 in all (`mc config account-workers "<subscription or gateway>=<n>"` gives one its own limit, `mc config worker-total <n>` changes the total; the 90% ceiling stays, and so does a gateway's month cap: with the cap kept here its workers are stopped at the next drive pass after 100%, so more workers on a gateway can run further past a small cap in those ten minutes); one
worker per name. A worker held on a person's answer (a question or a permission prompt) with no new line in its
transcript or a subagent's for an hour no longer takes one of its subscription's places, so another can start there while it waits, and
`mc worker list` shows it as `[held: not counted]`. It keeps its session and still counts in the total and in the
drive's free slots, as its process runs. When it is answered it goes on where it is, so a subscription can run over
its limit until one of its workers ends; no new worker starts there while it is over. Not left out: a gateway's
worker (its limit bounds the spend rate), and one blocked by a usage limit or an API error (no answer clears those). A refusal exits 2 and says why; `--dry-run` says what it would do. The prompt is
`--prompt-file`, or the worker's brief: `mc config worker-brief "<path with {name}>"`. A worker with no
brief is never moved. `mc config worker-note "<text>"` goes before the brief on a move, so the new
session knows it carries on the same work. `mc config worker-args '<JSON list>'` holds the options every
worker gets (e.g. `["--permission-mode", "auto", "--model", "sonnet"]`), and `mc config worker-skip
<file>` names workers another session owns (one a line, `prefix*` for a family), which are never moved.
Each start and move goes in `~/.mission-control/worker-moves.jsonl` and to your page as a note from the
worker's project, and the workers board is sent straight after it (with `mc config workers on`), so the page
shows the worker on its new subscription within seconds. A worker moved on your page (dragged onto another subscription, or its Move list) is
moved by `mc asks`, which runs every minute while limits are on. The laptop that runs the worker takes the
move (so another laptop of yours never answers for it), runs it through `mc worker move` and its rails, one
move a minute, and the outcome (moved, or refused and why) goes back to the page; it waits in
`~/.mission-control/move-outcomes/` until the hub has it. A move that finds another start or move running,
or a limits reading under way (`mc worker` exits 3), is tried again the next minute.
A quiet worker's Restart button on the page goes the same way, run as `mc worker nudge`: stopped and resumed
in its own session with a message to take its next step. It is refused for a worker that is not idle, one
waiting on an answer, one on the skip list, and one on a reserved subscription, a gateway or a window at 90%. Workers are matched by
name, so give workers on different laptops different names. `mc limits --push` tells the page which
subscriptions are reserved, so it never offers one as room.

A worker waiting on an answer (held at a prompt, or ended on a question) is neither moved nor nudged, as
either would lose what it asked. `mc worker answer <name> --message-file <file> --seen <epoch seconds>` is
for when you have the answer: the worker is stopped and resumed in its own session with the file's text as
its next message, told that the prompt it had open is closed and that what it ran in the background stopped
with it. The text must carry all it needs, since the prompt goes with the stop. `--seen` is when you read
what it waits on: a worker that has written since is refused, so an answer never lands on a later prompt.
The message says a session passed the answer on, so the worker checks it where its rules keep your
decisions. It stays on its subscription or gateway; when that one is reserved, at 90% of a window, or a
gateway that spent its cap, `--to` or the rails choose another among those that hold the session
(subscriptions that share a `projects` folder do). If the resume fails, the flag carries the session and
how to resume it by hand.

A reply you type on the page to such a worker's session reaches it the same way. A held worker runs no
watcher for the relay to wake, so `mc relays` passes the reply to `mc worker answer <name> --message <id>`,
which reads it from the hub itself (only a reply typed on the page, never a message a tool sent), claims it
for the worker's session, and resumes the worker with it as your own word. One that cannot be given yet (no
room, no fresh usage reading) is tried again for a day: the next minute, then every ten minutes once a flag
has told you why (each reason once). One refused for good (the worker has written since you sent it, or it is
on the skip list; exit 4) is flagged and not tried again: withdraw it and reply to what the worker says now.
A reply that could not be delivered goes back to waiting under Sent. The answers run in a pass of their own
(`mc relays --answers`, started detached), so the minute's relay stays quick.

**Pay-per-token workers through a gateway.** `mc config gateway add <name> <url> <KEY_VARIABLE> <model> <cap>
"<job>:<prefix*>"` adds a worker profile that runs Claude Code through a gateway (OpenRouter) on another model,
billed per token: e.g. `mc config gateway add glm https://openrouter.ai/api OPENROUTER_API_KEY z-ai/glm-5.3 200
"docs-*:tests-*"`. Only the key's variable name is kept; the key is read at start from the environment or
`~/.config/api-keys.env` and is never printed. Each gateway has its own Claude Code folder,
`~/.mission-control/gateways/<name>`: run `CLAUDE_CONFIG_DIR=~/.mission-control/gateways/<name> mc setup` once,
so its workers are timed and shown like any other. `mc limits` reads each gateway's spend this month from
OpenRouter and shows it as a reading, "US$12.50 of US$200", which your page draws as a card. A gateway is
never picked for a worker while a subscription has room, nor without `--paid` (or `--to <name>`, or a drag on
your page, and the drive's queue starts, which may overflow onto a gateway once every subscription is full); it
takes only the workers its jobs name (each a name with `*` for any run of characters, e.g. `"*docs*:*test*:tidy-*"`), and none once its month's spend reaches the cap. Workers
already running when it reaches the cap keep going until they finish: your page marks the gateway out and asks
for them to be moved. Set the same cap (or less) as a hard limit on the key at OpenRouter: a gateway takes no worker until it is set, since only the provider's limit stops spend that is already running. Or keep the cap here with `mc config gateway-cap here`: then no gateway needs a provider limit, no new worker starts on one from 90% of its month's cap, and every drive pass (`mc drive`, every ten minutes) stops all of a gateway's workers, busy or not, once its spend reaches the cap, with a flag on your page (`mc worker stop <name> --cap`). The cap check runs first in every `mc drive` (the cap is kept here only while the drive is on, so a pass runs every ten minutes), on its own: without waiting on another pass, from each gateway folder's own listing and its spend read just then; no reading counts as at the cap. Each stop is flagged on your page; a gateway whose workers can't be listed, or a worker that won't stop, is flagged once in six hours. The launchd job reads the key from the key file only (it has no shell environment). While the cap is kept here, `mc drive --uninstall` is refused, and `mc config gateway-cap provider` is refused while a gateway runs workers. Use a key
made for workers alone (its variable's name must include OPENROUTER): a gateway's worker runs with it in its
environment, so it, and anything it starts, can read and use it; Claude Code's background daemon for that folder
keeps it too, so after changing a gateway's key or model, stop that daemon. A gateway can't be
removed while it runs workers, and its name can't be one a subscription already has. `mc config gateway remove <name>` takes it away.
`mc limits --push` also sends each sign-in folder (or gateway) that gave no reading, by its folder name, and
why, so your page can say a sign-in needs you.

**The drive: work keeps moving without you.** `mc drive --install` adds a launchd job that runs `mc drive`
every ten minutes while the Mac is awake (the hooks run it too; one pass at a time). Each pass, all through
`mc worker start` and its rails:
- a background worker that finished its turn (idle, not waiting on a question) and has been quiet 20 minutes is
  nudged: stopped and resumed in its own session with a message to take its next step that doesn't need you,
  parking what does (at most hourly, four times a day; not one on a subscription at 90% of a window, which is
  the rotator's to move, nor one on the skip list);
- a background worker Claude Code itself marks done, quiet 15 minutes, is stopped to free its slot (`mc worker stop
  <name> --finished`), whoever started it; one marked blocked waits on an answer and is left alone;
- free slots are filled from the planned queue a status feeder publishes (`mc workers --extras`): an item
  marked planned, held by nobody, with no worker on it, and with a plan at `mc config drive-plans
  "<path with {slug}>"`, worked in its project's folder (else `mc config drive-repo <folder>`), two a pass;
- then, with a slot still free, one active project with a next task, a folder, no session at work in it and
  none started for it in the last day gets a worker on that task (`--plain`: no orchestrator agent), with a
  brief that keeps it inside the project's own rules and away from anything outward-facing.
`mc config priority "<project:project>"` puts projects first: each gets workers before the queue, up to two
(`mc config priority-workers "<project>=<n>"` for more). Briefs prepared for one, in
`~/.mission-control/briefs/prepared/<project>/<worker name>.md` (a `.plain` file beside one: no orchestrator agent),
start first, each its own worker; a brief whose worker ended is not started again until the file changes.
Briefs it writes are kept in `~/.mission-control/briefs/` (so `mc worker move` can carry them over), its state in
`~/.mission-control/drive-state.json`, and each pass that did something sends one note to your page.
`mc drive --dry-run` says what a pass would do; `mc drive --uninstall` stops it. Every session's rules also say
not to stop on one blocker: raise it with `mc report question` and carry on with the rest.

**The drive's brain.** `mc config brain on` (and `mc config brain-model <model>`, sonnet unless set) adds a model to
each pass. It reads the workers that finished a turn, have been quiet 10 minutes and were left alone by the rules
above, including ones Claude Code marks blocked (it says blocked after an API error or a usage limit too). For each,
from the end of its last message, its subscription's windows and your priority projects, it picks one action:
resume it with a message of its own (an error, a limit since reset, a next step it can take alone), stop it (its
work is finished or handed to a successor, so its slot goes to queued work; only a worker the drive started), flag it on your page (it needs you
and has waited two hours), or leave it. It never resumes a worker to answer a question meant for you or to approve
a release, merge, production push or payment. Its actions go through `mc worker nudge` and `mc worker stop` with
`--by brain`, so their rails still decide (a subscription at 90%, a reserved one, a gateway, the skip list); at
most four a pass, a worker resumed at most three times a day and 45 minutes apart, and flagged at most every six
hours. It thinks on the subscription with the most room (never a reserved one, a gateway, or one at 90%), with no
tools and outside your hooks, and logs every decision to `~/.mission-control/brain.jsonl`. Lessons it should
follow go in `~/.mission-control/brain-lessons.md`, which it reads each pass. It also learns: half an hour after each
decision the drive notes what became of the worker (working, stopped again the same way, restarted after a stop,
still quiet) in `~/.mission-control/brain-outcomes.jsonl`, and once a day, with three outcomes or more, a model
rewrites a list of at most ten learned lessons from them into `~/.mission-control/brain-learned.md` and posts them
to your page. The brain follows those after the rules and your own lessons, which win; you can edit or delete the
file. A lesson may only make it more careful or better aimed, and the rails above decide either way. A worker it read and did not act on
is not read again until it writes or two hours pass. `mc drive --dry-run` makes the model call too (it shows what
the brain would decide), so it uses a little of that subscription and can take up to three minutes. Prepared priority briefs, like queue
items, may start on a gateway (`--paid`) when no subscription has room.

**The heartbeat.** `mc config heartbeat on` checks every 30 minutes (from the hooks) whether each project
is moving: each active project's commits and merged pull requests on its GitHub repos (through `gh`), or,
for a project with no repo online, its own folder's git history; when its summary's `next` last changed;
and every live Claude Code session's last message. It sends one note to your page (to the project
`mc config heartbeat-home <id>` names, `mission-control` unless set) and one flag per condition, at most
every 6 hours: sessions quiet 90 minutes or more with nothing handed in since (no summary update, and no file
in `mc config heartbeat-handoffs "<glob with {name}>"`), sessions silent over a day still listed live, and
active projects that moved this week but not for a day (weekdays). Projects quiet over a week are counted in
the note as dormant. Between 22:00 and 08:00 in your zone it sends nothing, except a flag for a scheduled job
that is down: `mc config heartbeat-jobs "label=process pattern; label=pattern"` (checked with `pgrep -f`). The
latest picture is in `~/.mission-control/heartbeat.md`, and goes to the hub for its "Moving today".
`mc heartbeat --dry-run` prints it and sends nothing.

**Background workers.** `mc config workers on` sends the Claude Code sessions started with
`claude --bg` to your page every two minutes: each one's status, how long it has run, its API cost and
responses in the last ten minutes, when it last answered, what a waiting one waits for as Claude Code says it ("permission
prompt", perhaps a background subagent's still open after its card on your page expired, or "input needed"; a hub page shows it once its hub takes the field, and a worker held so is never moved or nudged), and the Claude subscription it runs on (the
account signed in to its sign-in folder, the id `mc limits` gives that account; with several folders,
the folder whose transcripts hold the session, and none when that cannot be told (looked for again
after 30 minutes); kept while it runs;
a subagent worker runs on its session's). A status feeder can add which
workstream each worker builds (a worker named `<slug>` or `<slug>-<n>` belongs to workstream
`<slug>`), its steps, the work waiting for a slot and the number of slots:
`mc workers --extras < file.json` with `{"slots": 8, "streams": [{"slug", "name", "project", "stage",
"done", "open", "total", "next"}], "queue": [{"name", "slug", "project", "waiting", "planned"}]}`, where `waiting` is
`me`, someone named, or left out when nobody is holding it up (longer values are cut to what the
hub takes). `planned` is true when the item's plan exists, so a worker can start on it, and false
when it needs a plan first; a hub page that reads it counts only planned items as ready. Left out,
it is not known, and the item counts as ready as before. `mc config feed
"<command>"` runs a feeder every ten minutes. Workers an orchestrating session runs as its own background subagents (the
Agent tool) count too: `mc config worker-subagents '<glob>:<glob>'` names their `subagents` folders
(`*` within a folder name) and `mc config worker-type <agent type>` the agent type they run as (`'*'`
for any type, so every background agent a session starts counts). Each
background subagent of that type is a worker while its session is alive, it has not ended on a final
reply, and its transcript grew in the last 15 minutes (or, inside one tool call such as a CI watch, in
the last 3 hours). It is named by its slug when the description reads `<slug> worker` (`site-b3 worker`
is `site-b3`), else by the description.

**Answering from your page.** A feeder's progress can carry the questions its sessions are waiting
on, each with an `id`, its `text`, any `options` and a short `context`. Your page lists them with
their options and a box for your own words. `mc config answer '["python3", "/path/feeder.py",
"answer", "--", "{id}", "{answer}"]'` tells this laptop how to hand an answer back (the `--` keeps an
answer starting with a dash from reading as an option): every minute the hooks fetch new answers and
run that command with `{id}` and `{answer}` filled in, each only as an argument of its own (so an answer
is always one argument), never through a shell.
Exit 0 is handed over, another exit or running out of time refused (shown on the page, which then
takes a new answer); a command that could not start is tried again. A session blocked waiting on its question fires no hooks, so
a feeder's own wait should run `mc answers --apply` too (tracker.py ask --wait does, every minute).

**Summaries.** `mc config digests on` sends each session's prompts and Claude's last reply each
turn, trimmed and with keys, tokens and passwords taken out, to your hub every ten minutes while it
works and at its end. A hub that writes summaries (a sentence or a paragraph about a day, a project
or a session, read aloud on the page) works from these. The first run reads the last two weeks;
`mc digests --since <date>` reads further back.

**Usage limits.** `mc config limits on` sends each account's session, weekly and per-model limits to
your page, the figures the Claude panel shows, every five minutes while you work. Mission Control asks
Claude Code for them (no tokens are spent), once for each sign-in folder in `mc config accounts`
(quote it: `mc config accounts 'default:~/.claude-profiles/*'`):
`default` is Claude Code's own sign-in, and `~/.claude-profiles/*` is every folder in it that has one
(one per account, each set with CLAUDE_CONFIG_DIR). Only the account's short id, its plan name (such
as team) and the figures leave the laptop. The Refresh button on your page asks this laptop to read them again: the hooks
check for it at most once a minute, when a Claude Code session here does something.
On macOS, each reading also says which account VS Code's Claude panel is set to (the CLAUDE_CONFIG_DIR in
VS Code's user settings for the Claude extension, or the main sign-in): your page marks that one
"signed in now". Without it, the page falls back to the account of the last session that did
anything, which a background agent or another window can move.

**Progress.** A status feeder (a project tracker, a script over your plans) sends `mc progress` the
whole list each time: `{"projects": [{"project": "<id>", "stage": "build", "percent": 40, "next":
"…", "waiting": "me", "questions": [{"text": "…", "asked": <epoch>}], "workstreams": [{"name":
"…", "stage": "Build", "done": 4, "open": 1, "total": 11}], "asOf": <epoch>}]}`. A project left out
loses its progress, so use one feeder per person. `mc which <dir...>` maps folders to project ids.

## Uninstall

Restore `~/.claude/settings.json.bak-mission-control` (or remove the `bin/mc hook` entries and the
project-summary skill link), then delete `~/.mission-control`, your Mission Control folder, and
this one. On your page you can revoke the laptop's key.

The summary format is in [docs/PROJECT-FORMAT.md](docs/PROJECT-FORMAT.md).
