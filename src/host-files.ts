import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { WINDOWS } from "./platform";
import { type ClaudeFile, clearCommand, installCommand, syncedTest } from "./project-claude";
import { quote, REMOTE_PATH } from "./sh";
import { archive, type TarFile } from "./tar";

/**
 * Something claude on the host needs before it starts, which only this machine has:
 *
 * - a plugin, under a name that changes with its content, so present means current;
 * - the transcript of a session to resume that the host has never seen (a fork, or a session a
 *   local claude wrote);
 * - the project's commands, skills and agents, stamped with their content;
 * - the relay (relay.ts), under a name that changes with its content, needed only on a host
 *   whose python3 can run it.
 *
 * A session start checks for all of them on the host, and sends only what's missing.
 */
/** How a file goes to the host under redaction: its name, and its bytes (by its name: JSON as JSON). */
export type FileFilter = { path: (path: string) => string; data: (path: string, data: Uint8Array) => Uint8Array };

export type Need =
  | { kind: "plugin"; local: string; remote: string; redact?: FileFilter }
  | { kind: "transcript"; local: string; sessionId: string; filter?: (data: Uint8Array) => Uint8Array }
  | { kind: "project"; files: ClaudeFile[]; stamp: string }
  | { kind: "relay"; remote: string; data: Uint8Array };

/**
 * sh: claude's transcript folder for the current directory, which is the host folder. The name is
 * claude's: the real path with every non-alphanumeric turned to `-`.
 */
const PROJECTS = `P="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/$(pwd -P | sed 's/[^a-zA-Z0-9]/-/g')"`;

const home = (path: string) => `"$HOME"/${quote(path)}`;
const transcript = (sessionId: string) => `"$P"/${quote(`${sessionId}.jsonl`)}`;

/** sh: whether the host has it. Run in the host folder, with $P set when a transcript is needed. */
function present(need: Need): string {
  if (need.kind === "plugin") return `[ -e ${home(need.remote)} ]`;
  if (need.kind === "relay") return `[ -f ${home(need.remote)} ]`;
  if (need.kind === "transcript") return `[ -f ${transcript(need.sessionId)} ]`;
  return syncedTest(need.stamp);
}

/** The lines the check prints. A random token keeps the host's own output from passing for them. */
export type Tokens = { ready: string; missing: string };

/** What the check exits with when something is missing; claude doesn't start then. */
export const MISSING_STATUS = 97;

/**
 * What the ready line says after its token, each field after a tab: where the host's claude keeps
 * its own files, so the file tools can tell them from local ones (host-fs.ts), then claude's
 * version when the start asked for it, else nothing; then `r` when claude starts under the relay.
 */
export type Ready = {
  /** The host's $HOME. */
  home: string;
  /** claude's config folder there: $CLAUDE_CONFIG_DIR, else ~/.claude. */
  config: string;
  /** The host folder's real path, which claude names its project folders after. */
  folder: string;
  version: string;
  /** Whether claude starts under the relay, which outlives a dropped connection. */
  relay: boolean;
};

/** The fields of a ready line, from what follows its token. */
export function readyFields(rest: string): Ready {
  const [, home = "", config = "", folder = "", version = "", relay = ""] = rest.replace(/\r$/, "").split("\t");
  return { home, config, folder, version: version.trim(), relay: relay.trim() === "r" };
}

/**
 * sh, part of the check: sets $py to a python3 of 3.6 or later on the PATH claude gets, when there
 * is one, and only then counts the relay at `index` as missing if the host lacks it. Without
 * python3, $py stays empty and claude starts as it is.
 */
function relayCheck(need: Extract<Need, { kind: "relay" }>, index: number): string {
  const find = `py=$(${REMOTE_PATH} command -v python3 2>/dev/null)`;
  const fit = `"$py" -S -c 'import sys; sys.exit(sys.version_info < (3, 6))' 2>/dev/null`;
  return `if ${find} && ${fit}; then { ${present(need)} || m="$m ${index}"; }; else py=; fi`;
}

/**
 * sh: stops the relay daemons, claude and all, that an earlier launch left running for this
 * session, so two claudes never write its transcript at once. A grep first, so the usual case
 * costs no python.
 */
function reapCommand(relay: string, sessionId: string): string {
  const id = quote(sessionId);
  return `if [ -n "$py" ] && grep -qsxF ${id} "$HOME"/.cc-remote/run/*/session 2>/dev/null; then "$py" -S ${home(relay)} reap ${id}; fi`;
}

/** Other versions' relay scripts go once they have gone unused for longer than this many days. */
const RELAY_KEEP_DAYS = 7;

/**
 * sh: marks this relay script used, and deletes other versions' that have gone unused for a week,
 * so the host doesn't keep one per release. Each version's session start marks its own, and a
 * deleted one is sent again when that version next needs it. A script a running daemon came from
 * stays whatever its age, since a reconnect runs it again; when ps can't tell, nothing goes.
 */
function pruneCommand(relay: string): string {
  const name = relay.slice(relay.lastIndexOf("/") + 1);
  const dir = relay.slice(0, relay.lastIndexOf("/"));
  const stale = `[ -n "$(find "$f" -prune -mtime +${RELAY_KEEP_DAYS - 1} 2>/dev/null)" ]`;
  const unused = `a=$(ps -ww -eo args 2>/dev/null) && case $a in *"\${f##*/}"*) false;; esac`;
  return `{ if [ -n "$py" ]; then touch -c ${home(relay)} 2>/dev/null; `
    + `for f in "$HOME"/${quote(dir)}/relay-*.py; do case \${f##*/} in ${quote(name)}|'relay-*.py') continue;; esac; `
    + `${stale} && ${unused} && rm -f -- "$f"; done; fi; :; }`;
}

/**
 * sh, run in the host folder ahead of claude: checks that the host has everything in `needs`, and
 * removes the host's copy of the project's trees when the project has none (`clear`). With all of
 * it there, it prints the ready line on stdout (see Ready; the version when `version` names the
 * command that prints it) and goes on; otherwise it prints the missing line, the indexes of what's
 * missing, on stderr and exits with MISSING_STATUS.
 */
export function checkScript(needs: Need[], clear: boolean, tokens: Tokens, version?: string, sessionId?: string): string {
  const steps = ["m=", "py="];
  if (needs.some((n) => n.kind === "transcript")) steps.push(PROJECTS);
  needs.forEach((need, i) => steps.push(need.kind === "relay" ? relayCheck(need, i) : `{ ${present(need)} || m="$m ${i}"; }`));
  if (clear) steps.push(clearCommand());
  steps.push(`if [ -n "$m" ]; then printf '%s%s\\n' ${quote(tokens.missing)} "$m" >&2; exit ${MISSING_STATUS}; fi`);
  const relay = needs.find((n): n is Extract<Need, { kind: "relay" }> => n.kind === "relay");
  if (relay && sessionId) steps.push(reapCommand(relay.remote, sessionId));
  if (relay) steps.push(pruneCommand(relay.remote));
  const fields = `"$HOME" "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "$(pwd -P)" "${version ? `$(${version} 2>/dev/null)` : ""}" "\${py:+r}"`;
  steps.push(`printf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' ${quote(tokens.ready)} ${fields}`);
  return steps.join(" && ");
}

/** The indexes in a missing line, or undefined when the line is something else. */
export function missingIn(line: string, tokens: Tokens): number[] | undefined {
  if (!line.startsWith(tokens.missing)) return undefined;
  return line.slice(tokens.missing.length).trim().split(/\s+/).filter(Boolean).map(Number).filter(Number.isInteger);
}

/**
 * Every file under a local directory, symlinks followed (a link to a local path would mean nothing
 * on the host), hidden files included: a plugin keeps its manifest in `.claude-plugin/`.
 */
function walk(dir: string, prefix: string, out: TarFile[], seen = new Set<string>()) {
  const real = realpathSync(dir);
  if (seen.has(real)) return; // A symlink loop.
  seen = new Set(seen).add(real);
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    let info;
    try { info = statSync(full); } catch { continue; } // A dangling symlink.
    if (info.isDirectory()) walk(full, `${prefix}/${name}`, out, seen);
    else if (info.isFile()) out.push({ path: `${prefix}/${name}`, data: readFileSync(full), mode: mode(info.mode), mtime: Math.floor(info.mtimeMs / 1000) });
  }
}

const mode = (m: number) => (WINDOWS ? 0o644 : m & 0o777);

/**
 * One tar of the needs at `missing` (indexes into `needs`), each under its index: a plugin
 * directory's files under `<i>/`, a file plugin or a transcript as the file `<i>`, the project's
 * trees under `<i>/`.
 */
export function bundle(needs: Need[], missing: number[]): Uint8Array {
  const files: TarFile[] = [];
  for (const i of missing) {
    const need = needs[i]!;
    if (need.kind === "project") {
      for (const f of need.files) files.push({ path: `${i}/${f.path}`, data: f.data, mode: f.executable ? 0o755 : 0o644, mtime: f.mtime });
      continue;
    }
    if (need.kind === "relay") {
      files.push({ path: `${i}`, data: need.data, mode: 0o700, mtime: 0 });
      continue;
    }
    const info = statSync(need.local);
    const redact = need.kind === "plugin" ? need.redact : undefined;
    if (info.isDirectory()) {
      const found: TarFile[] = [];
      walk(need.local, `${i}`, found);
      files.push(...(redact ? found.map((f) => ({ ...f, path: redact.path(f.path), data: redact.data(f.path, f.data) })) : found));
    } else {
      const data = readFileSync(need.local);
      // A transcript is private, as claude keeps it; under redaction it goes with placeholders.
      const transcript = need.kind === "transcript";
      const sent = transcript && need.filter ? need.filter(data) : redact ? redact.data(need.local, data) : data;
      files.push({ path: `${i}`, data: sent, mode: transcript ? 0o600 : mode(info.mode), mtime: Math.floor(info.mtimeMs / 1000) });
    }
  }
  return archive(files);
}

/**
 * sh: waits for the host's install lock, then holds it, setting $held. Sessions often start
 * together (Orca starts a chat and its title call at once), and two moving the same tree into
 * place at once would put one inside the other. Only renames happen under the lock, so it's
 * held for milliseconds; one left by an install that was killed is broken after about 5 seconds.
 * Every cc-remote format takes this same lock before it puts anything in place.
 */
const LOCK = `L="$HOME"/.cc-remote/.install-lock && n=0 && until mkdir "$L" 2>/dev/null; do n=$((n + 1)); if [ "$n" -ge 50 ]; then rmdir "$L" 2>/dev/null; n=0; fi; sleep 0.1 2>/dev/null || sleep 1; done && held=1`;

/** Publish a complete file without replacing a competing writer, even across filesystems. */
function placeTranscript(id: string, source: string): string {
  const name = quote(`${id}.jsonl`);
  const dest = transcript(id);
  return `mkdir -p "$P" && { if [ -f ${dest} ]; then placed=exists; else `
    + `D=$(mktemp -d "$P/.cc-remote-place.XXXXXXXX") && mv ${source} "$D"/${name} && `
    + `{ if ln "$D"/${name} "$P/" 2>/dev/null; then placed=installed; else [ -f ${dest} ] && placed=exists; fi; }; fi; }`;
}

/**
 * sh, run in the host folder: unpacks a bundle from stdin into a scratch folder, then, under the
 * install lock, puts each need in its place unless a session that started meanwhile already has.
 */
export function installScript(needs: Need[], missing: number[]): string {
  const from = (i: number) => `"$U"/${i}`;
  const steps = missing.map((i) => {
    const need = needs[i]!;
    if (need.kind === "plugin") {
      const dest = home(need.remote);
      // An empty plugin directory has no entries to unpack.
      const make = statSync(need.local).isDirectory() ? `mkdir -p ${from(i)} && ` : "";
      return `{ [ -e ${dest} ] || { ${make}mkdir -p "$(dirname ${dest})" && mv ${from(i)} ${dest}; }; }`;
    }
    if (need.kind === "transcript") {
      return `${PROJECTS} && ${placeTranscript(need.sessionId, from(i))}`;
    }
    if (need.kind === "relay") {
      const dest = home(need.remote);
      return `{ [ -f ${dest} ] || { mkdir -p "$(dirname ${dest})" && chmod 700 "$(dirname ${dest})" && mv ${from(i)} ${dest}; }; }`;
    }
    return `{ ${syncedTest(need.stamp)} || { ${installCommand(from(i), need.stamp)}; }; }`;
  });
  return inScratch(`tar -xmf - -C "$U"`, steps);
}

/**
 * sh: makes the scratch folder $U, fills it with `fill`, then runs `steps` under the install lock,
 * and removes the scratch folder whatever happened. The folder is unique to this upload; one a killed upload left behind
 * is never where claude looks.
 */
function inScratch(fill: string, steps: string[]): string {
  const scratch = `D= && U= && held= && mkdir -p "$HOME/.cc-remote" && U=$(mktemp -d "$HOME/.cc-remote/.upload-v1.XXXXXXXX") && ${fill}`;
  return `${[scratch, LOCK, ...steps].join(" && ")}; s=$?; [ -z "$held" ] || rmdir "$L"; [ -z "$D" ] || rm -rf "$D"; [ -z "$U" ] || rm -rf "$U"; exit $s`;
}

/** What rebuildScript prints after the rebuild's answer, followed by `installed` or `exists`. */
export const placedLine = (token: string) => `${token}-placed`;

/**
 * sh, run in the host folder: rebuilds the transcript of session `sessionId`, a fork of `parentId`,
 * from the parent's transcript there, by `script` (fork-rebuild.py) with the plan on stdin, into
 * the scratch folder; then, under the install lock, puts it in place as the upload would, unless a
 * session that started meanwhile already has one. The rebuild prints its answer after `token`;
 * once in place, this prints placedLine(token) and `installed`, or `exists` for a transcript it
 * left as it was. Without a python3 of 3.6 or later it answers so (`no-python`) and fails.
 */
export function rebuildScript(sessionId: string, parentId: string, script: string, token: string): string {
  const fit = `py=$(${REMOTE_PATH} command -v python3 2>/dev/null) && "$py" -S -c 'import sys; sys.exit(sys.version_info < (3, 6))' 2>/dev/null`;
  const py = `{ ${fit} || { printf '%s {"ok":false,"why":"no-python"}\\n' ${quote(token)}; false; }; }`;
  const build = `${py} && ${PROJECTS} && "$py" -S -c ${quote(script)} ${transcript(parentId)} "$U"/0 ${quote(token)}`;
  const put = `${placeTranscript(sessionId, '"$U"/0')} && printf '%s %s\\n' ${quote(placedLine(token))} "$placed"`;
  return inScratch(build, [put]);
}
