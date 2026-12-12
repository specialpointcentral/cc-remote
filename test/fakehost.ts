import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cacheDir } from "../src/version";

/**
 * The environment for a cc-remote run with a home of its own here, so its caches stay in it: macOS
 * keeps them in ~/Library/Caches whatever XDG_CACHE_HOME says, so a run with the user's home would
 * read and write the user's. `cache` is cc-remote's cache folder there.
 */
export function ownHome(home: string) {
  const env = { HOME: home, XDG_CACHE_HOME: join(home, ".cache") };
  return { env, cache: cacheDir(env) };
}

/** How the fake claude prints the settings every launch adds, after the caller's arguments: agent teams off. */
export const TEAMS_OFF = ' [--settings] [{"env":{"CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS":"0"}}]';

/**
 * A host on this machine: an `ssh` that logs its arguments, drops the options and the host, and
 * runs the command with sh under a separate HOME, and a `claude` there that prints its arguments
 * and then echoes its stdin. Environment knobs, read by the fake ssh at each run:
 *
 * - FAKE_REFUSE_SHARED: refuse a session on a shared connection, as a master at sshd's MaxSessions;
 * - FAKE_NOISE: print a line on stdout and one on stderr before the command, as a chatty login shell;
 * - FAKE_CLAUDE_VERSION: what claude --version prints, until a `claude update` sets another;
 * - FAKE_CLAUDE_UPDATE: `claude update` updates to this version (kept in the host's home), or with
 *   `fail` fails as a download that broke off;
 * - FAKE_MASTER=up|stale: a shared connection is there for `ssh -O check` (else none), and when
 *   stale it never runs `true`;
 * - FAKE_SSH_DOWN: every connection that names ControlPath=none fails, as with no network;
 * - FAKE_SSH_SLOW: seconds a connection that names ControlPath=none takes to come up, as a
 *   handshake over a slow link;
 * - FAKE_CLAUDE_MONITOR: claude runs a line `MONITOR <token>` as its Monitor tool would run a
 *   command cc-remote rewrote (monitor.ts), and prints `monitor exit <status>` after it.
 * - FAKE_CLAUDE_TEE: a file where claude also writes its arguments and stdin, as it received them.
 * - FAKE_SSH_STDIN: a path prefix; each run's stdin, as the host got it, is also kept in
 *   `<prefix>.<pid>`, for what went over the wire.
 * - FAKE_HOST_STOPPED: a path; while that file exists the host is off, as a stopped cloud
 *   machine: every connection times out (exit 255). A fake wake hook removes it.
 * - FAKE_CLAUDE_STREAM: a log file; claude speaks stream-json as the real one does for an SDK
 *   (test/fake-claude-stream.py): it answers the handshake and setters, and runs each user message
 *   once, answering `ran: <text>`; the log gets a line for its start, each request and each message.
 *
 * And for setup's checks, all off unless set:
 *
 * - FAKE_SSH_FAIL=hostkey|changed|denied|dns|timeout|refused: fail the connection as ssh does,
 *   with its message and exit 255. An unknown host key is learned (into $FAKE_SSH_LOG.known) by a
 *   run with StrictHostKeyChecking=accept-new or ask; a denied login passes once the host's
 *   ~/.ssh/authorized_keys has a key in it, as after ssh-copy-id;
 * - FAKE_AGENTLESS_DENY: deny the login without SSH_AUTH_SOCK until authorized_keys has a key;
 * - FAKE_AUTH_STATUS=in|out|apikey: what claude auth status --json prints (out exits 1);
 * - FAKE_HELP=auto|noauto: claude --help with or without permission mode "auto";
 * - FAKE_HOST_PATH, FAKE_LOGIN_SHELL: the remote command's PATH and SHELL.
 */
export function fakeHost(dir: string) {
  const home = join(dir, "host-home");
  const log = join(dir, "ssh.log");
  const ssh = join(dir, "bin", "ssh");
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  writeFileSync(ssh, String.raw`#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_SSH_LOG"
all="$*"
case "$*" in *ControlMaster=no*) shared=;; *ControlMaster=auto*) shared=1;; *) shared=;; esac
case " $* " in *" -O "*) [ -n "$FAKE_MASTER" ] && exit 0; echo "Control socket connect: No such file or directory" >&2; exit 255;; esac
if [ -n "$FAKE_HOST_STOPPED" ] && [ -e "$FAKE_HOST_STOPPED" ]; then echo "ssh: connect to host box port 22: Operation timed out" >&2; exit 255; fi
case "$*" in *ControlPath=none*)
  if [ -n "$FAKE_SSH_DOWN" ]; then echo "ssh: connect to host box port 22: Network is unreachable" >&2; exit 255; fi
  [ -z "$FAKE_SSH_SLOW" ] || sleep "$FAKE_SSH_SLOW";;
esac
while [ $# -gt 1 ]; do
  case "$1" in -o|-p|-i) shift 2;; -*) shift;; *) shift; break;; esac
done
if [ "$FAKE_MASTER" = stale ] && [ "$1" = true ]; then exec sleep 60; fi
keys="$FAKE_HOST_HOME/.ssh/authorized_keys"
case "$FAKE_SSH_FAIL" in
  hostkey)
    case "$all" in *StrictHostKeyChecking=accept-new*|*StrictHostKeyChecking=ask*) : > "$FAKE_SSH_LOG.known";; esac
    if [ ! -e "$FAKE_SSH_LOG.known" ]; then
      echo "No ED25519 host key is known for central and you have requested strict checking." >&2
      echo "Host key verification failed." >&2
      exit 255
    fi;;
  changed) printf '%s\n' "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@" "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @" "Host key verification failed." >&2; exit 255;;
  denied) [ -s "$keys" ] || { echo "me@central: Permission denied (publickey)." >&2; exit 255; };;
  dns) echo "ssh: Could not resolve hostname centrl: Name or service not known" >&2; exit 255;;
  timeout) echo "ssh: connect to host central port 22: Connection timed out" >&2; exit 255;;
  refused) echo "ssh: connect to host central port 22: Connection refused" >&2; exit 255;;
esac
if [ -n "$FAKE_AGENTLESS_DENY" ] && [ -z "$SSH_AUTH_SOCK" ] && [ ! -s "$keys" ]; then
  echo "me@central: Permission denied (publickey)." >&2
  exit 255
fi
if [ -n "$FAKE_REFUSE_SHARED" ] && [ -n "$shared" ]; then
  echo "mux_client_request_session: session request failed: Session open refused by peer" >&2
  exit 255
fi
if [ -n "$FAKE_NOISE" ]; then echo "welcome to the host"; echo "a login warning" >&2; fi
export HOME="$FAKE_HOST_HOME"
[ -z "$FAKE_HOST_PATH" ] || export PATH="$FAKE_HOST_PATH"
[ -z "$FAKE_LOGIN_SHELL" ] || export SHELL="$FAKE_LOGIN_SHELL"
if [ -n "$FAKE_HOST_CONFIG" ]; then export CLAUDE_CONFIG_DIR="$FAKE_HOST_CONFIG"; else unset CLAUDE_CONFIG_DIR; fi
if [ -n "$FAKE_SSH_STDIN" ]; then
  # Only the channels cc-remote ends the stdin of (an upload, a rebuild): a start's stays open for claude.
  case "$1" in *.upload-v1.*)
    tee "$FAKE_SSH_STDIN.$$" | sh -c "$1"
    exit $?;;
  esac
fi
exec sh -c "$1"
`);
  chmodSync(ssh, 0o755);
  const claude = join(home, ".local", "bin", "claude");
  writeFileSync(claude, String.raw`#!/bin/sh
case "$1" in --version|-v) v=$(cat "$HOME/.fake-claude-version" 2>/dev/null); echo "${"$"}{v:-${"$"}{FAKE_CLAUDE_VERSION:-2.1.323}} (Claude Code)"; exit 0;; esac
if [ "$1" = update ] && [ -n "$FAKE_CLAUDE_UPDATE" ]; then
  [ "$FAKE_CLAUDE_UPDATE" = fail ] && { echo "Error: failed to download the update" >&2; exit 1; }
  echo "Current version: $("$0" --version)"
  echo "$FAKE_CLAUDE_UPDATE" > "$HOME/.fake-claude-version"
  echo "Successfully updated to version $FAKE_CLAUDE_UPDATE"
  exit 0
fi
if [ "$1 $2" = "auth status" ] && [ -n "$FAKE_AUTH_STATUS" ]; then
  case "$FAKE_AUTH_STATUS" in
    in) echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"me@example.com","subscriptionType":"max"}'; exit 0;;
    apikey) echo '{"loggedIn":false,"authMethod":"api_key","apiProvider":"firstParty","apiKeySource":"ANTHROPIC_API_KEY"}'; exit 0;;
    *) echo '{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty"}'; exit 1;;
  esac
fi
if [ "$1" = --help ] && [ -n "$FAKE_HELP" ]; then
  if [ "$FAKE_HELP" = auto ]; then echo '  --permission-mode <mode>  (choices: "acceptEdits", "auto", "bypassPermissions", "default", "dontAsk", "plan")'
  else echo '  --permission-mode <mode>  (choices: "acceptEdits", "bypassPermissions", "default", "plan")'; fi
  exit 0
fi
[ -z "$FAKE_CLAUDE_STREAM" ] || exec python3 "$FAKE_CLAUDE_STREAM_PY" "$@"
printf 'ARGS'; for a; do printf ' [%s]' "$a"; done; printf '\n'
printf 'TEAMS=%s\n' "$CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS"
if [ -n "$FAKE_CLAUDE_MONITOR" ]; then
  while IFS= read -r l; do
    case "$l" in
      "MONITOR "*) "$CC_REMOTE_PYTHON" -S "$CC_REMOTE_RELAY" monitor ${"$"}{l#MONITOR } 'the command'; echo "monitor exit $?";;
      *) printf '%s\n' "$l";;
    esac
  done
  exit 0
fi
if [ -n "$FAKE_CLAUDE_TEE" ]; then
  { printf 'ARGS'; for a; do printf ' [%s]' "$a"; done; printf '\n'; } >> "$FAKE_CLAUDE_TEE"
  exec tee -a "$FAKE_CLAUDE_TEE"
fi
exec cat
`);
  chmodSync(claude, 0o755);
  return {
    ssh,
    home,
    log,
    /** The environment that points cc-remote at this host. */
    env: { CC_REMOTE_SSH: ssh, FAKE_SSH_LOG: log, FAKE_HOST_HOME: home, VM_ON_DEMAND_RUN_DIR: join(home, "no-vm-on-demand"), FAKE_CLAUDE_STREAM_PY: join(import.meta.dir, "fake-claude-stream.py") },
    /** Every ssh run so far, as its argument list joined by spaces. */
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []),
    reset: () => writeFileSync(log, ""),
  };
}
