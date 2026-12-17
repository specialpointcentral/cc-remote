# cc-remote

English | [简体中文](README.zh-CN.md)

**Use Claude Code on your laptop without installing or logging into it there.**

cc-remote runs Claude Code on a server you can reach over ssh, and runs every tool it calls
on your own machine. The model, your login and your subscription stay on the server. Your
code, your shell, your toolchain and your editor stay with you.

It's an [ACP](https://agentclientprotocol.com) agent, so it plugs straight into
[acpc](https://github.com/AkaraChen/acpc) in the terminal, Zed, paseo and any other ACP client. To your editor it looks exactly like Claude Code.
It can also stand in for the `claude` executable of apps that embed the Claude Agent SDK, such as
[Orca](#orca).

```
  your machine                                   server
 ┌───────────────────────────────┐   ssh    ┌─────────────────────────┐
 │ Zed / paseo / any ACP client  │          │ claude (logged in)      │
 │        ⇅                      │ ───────► │  model, prompts,        │
 │ cc-remote                     │ ◄─────── │  web search, subagents, │
 │  Read · Write · Edit · Bash   │          │  skills, its own MCP    │
 │  Glob · Grep · your MCP       │          │                         │
 └───────────────────────────────┘          └─────────────────────────┘
```

## Why

- **Your Claude login lives somewhere else.** A dev box, a work server, a machine in a
  region where Claude is available. Log in once there and use it from every computer you own.
- **Your code stays local.** Unlike ssh-ing into the server and running `claude` there, the
  files being edited and the commands being run are the ones on your machine, with your
  dependencies, your git config and your build tools.
- **Your local MCP servers come along.** The ones your editor passes and the ones in your local
  Claude Code config run on your machine, OAuth logins included.
- **Nothing to set up on the server.** No service to install and no port to open: cc-remote copies
  what it needs under `~/.cc-remote/` itself. If `ssh <your-server> claude --version` works,
  cc-remote works.
- **One binary locally, on macOS, Linux and Windows.** No `claude` install and no Claude login
  on your machine.
- **It's real Claude Code.** cc-remote is
  [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp), the ACP adapter
  for Claude Code, with one change: the `claude` it starts runs on the server. Sessions,
  permission prompts, modes, models, forks and diffs all work the way they do in
  claude-agent-acp.

## What runs where

| Runs on your machine | Runs on the server |
|---|---|
| Read, Write, Edit, NotebookEdit, Bash (PowerShell on Windows), Glob, Grep, and what Monitor watches | The model, the system prompt, the session |
| The MCP servers your ACP client brings, and those in your local Claude Code config | Web search, subagents, skills |
| Your `CLAUDE.md` files, git status, environment | The server's own settings, hooks and MCP servers |
| The command and http hooks in your local Claude Code settings | Prompt and MCP tool hooks from your settings, plugins' hooks |

## Requirements

Throughout this README, `<your-server>` stands for your server: replace it with anything `ssh`
accepts, such as a hostname, `user@host`, or a `Host` alias from `~/.ssh/config`.

Before you start, have these two in place:

- **ssh to the server works.** `ssh <your-server>` logs you in without a password prompt (use a key, and
  put ports, users and jump hosts in `~/.ssh/config`).
- **`claude` on the server is logged in.** Claude Code 2.1.268 or later, with a POSIX login shell.
  Run `claude` there once and log in, or use `cc-remote --cli auth login` after installing.

`python3` 3.6 or later on the server is optional: with it, sessions survive a dropped connection.

On your machine, cc-remote is a single binary with no dependencies; [Bun](https://bun.sh) is needed
only to build it from source. It runs on macOS, Linux and Windows; on Windows it also needs the
OpenSSH client that ships with Windows 10 and later.

## Install

On each machine you use cc-remote on (your laptop, or each project machine that runs Orca Server):

```sh
curl -fsSL https://raw.githubusercontent.com/specialpointcentral/cc-remote/main/install.sh | sh
```

The installer downloads the release binary for this machine (linux-x64, linux-arm64 or
darwin-arm64), checks it against the release's `SHA256SUMS`, puts it in
`~/.local/share/cc-remote/versions/<version>/` with `~/.local/bin/cc-remote` pointing at it, and then
runs [`cc-remote setup`](#setup). It never uses sudo and never edits your shell's startup files; if
`~/.local/bin` isn't on your PATH, it says what to add. Options after `sh -s --` go to setup, for
example `| sh -s -- --host <your-server>`; `--no-setup` skips setup, and `CC_REMOTE_VERSION=0.3.1`
installs that release. On Windows, download `cc-remote-windows-x64.exe` (or `-arm64.exe`) from the
releases page; after that, [`cc-remote update`](#update) keeps it current.

### From source

```sh
git clone https://github.com/specialpointcentral/cc-remote && cd cc-remote
bun install
bun run compile    # builds the binary for this machine into dist/cc-remote
bun link           # puts cc-remote on your PATH, in ~/.bun/bin
```

`bun run compile` picks the `build:<os>-<arch>` script for the machine you run it on. To build
every platform at once (linux-x64, linux-arm64, darwin-arm64, windows-x64, windows-arm64), run
`bun run build`; the binaries land in `dist/`. `bun run compile` stamps the binary with the
checkout it was built from, so [`cc-remote update`](#update) can build that checkout again and
install the result. The usage plugin's runtime files are embedded in the binary, so installing the
plugin later needs neither the source checkout nor a GitHub Release download.

Run `cc-remote setup`, or tell it which host to use yourself and check the connection:

```sh
mkdir -p ~/.config/cc-remote && echo <your-server> > ~/.config/cc-remote/host
cc-remote doctor
```

cc-remote looks for the host in this order: `--host`, then `$CC_REMOTE_HOST`, then
`~/.config/cc-remote/host`. The host can be anything `ssh` accepts. Ports, keys and jump hosts
go in `~/.ssh/config`.

If you need a different ssh command, set `CC_REMOTE_SSH`. It works like rsync's `RSYNC_RSH`:

```sh
export CC_REMOTE_SSH="ssh -p 2222 -i ~/.ssh/id_ed25519"
```

If the server isn't logged in yet, run `cc-remote --cli auth login`.

## Setup

`cc-remote setup` goes through everything on this machine step by step and is safe to run again.
Existing choices are retained, and Enter keeps the previously selected server:

1. **This machine:** ssh, the cc-remote install, ripgrep, your login shell, git and the hostname. For
   a missing tool it shows the exact install command and asks `[y/N]` before running it.
2. **Central server:** asks which server to use. Tab completes from `~/.ssh/config`,
   `~/.ssh/known_hosts` and earlier answers, and Up and Down browse them.
3. **Connecting:** checks that ssh logs in without a password and without ssh-agent, which Orca
   Server doesn't have. It offers to trust an unknown host key through OpenSSH's own prompt, to make
   a key for cc-remote and copy it with `ssh-copy-id` (the password goes to ssh), and to name that key
   in a managed block of `~/.ssh/config`, backed up first. A changed host key is never accepted.
4. **Checking the server:** claude's version and login, permission mode auto, `~/.cc-remote`,
   python3 (for reconnection), and sshd's limits and the account's resources. A missing, too old or logged-out claude stops setup with
   a hint: setup never installs, updates or logs in claude, and changes nothing on the server outside
   `~/.cc-remote`. Advice for the server's admin, such as sshd's `MaxSessions`, is printed, never
   applied.
5. **Saving:** the host file `~/.config/cc-remote/host`, and a marker for this machine on the server,
   which warns when two project machines have the same hostname.
6. **Orca Server on this machine**, if one runs: sets its Claude Command to
   `~/.local/bin/cc-remote claude`, offers permission mode auto for new Claude chats (Claude's only;
   other agents keep theirs), and can copy `CC_REMOTE_SSH` into Orca's Claude environment. It also
   checks the Orca version, desktop window and usage plugin, explains the plugin's access, and offers
   to install it when appropriate. Each change asks first and is read back from Orca.
7. **End to end:** runs Orca's command with `--version` the way Orca does, in Orca Server's
   environment, without ssh-agent, asking the server live.

```sh
cc-remote setup                                   # at a terminal
cc-remote setup --check                           # verify only, change nothing; exits 1 on a failure
cc-remote setup --yes --host <your-server>        # unattended, with the defaults; installs nothing
cc-remote setup --yes --install --host <your-server> --orca set
cc-remote setup --yes --orca-plugin install       # explicitly approve the bundled Orca usage plugin
```

Without a terminal, or with `--yes`, setup takes the safe answers: it writes the host file and its
own records, changes Orca's Claude Command only from Orca's default or another cc-remote path
(`--orca set` replaces any command, `--orca skip` leaves Orca alone), and changes the permission mode
only from Orca's default. It installs tools only with `--install`, through `sudo -n`. Neither
`--yes` nor `--install` approves the plugin; unattended plugin installation requires the explicit
`--orca-plugin install` flag. `--orca-plugin skip` skips the plugin and `--orca skip` skips Orca
changes. `--smoke` ends
with one tiny real prompt, which costs tokens. `cc-remote setup --help` lists every option. Messages
are in English or Chinese, following your locale or `--lang`.

Setup keeps its history and a record of every change it made, with the value it replaced, in
`~/.config/cc-remote/`.

## Update

```sh
cc-remote update --check          # the installed build and the source checkout's; changes nothing
cc-remote update                  # build the checkout, install the build and switch to it
cc-remote update --source <dir>   # build another checkout ($CC_REMOTE_SOURCE also names one)
cc-remote update --rollback       # back to the previous version
cc-remote update --release [0.3.1] # install a GitHub release instead: the latest, or that one
```

Updates come from the source checkout a binary was built from: each build's id is package.json's
version and the commit, plus a hash of uncommitted changes to what goes into the binary (`src`,
`scripts`, `package.json`, `bun.lock`, `patches`, `orca-usage-plugin`; docs and tests don't
count). `cc-remote update` runs `bun install --frozen-lockfile` and `bun run compile` in the
checkout, and nothing changes when the id is the installed one. A first update over a copied or
linked binary keeps that binary as the previous version. Every Orca chat, ACP session, `doctor`,
`setup` and `cc-remote usage` checks the checkout in the background, at most every ten minutes
(local git only; `CC_REMOTE_NO_UPDATE_CHECK=1` turns it off). When it has moved on, `doctor` and
`setup` say so and, at a terminal, ask whether to update now; the Orca usage plugin's status-bar
icon turns into a download arrow and its popover has an Update button. When the new build carries
a newer usage plugin, the update updates an installed plugin in Orca too (`cc-remote update
--orca-plugin only` does just that: it installs none that isn't and changes nothing else). When the
plugin can't follow, the update still stands and exits 3; running `cc-remote update` again retries
the plugin. `--orca-plugin skip` leaves it as it is, which setup passes on when told to skip the
plugin or Orca; `--orca-profile <dir>` names the Orca, as in setup, and setup passes on the one it
used.

An update never interrupts what's running. The new version goes into a folder of its own beside
the current one, and `~/.local/bin/cc-remote` is switched to it with an atomic rename: sessions and
Orca chats that are running keep the version they started with, and new ones get the new version.
An Orca chat moves over by itself once it has been idle for 30 seconds: no message waiting for its
answer, no background task, no prompt scheduled with CronCreate or a `/loop` wakeup (those live only
in claude's memory), no command running on this machine. It ends its claude as closing the chat
would, and Orca's next message starts the new version on the same session; a message sent in the
second or two that takes gets an answer asking to send it again. `CC_REMOTE_NO_UPDATE_SWITCH=1`
keeps chats on their version until they end.
Orca's Claude Command names `~/.local/bin/cc-remote`, so it never needs changing. Before switching,
the update runs the new binary (a release is first checked against `SHA256SUMS`) and, when a
server is configured, runs its `doctor` there, so a server whose claude is too old for the new
version stops the update (`--skip-host-check` switches anyway when the server can't be reached).
Old versions are removed once nothing runs them, and the previous one stays for `--rollback`.
cc-remote never updates itself without a yes at a terminal or a click in the plugin.

**The server's claude.** `cc-remote update --host-claude` runs `claude update` on the central server,
on the update channel its settings name (`autoUpdatesChannel`, `latest` unless set), then reads its
version again for Orca's version probe. `--host-claude --check` only says whether that channel has a
newer release. Sessions running there keep the claude they started with; new ones get the new one.
A server with a wake hook that is stopped isn't started for this: the update exits with status 75
and says to start it with a chat message first. `cc-remote usage` checks the channel at most once an
hour (off with `CC_REMOTE_NO_UPDATE_CHECK=1`), `doctor` says when there is a newer release, and the
Orca usage plugin offers a button for it.

## Viewing usage

Run `cc-remote usage` to ask the remote Claude for the limits its plan has, with their use and reset
times: the rows the server lists, under their groups in its order (a five-hour session, a weekly
limit, a weekly limit of a model such as Fable, or any other), its headline row marked. An account
without a five-hour window shows none, and a kind of limit cc-remote doesn't know yet still shows.
It also shows the latest completed cc-remote session's cumulative token
counts observed on this machine, with the observation time; this is one session, not an account-wide
total. Use `cc-remote --host <your-server> usage` to choose another server. When the query fails, it
shows the windows saved earlier, each with when it was observed, and exits with status 1.

On Orca 1.4.248 and later, [`orca-usage-plugin/`](orca-usage-plugin/) adds a separate status-bar
item for the remote Claude's headline limit: the row the server picks for a single value, such as
the five-hour session or, on a plan without one, a weekly limit. On macOS, click it to open a compact
popover with a bar for each limit the plan has, reset countdowns and the latest session's token
breakdown. The popover currently supports macOS and requires a local Swift compiler, which compiles
it once per plugin version when the plugin starts. It then runs hidden (about 15 MB), so a click only
shows it, filled in; with no values yet it shows placeholder bars until the refresh comes.
Bars are coloured by pace, as in a Claude status line: plain at or under the even pace for the time
gone in the window, orange over it, red over it by 60% of the headroom left. A limit whose window
length or reset isn't known takes the server's own grading (normal, warning, critical) instead.
When cc-remote's checkout has a newer build, or the server's claude a newer release on its channel,
the item's icon turns into a download arrow and the popover has a button for each. Clicking the status-bar
item refreshes the remote quota through `cc-remote usage`, at most once a minute; normal turns also
update the limits they report, and the plugin refreshes on its own once what it shows is 20 minutes old
(30 minutes after a failed refresh). Values older than 30 minutes or past their reset are marked
stale. The trusted worker runs as the current user, can read cc-remote's host configuration
and usage cache, and can run `cc-remote usage` to refresh the limits; its buttons run
`cc-remote update` and `cc-remote update --host-claude`. Setup explains this access and
submits the Orca approval only after your consent. It requires macOS, Orca 1.4.248 or newer and an
available Orca desktop window; missing prerequisites skip the optional plugin. Setup does not
automatically enable a disabled plugin or replace a newer installed version.

These `modelUsage` totals include subagents and other query pipeline calls; they are neither a
quota percentage nor a bill. The private local cache keeps only numbers, session identifier and
timestamps, never conversation text or remote credentials.

## Use

Once cc-remote is installed, it works with any client that speaks ACP. Add an agent whose command
is `cc-remote --host <your-server>` (or just `cc-remote`, if you wrote the host file above).

**acpc**, in the terminal. [acpc](https://github.com/AkaraChen/acpc) gives any ACP agent the
Codex terminal UI. Install it, add cc-remote as an agent, and start a session:

```sh
curl -fsSL https://raw.githubusercontent.com/AkaraChen/acpc/main/install.sh | sh
acpc add --slug cc-remote --name "Claude (remote)" cc-remote --host <your-server>
acpc -a cc-remote
```

Pass `--default` to `acpc add` to make it the agent plain `acpc` starts. In acpc, `/model` and
Shift+Tab switch Claude's models and modes, `/resume` reopens sessions, and `/agent` can move a
conversation between cc-remote and your other agents.

**Zed**, in `settings.json`:

```json
"agent_servers": {
  "Claude (remote)": { "command": "cc-remote", "args": ["--host", "<your-server>"] }
}
```

**paseo**, in `~/.paseo/config.json` under `agents.providers`:

```json
"claude-remote": {
  "extends": "acp",
  "label": "Claude (remote)",
  "command": ["cc-remote", "--host", "<your-server>"]
}
```

For paseo there is also a plugin in [`paseo-plugin/`](paseo-plugin). Install it instead of editing
the config: it adds a "Claude (remote)" provider and a settings screen for the host, the ssh
command and the executable path (Settings → Plugins → cc-remote). The "Check" button there runs
`cc-remote doctor`.

```sh
paseo plugin install github:AkaraChen/cc-remote:paseo-plugin
```

### Orca

[Orca](https://github.com/stablyai/orca) can't add ACP agents, but its Claude chats run whatever
executable its **Claude Command** names, and talk to it the way the Claude Agent SDK talks to
`claude`. `cc-remote claude` stands in for that executable: the model runs on your server, and
Read, Write, Edit, Bash, Glob and Grep run in the chat's folder on the machine where Orca Server
runs. With several project machines, each one runs Orca Server and cc-remote, and all of them share
one server with a logged-in `claude`.

On each project machine (where Orca Server runs and your files are):

1. Install cc-remote as in [Install](#install). The installer runs [`cc-remote setup`](#setup),
   which writes the host file, sets Orca's Claude Command and offers permission mode auto for new
   Claude chats. Orca Server doesn't read your shell profile, so use the host file rather than
   `$CC_REMOTE_HOST`.
2. To do it by hand instead, set Orca's Claude Command (in the Claude agent's settings) to the full
   path of cc-remote, followed by `claude`:

   ```
   /home/me/.local/bin/cc-remote claude
   ```

   `command -v cc-remote` prints the path. To pick the server here instead of in the host file,
   put `--host <your-server>` before `claude`. If you need `CC_REMOTE_SSH`, add it to the Claude
   agent's environment variables in Orca.
3. Open a new Claude chat. Approvals, tool cards and diffs look the same as with a local Claude.

Orca's default permission mode for new chats is full-access, where Bash runs on the project machine
without asking; `cc-remote setup` offers to switch Claude chats to auto, or change it in Orca's
settings. Even in full-access,
deny rules from your settings still refuse and ask rules still show a card. Orca offers "Allow for
this session" but no "always allow"; put lasting approvals in `.claude/settings.local.json`. Orca
restarts claude when you change a chat's mode or model; the chat's session approvals carry over.

Each chat's transcript is mirrored to `~/.claude/projects/` on the project machine, where Orca reads
it, so history, follow-ups and resuming a chat after Orca Server restarts work. Orca's built-in
chat plugin (inline visuals) is copied to the server, under `~/.cc-remote/plugins/`, the first time a
chat needs it. For an app that only takes a path with no arguments, a link named `claude` that
points at the cc-remote binary works like `cc-remote claude`. Keep the link off your `PATH`, so it
doesn't shadow a local `claude`.

Limits with Orca, on top of the [general ones](#limits):

- Chats always use the server's Claude login. Orca's account switching doesn't change that, so use
  Orca's system account; with a managed account, transcripts go to that account's folder, but the
  login is still the server's.
- Orca's one-off `claude -p` calls, such as naming a chat, run on the server with no tools.
- Claude in Orca's terminal panes uses the same command, and cc-remote refuses it: an interactive
  `claude` would work on the server's folder, not your project. Use Orca's chats, or acpc in the
  terminal.

The hooks in the project machine's Claude settings run on the project machine, as they would for a
local Claude, and so do Orca's agent status hooks where Orca has installed them there (see "Hooks"
under [Behavior](#behavior)).

### Commands

```
cc-remote [--host <host>]                    speak ACP on stdio (what your client runs)
cc-remote [--host <host>] doctor             check ssh and the remote claude version
cc-remote [--host <host>] --cli <args...>    run `claude <args...>` on the server
cc-remote [--host <host>] claude <args...>   stand in for `claude` under an Agent SDK app, such as Orca
cc-remote [--host <host>] usage              the remote Claude's limits and the last session's tokens
cc-remote [--host <host>] setup [--check]    set up this machine, the server and Orca; see Setup
cc-remote [--host <host>] update [--check]   build the source checkout and switch to it; see Update
cc-remote [--host <host>] update --host-claude [--check]
                                             update claude on the server; see Update
cc-remote --version | --help
```

Flags mean the same in every command. The global ones (`--host`, `-h`/`--help`, `-v`/`--version`)
go to the command after them, and no command uses them for anything else. The only short flags are
`-h`, `-v` (the version) and `-y` (no prompts). `--check` never changes anything. A choice takes
`auto` for the default and `skip` to leave a thing alone (`--orca`, `--orca-plugin`, `--ssh-key`). A
flag that also has an environment variable has it named `CC_REMOTE_<FLAG>`, and the flag wins.

## Behavior

**Permissions.** Permission requests go to your client, the same as with any ACP agent. Read, Glob
and Grep never ask. "Accept edits" approves Write, Edit and NotebookEdit inside the session's
directories, except Claude Code's protected paths (`.git`, `.claude`, shell startup files,
`.mcp.json`, …) and paths that leave the project through a symlink. In auto mode those same edits go
ahead without a round trip to the classifier; everything else is judged by Claude's auto-mode
classifier on the server, which sees the real command or file.

Your machine's settings decide about local shell commands: the `Bash(...)` rules in the managed
settings, `~/.claude/settings.json`, the project's `.claude/settings.json`, and
`.claude/settings.local.json` (at the repository root, as Claude Code keeps it). The server's
rules don't apply to them. A deny rule refuses the command before it runs, in every mode, bypass
included; an ask rule always asks, even in bypass (Orca's full-access); an allow rule approves a
plain single command in the default, accept-edits and don't-ask modes, and a narrow one in auto. A
command is split the way a shell would, so a rule also catches it behind `&&`, `|`, `$(…)` or
wrappers such as `sudo` and `env`. Removing `/`, a top-level directory, your home or the project
folder's parents (`rm`, `rmdir`) always asks, and in auto mode is refused; no rule approves it.
A relative path counts from where the shell is, also after a `cd` in the same command; after a `cd`
cc-remote can't follow (`cd "$DIR"`), every relative path counts as critical.
If one of those settings files is there but isn't valid JSON, or can't be read, its rules are
unknown: Claude Code would skip it, losing its deny rules without a word, so cc-remote instead asks
before every local shell command (and refuses them in don't-ask mode), naming the file, until it's
fixed. `cc-remote doctor` also names it.

Read-only commands run without asking in the default, accept-edits, plan and don't-ask modes, as
Claude Code's own Bash runs them: `ls`, `cat`, `head`, `tail`, `wc`, `grep`/`rg`, `find` without
`-exec`, `-delete` or `-fprint`, `git status`, `log`, `diff`, `show`, `branch` and the like, also in
a pipeline or behind `&&`, with output only to `/dev/null`, and a `cd` only into the session's
directories. The list is narrower than Claude Code's; anything else asks as before. In auto mode the
classifier judges them.

When a Bash command asks, the approval it offers is for a command prefix (such as `npm test:*`)
rather than all of Bash. PowerShell commands on Windows work the same way. A command with `;`, `&`,
`|`, redirects, `$(…)`, backticks or newlines is never approved by a prefix. "Don't ask again"
writes `Bash(<prefix>:*)` to `.claude/settings.local.json` and, as Claude Code does, adds that file
to your global git excludes the first time; if the file is tracked by git, the approval lasts for the
session only. Approvals for the session are kept with the session, in a private file under
`~/.cache/cc-remote/grants/`, so a new claude for the same session (such as the one Orca starts when
you change a chat's mode or model) still has them; a file unused for three days is removed.
Subagents can't use `isolation: worktree`, since the worktree would be on the server.

**The server's own files.** claude keeps some files on the server and has the model use them:
plan mode's plan file (`~/.claude/plans/` there), the session's folder under `~/.claude/projects/`
there (auto memory, a tool result too large for the context that claude saved to a file, subagent
transcripts), subagent memory (`~/.claude/agent-memory/`) and background tasks' output. Read,
Write, Edit and Glob open these on the server over the same ssh connection, so plan mode works as
usual: the plan is written where ExitPlanMode reads it, and the approval shows it. As in Claude
Code, writing the plan and memory files doesn't ask.

**Shell.** Bash runs in your login shell's environment, so tools set up by your profile (conda, nvm,
`module`, …) are found even when an app such as Orca starts cc-remote. With bash or zsh,
cc-remote captures that environment once and shares it between sessions, refreshing it after ten
minutes or when a startup file changes; `CC_REMOTE_SHELL_SNAPSHOT=off` runs every command as a login
shell instead. A command that times out or is stopped gets SIGTERM, and SIGKILL five seconds later.

**Monitor.** Claude's Monitor tool watches your machine. The command a watch starts runs here, the
way a Bash command does: in your login shell's environment, in the directory the shell is in. Each
line it prints reaches Claude as an event, as with Claude Code's own Monitor, and its exit ends the
watch, and stops what it left running in the background. A WebSocket watch (`ws`) is opened
here too. claude on the server still runs the tool, with
its timeout and its stop button: before it runs, cc-remote rewrites the call into a command of its
relay, `"$CC_REMOTE_PYTHON" -S "$CC_REMOTE_RELAY" monitor <token> '<the command>'`, which has your
machine run the command and passes its output back. That form is what auto mode's classifier and
claude's task list see. The command gets the same permission treatment as a Bash command: your deny
rules refuse it, also when it starts; ask rules ask; allow rules and read-only commands go ahead
without asking. A prompt shows the command Claude asked for, and its "don't ask again" adds that
command's prefix to your Bash rules. While the link is down, the output waits on your machine and
reaches Claude once it is back. A command that prints faster than the server takes its output is
paused until the server catches up. When the watch ends (its timeout, Claude or you stopping it, the
session ending), the command's whole process group is stopped. Monitor needs the relay described
under Dropped connections below. Claude Code tells Claude when a background Bash command ends, but
cc-remote's Bash can't, so its description points Claude at Monitor for that.

To keep Monitor, such a session starts the server's claude with the list of its tools
(`--tools`) rather than a deny rule for Bash: claude drops Monitor along with a denied Bash, since
Monitor goes by Bash's rules. The list is claude's built-in tools as cc-remote knows them, without
those that would act on the server; a built-in tool that a newer claude adds is left out until
cc-remote knows of it. Sessions without Monitor deny those tools as before.

**Hooks.** The hooks in your machine's Claude Code settings run on your machine, as a local Claude
Code would run them: those in the managed settings (and `managed-settings.d`), in
`~/.claude/settings.json`, in the project's `.claude/settings.json` and `.claude/settings.local.json`,
and in a `--settings` the app passes, from the sources its `--setting-sources` names.
`disableAllHooks` (also in `--settings`, as in Orca's chat titles) and the managed
`allowManagedHooksOnly` and `strictPluginOnlyCustomization` work as in Claude Code (the hooks of a
`--settings` count as not managed there). cc-remote gives claude each command and http hook as a
hook of its own, so claude runs them in parallel with its other hooks and merges their answers. A
matcher written for `Bash` or `Edit|Write` also matches the local tools, and an `if` condition such
as `Bash(git *)` or `Edit(*.ts)` is checked locally. A command hook
gets its input on stdin and runs in the shell's current directory, with `CLAUDE_PROJECT_DIR` set to
the project, in your login shell's environment as Bash is, until its `timeout` (Claude Code's
defaults: 600 seconds, 30 on UserPromptSubmit), when it gets SIGTERM and then SIGKILL. `cwd` and
`transcript_path` in its input are your machine's: the transcript is the local mirror, written up to
the moment claude calls the hook. Exit codes, JSON output, plain text as context and `onFailure`
follow Claude Code's hooks reference, so a PreToolUse hook can deny, ask about or rewrite a call, a
Stop hook can keep Claude going, and a UserPromptSubmit or SessionStart hook can add context. What a
SessionStart hook writes to `CLAUDE_ENV_FILE` runs before each local Bash command. An async hook runs
in the background, and what it leaves for Claude comes with your next prompt. A hook's `allow` doesn't
get a command past your deny rules: cc-remote's own check still denies it, and Bash refuses it again
before running it. Prompt and MCP tool hooks need the model or claude's MCP connections, so they go to
the server's claude in the settings it starts with, their matchers widened the same way. The server's
own hooks, and plugins' hooks, run on the server as before. A hook taken out of the settings, or
turned off with `disableAllHooks`, stops at once; a new one starts with the next session.

**Search.** With ripgrep installed, Glob honours your ignore files, as Grep does. Grep returns up to
250 results by default (`head_limit: 0` for all of them) and stops searching once it has enough.

**Sessions.** Each session is mirrored to `~/.claude/projects/` on your machine, in the same place
a local Claude Code would keep it. Your client can list, replay, load and fork sessions from there.
If you resume a session the server has never seen, such as a fork, cc-remote copies it to the
server first. On the server, each local directory gets its own working folder at
`~/.cc-remote/ws/<your hostname>/<local path>/`.

A fork made with the Agent SDK's `forkSession` (Orca's "branch from a message") is a copy of its
parent's records up to the branch point, each with new ids. When the server already has the
parent, cc-remote doesn't send the fork whole: it sends a plan, and the server's python3 rebuilds
the fork from its own copy of the parent's records, taking from each one what is unchanged and
what the plan carries as it is for the rest. The rebuilt transcript is kept only if every line and
the whole come out byte for byte as the one that would have been sent (under redaction, as it would
have been sent), and is put in place the way an upload is: never over a transcript the server
already has, so a fork that has gone on there is never touched. A line that doesn't come out right
(the server's parent differs there) is sent again as it is, once; whatever still doesn't add up, or
can't be tried (no parent on either side, no python3 there, a fork under 1 MiB, not a fork at all),
goes up whole as before. Each start says which it was and how much it sent, in ids, counts and
sizes only:

```
cc-remote: fork history <id>: rebuilt on the host from <parent>, 7.9 MiB sent instead of 70.8 MiB [path=rebuilt rounds=2 sent=… whole=… reused=7190]
cc-remote: fork history <id>: sending the whole transcript (70.8 MiB): the host has no transcript of the parent [path=whole rounds=1 …]
```

`CC_REMOTE_FORK_REBUILD=0` turns it off, and `CC_REMOTE_FORK_REBUILD_MIN` (bytes) changes the 1 MiB.

**Starting a session.** Before claude starts, one check on the server looks for what the session
needs: the transcript of a session being resumed, plugins the client passes, and the project's
`.claude/commands`, `.claude/skills` and `.claude/agents` (see [Limits](#limits)). Plugins come as
`--plugin-dir` or, with the SDK's `pluginDelivery: 'initialize'`, in its first request. cc-remote
then reads that request before claude starts and passes it on naming the copies on the server, so
claude itself reports whether it loaded them. When they are all
there, which is the usual case, the session starts on a single ssh channel. Otherwise cc-remote
uploads only what is missing and starts again. Nothing your client sends is lost or repeated in
between.

**Dropped connections.** A session's claude survives a dropped ssh connection. When the server has
`python3` 3.6 or later, cc-remote starts claude under a small relay it copies to `~/.cc-remote/bin/`
there (one file per version; another version's goes once it has gone unused for a week and no
running session uses it): it runs claude, keeps its output until your machine has it, and waits for cc-remote to come
back. cc-remote sends a heartbeat every 10 seconds; when the link has been silent for 45 seconds
(`CC_REMOTE_LINK_TIMEOUT`) or ssh exits, it reconnects on a connection of its own, at once and then
every few seconds, and the stream goes on where it was. Nothing your client or claude sent is lost
or repeated, so a turn in progress, a running Bash command or an open permission prompt just carries
on. The server keeps claude for 30 minutes without a connection (`CC_REMOTE_RECONNECT_GRACE`, in
seconds; `0` turns this off), then stops it. After that, or if the server restarted, the session
ends as before and the next message resumes it. Stopping cc-remote or closing the chat stops claude
on the server, and resuming a session stops any claude an earlier, lost cc-remote left running for
it. Without python3 on the server, sessions start as before and cc-remote says once that they won't
survive a dropped connection. While claude runs under the relay, the server's own files (plan file,
memory, saved tool results) go over the session's connection instead of one ssh command each.

**The server's claude.** Each session checks that the server's claude is at least the version in
[Requirements](#requirements) and refuses to start otherwise. The version is remembered for ten
minutes, so the version probes some apps make before every chat cost no ssh round trip;
`cc-remote doctor` always asks the server. Agent teams are turned off, because teammates would run
on the server without your machine's tools. cc-remote also puts that in the settings claude starts
with, so the server's own settings can't turn them on, and drops an `--agent-teams` flag.
`claude auth status`, which claude-agent-acp asks several times as each session starts, is
remembered per server for a minute; `cc-remote --cli auth login` or `logout` forgets it.

**MCP servers.** Besides the servers your client passes, cc-remote starts the ones your local
Claude Code would: user servers from `~/.claude.json`, the ones added for this directory, and the
project's `.mcp.json` servers that you have approved (in `~/.claude/settings.json`,
`.claude/settings.local.json`, or by approving them in a local `claude`). They run on your
machine and reach claude the same way as your client's. When names clash, your client's server
wins over your local config's, and either one wins over a server of the same name on the host.
A client's servers come as `--mcp-config` or, with the SDK's `mcpServersDelivery: 'initialize'`
(Orca 1.4.304 and later, for a claude of 2.1.326 or later), in its first request: cc-remote takes
them out of that request, so their commands, env and headers never reach the server, and answers
for claude that they were read. As claude would, cc-remote expands `${VAR}` and `${VAR:-default}` in
any server's config from the session's environment (Orca names its MCP token as `${ORCA_MCP_TOKEN}`). An http or sse server that needs OAuth offers an `authenticate` tool until you log in. Calling it
opens the login page in your local browser, takes the redirect on `localhost`, and then the
server's real tools appear. The tokens are kept in `~/.config/cc-remote/mcp-auth/`, separately
from Claude Code's.

**ssh.** By default all sessions share one connection (`ControlMaster`), kept open for an hour after
the last session (`CC_REMOTE_CONTROL_PERSIST`, any `ControlPersist` value). The stream is
compressed (`Compression=yes`), which helps on slow links. Every connection sends
`ServerAliveInterval=15` and gives up after five minutes of silence (`CC_REMOTE_KEEPALIVE_TIMEOUT`,
in seconds), so a short network drop doesn't end a chat and a dead link still fails instead of
hanging. Connecting gives up after 20 seconds (`ConnectTimeout=20`), so an unreachable server fails
quickly. `IPQoS=none` leaves the traffic's DSCP marking to the operating system: upstream OpenSSH
marks sessions without a terminal, like these, as bulk traffic (`cs1`), which QoS networks and
Wi-Fi put behind everything else. If an `-o` with the same name comes earlier in `CC_REMOTE_SSH`, that one is used instead.
When the server refuses another session on the shared connection (sshd's `MaxSessions`, 10 by
default), that session retries on a connection of its own. Windows' OpenSSH can't share
connections, so there each session opens its own.

Sessions under the relay notice a dead link sooner, through their own heartbeat. Reconnects use a
connection of their own (`ControlPath=none`, `ConnectTimeout=10`, `BatchMode=yes`), so a shared
connection stuck on a dead link can't hold them up. When a session's link goes silent, cc-remote also
checks the shared connection with a quick `ssh <your-server> true`; if that doesn't answer, it stops
taking new sessions (`ssh -O stop`), and new sessions open a fresh connection instead of hanging until
the keepalives give up. Version probes that start together (Orca makes two for each new chat) share
one ssh.

**Redaction.** Off by default; `cc-remote setup` asks once, and `cc-remote setup --redact on|off`
changes it. When it's on, this machine's host name (short and fully qualified), its addresses, your
user name (and with it your home folder's path) and its machine id are replaced with placeholders such as `ccr-host-1a2b3c4d`
in everything cc-remote sends to the server: claude's stream (your prompts, tool results, the
environment and `CLAUDE.md` in the prompt), the remote command, uploaded transcripts, plugins and
project files, Monitor output and the server-side file tools. JSON is filtered string by string:
field names, the protocol's own words where the protocol puts them (a message's role, a JSON-RPC
method, a hook's or a permission answer's decision), numbers and booleans stay exactly as written,
even when a name happens to be one of them. A JSON file is all data: every string in it, keys too. `cc-remote --cli` is the exception: it connects your terminal
to the server, so only the command that starts claude is filtered, not what you type or paste, and
what claude shows comes back unrestored. Whatever comes back has them restored, so the
tools run, and Orca shows, the real values, while claude on the server, its transcripts and the model
see only placeholders. `--redact-names` (or `names` in `~/.config/cc-remote/redact.json`) adds more:
internal domains (`corp.example.com` also covers its subdomains), other hosts, addresses, code
names. A placeholder is an HMAC under a key that stays in `~/.config/cc-remote/`, so it's the same in
every session and a resumed chat reads back. The working folder on the server is named with
placeholders too, the server-side ssh variables holding your address are unset for claude, and
setup names this machine's marker and ssh key after the placeholder. Time zones, timestamps and
locale are left as they are. Matching ignores case and stops at word edges; values shorter than three
characters (a two-letter user name) are left alone, and `cc-remote doctor` says which. If the
settings are on but unusable, sessions don't start. Turning it off again keeps restoring earlier
placeholders. This is a best-effort filter, not a security boundary: images and other binary data,
encoded forms (base64, URL encoding), names it wasn't given and what the model infers from the rest
pass through.

**Windows.** The shell tool is PowerShell instead of Bash, as in Claude Code on Windows. cc-remote
uses PowerShell 7 (`pwsh`) when it's on PATH, otherwise Windows PowerShell 5.1. Grep needs
[ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`) on PATH. On the server, a local directory
like `C:\Users\me\app` gets the working folder `~/.cc-remote/ws/<your hostname>/C/Users/me/app/`.

### Limits

- Of your project's `.claude/` directory, only `commands/`, `skills/` and `agents/` go to the server
  (copied into its working folder when they change; up to 1000 files, 1 MiB each, 8 MiB in all).
  Settings stay on your machine, where cc-remote applies their shell rules and runs their hooks. The
  server's user-level settings, hooks, skills and MCP servers still apply.
- Hooks on CwdChanged, FileChanged, ConfigChange, InstructionsLoaded, DirectoryAdded, WorktreeCreate
  and WorktreeRemove don't run: claude on the server never changes directory, watches and loads its
  own files, and worktrees are off. Nor do agent hooks, whose subagent would work on the server's
  files. cc-remote names what it leaves out on stderr, once per session. A new session's
  SessionStart hooks run as the first prompt is sent, since claude starts its own before it learns
  of cc-remote's: what they print reaches Claude with that prompt, and their `initialUserMessage`,
  `sessionTitle` and `watchPaths` aren't used (when claude does call them back, they run then). In a
  PostToolUse hook's input, `tool_response` is the local tool's text result rather than the built-in
  tool's structured one. An `if` condition naming a local tool (`Bash(...)`, `Edit(...)`) never
  matches on a prompt hook, which runs on the server. An `asyncRewake` hook can't wake an idle
  Claude: what it leaves waits for your next prompt. `statusMessage` isn't shown. On Windows, command
  hooks run in Git Bash, or in PowerShell without it, and `CLAUDE_ENV_FILE` isn't supported.
- File checkpoints and rewind are recorded on the server, so they can't see your local edits.
- Bridged MCP servers from your client expose their tools only, not resources or prompts.
- LSP and the worktree tools are turned off. So is Monitor on Windows, in one-off `claude -p` runs and
  with reconnection off (`CC_REMOTE_RECONNECT_GRACE=0`). On a server without python3 3.6 or later it
  refuses, saying to use Bash in the background instead. A WebSocket watch's text frame with several
  lines reaches Claude as one line, its line breaks written `\n`, and while the server is more than
  1 MiB behind, its frames are dropped, with a line saying how many. Where Monitor is on, a built-in
  tool newer than cc-remote isn't offered (see [Monitor](#behavior)).
- Redaction leaves binary data, encoded forms and unlisted names alone, and ssh keys that already
  name this machine on the server keep their comments (see [Redaction](#behavior)).
- Reconnection needs `python3` 3.6 or later on the server. What claude writes to stderr while the
  link is down is kept (up to 1 MiB) but can be lost if it was in flight when the link dropped; the
  session's stream never is. On a server whose systemd-logind kills a user's processes when their ssh
  session ends (`KillUserProcesses=yes`), claude can't outlive the connection.
- One-off `claude -p` runs (such as Orca's chat titles) and `cc-remote --cli` don't reconnect, and run
  no hooks from your machine.
- Files claude keeps on the server for itself are reached by Read, Write, Edit and Glob only; Bash
  and Grep can't see them. The server's skills and plugins aren't reached this way: a skill that
  points at a file beside it finds your machine's copy, if any. A `plansDirectory` set in the
  server's settings isn't supported.

## How it works

The Claude Agent SDK talks to `claude` over its stdin and stdout. claude-agent-acp runs the SDK on
your machine, and cc-remote starts `claude` through `ssh -T`, so that same stream crosses the
network.

The built-in file and shell tools are turned off on the server. cc-remote replaces them with
local versions that have the same names and inputs, and `claude` calls them through the SDK's tool
channel, the same way it calls any in-process MCP tool. Your client's MCP servers use that same
channel. A proxy on the stream renames the tools back to their built-in names, so your client
renders diffs and terminals as usual. It also maps the server's paths to your local ones, writes the
transcript mirror, and adds the hooks of your local settings to the SDK's `initialize` request as
callback hooks, which it answers itself by running them on your machine.

claude-agent-acp is patched in one place (`patches/`): a hook that rewrites the `query()` options
for each session.

Under Orca the SDK on the other end of the stream is Orca's, which knows nothing about cc-remote.
`cc-remote claude` adjusts claude's command line the same way the options hook does, adds the local
tools to the SDK's `initialize` request, and answers claude's requests for them itself, so they never
reach Orca. It also turns on claude's transcript mirror and writes the mirror locally. Everything
else on the stream, Orca's own tools and permission prompts included, passes through the same proxy.

## Develop

```sh
bun install
bun test
bun src/main.ts --host <your-server>     # speaks ACP on stdio
bun run compile                   # dist/cc-remote, for this machine
bun run build                     # dist/cc-remote-{linux-x64,linux-arm64,darwin-arm64,windows-x64,windows-arm64}
```

`test/e2e/` has a minimal ACP client and a fake ssh, which runs the "remote" side on this machine
under a separate `HOME`. With `FAKE_HOST_ISOLATED=1` (Linux, unprivileged user namespaces) the
fake server is a second machine as far as files go: its home, temp folder and claude's per-session
folders are private to it, while the Claude login is shared. See the headers of
`test/e2e/client.ts` and `test/e2e/fakessh`. `test/e2e/sdk.ts` stands in for an Agent SDK app such
as Orca and breaks the link in the middle of a turn (a running Bash call, an open permission prompt,
a frozen link) to show that the turn carries on; see its header.

Before adding an Orca Server build to `VERIFIED` in `src/setup/orca.ts`, check it live with
`scripts/verify-orca.sh <new-bundle> [<previous-bundle>]`, passing the orcad bundles the Orca desktop
pushed to `~/.orca-remote/` (such as `~/.orca-remote/orcad-0.1.0+<build>`). It copies each bundle,
starts orcad on a throwaway profile under `/tmp` on a free local port, sets the Claude Command to this
checkout's cc-remote on the isolated fake host, and drives a chat over Orca's RPC: local Bash and Read,
a permission prompt answered through Orca, Orca's title call, the chat carrying on after a restart
and, with a previous build, after updating from it, and a fork. It fails on any flag Orca passes that
cc-remote hasn't reviewed (`REVIEWED` in `test/live/orca.test.ts`) and ends by printing what to add
to `VERIFIED`. The chats are real claude turns on this machine's Claude login: four small ones on
Haiku, plus the chat title Orca has Claude write. It needs 1 GB of free memory and stops everything
it started, also after a failure.
The test lives in `test/live/` and plain `bun test` skips it.
