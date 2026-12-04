import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { cacheFolder } from "./version";

/**
 * The wake hook: a command that brings a stopped host up, such as vm-on-demand's `wake` for a
 * cloud machine that stops itself when idle. cc-remote knows nothing of clouds; it runs the
 * command when a user's message needs the host and the host can't be reached, and goes by its
 * exit status: 0 the host is ready, 75 it is starting (try again later), anything else an error.
 * The interface is docs/superpowers/specs/2026-12-04-wake-hook.md in vm-on-demand.
 *
 * Hosts without a hook (no ~/.config/cc-remote/wake.json, or not in it) work exactly as before.
 */
export type WakeHook = { command: string[]; wait: number };

/** A host's hook, none, or why the file can't be used: then there is no hook either. */
export type WakeConfig = { hook?: WakeHook; problem?: string };

export const WAKE = {
  defaultWait: 90,
  maxWait: 600,
  /** After `wait` seconds and this many more the hook is stopped and counts as "starting". */
  killAfter: 30,
  killGrace: 5,
  stderrTail: 4096,
  ready: 0,
  retry: 75,
};

/** The file, from the environment's home, as configuredHost finds ~/.config/cc-remote/host. */
export const wakeFile = (env: Record<string, string | undefined> = process.env) =>
  join(env.HOME || env.USERPROFILE || homedir(), ".config", "cc-remote", "wake.json");

/** The hook configured for `host`, if any. Never throws: a broken file is no hook, with the reason. */
export function wakeConfig(host: string, env: Record<string, string | undefined> = process.env): WakeConfig {
  let text: string;
  try {
    text = readFileSync(wakeFile(env), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? {} : { problem: `can't read ${wakeFile(env)}: ${(e as Error).message}` };
  }
  let file: any;
  try {
    file = JSON.parse(text);
  } catch (e) {
    return { problem: `${wakeFile(env)} is not JSON: ${(e as Error).message}` };
  }
  if (!file || typeof file !== "object" || Array.isArray(file)) return { problem: `${wakeFile(env)} is not a JSON object` };
  // A newer format this cc-remote doesn't know is no configuration at all.
  if (typeof file.version !== "number" || file.version > 1) return file.version > 1 ? {} : { problem: `${wakeFile(env)} has no version 1` };
  const entry = file.hosts && typeof file.hosts === "object" ? file.hosts[host] : undefined;
  if (entry === undefined) return {};
  const where = `${wakeFile(env)}, host ${host}`;
  if (!entry || typeof entry !== "object") return { problem: `${where}: not an object` };
  const { command, wait = WAKE.defaultWait } = entry;
  if (!Array.isArray(command) || !command.length || !command.every((a) => typeof a === "string") || !command[0]) {
    return { problem: `${where}: "command" must be a non-empty list of strings` };
  }
  if (!Number.isInteger(wait) || wait < 0 || wait > WAKE.maxWait) return { problem: `${where}: "wait" must be a whole number of seconds from 0 to ${WAKE.maxWait}` };
  return { hook: { command, wait } };
}

/** Whether `host` has a wake hook: a host that may be stopped on purpose. */
export const managed = (host: string, env: Record<string, string | undefined> = process.env) => !!wakeConfig(host, env).hook;

/**
 * ssh options for a managed host. A start gives up on the connection sooner, since the wake hook
 * is what waits for a stopped host; what runs in the background (version, auth status, usage,
 * doctor) gives up sooner still, and never asks for a password, as nobody is there to type it.
 */
export const START_SSH = ["-o", "ConnectTimeout=8"];
export const BACKGROUND_SSH = ["-o", "ConnectTimeout=4", "-o", "BatchMode=yes"];

/**
 * What ssh says, exiting with 255, when it reached the host but was turned away: no wake hook
 * helps with these. Anything else (a timeout, no route, a refused port, a name that doesn't
 * resolve) can be a stopped host.
 */
const TURNED_AWAY = /Permission denied|Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|Too many authentication failures|no matching (host key|key exchange|cipher|MAC)/i;
export const unreachable = (stderr: string) => !TURNED_AWAY.test(stderr);

/**
 * When a managed host was last found unreachable: for a minute after, background asks answer
 * from what is saved without trying, so the probes an app makes together (claude-agent-acp's two
 * or three auth checks as a session opens) cost one connection timeout, not one each.
 */
const DOWN_MS = 60_000;
const downFile = (host: string) => join(cacheFolder(), `host-down-v1-${Bun.hash(`${host}\n${Bun.env.CC_REMOTE_SSH ?? ""}`).toString(36)}`);

export function markDown(host: string, now = Date.now()) {
  try {
    mkdirSync(cacheFolder(), { recursive: true, mode: 0o700 });
    writeFileSync(downFile(host), String(now), { mode: 0o600 });
  } catch {}
}

export const markUp = (host: string) => rmSync(downFile(host), { force: true });

export function downRecently(host: string, now = Date.now()): boolean {
  try {
    const at = Number(readFileSync(downFile(host), "utf8"));
    return Number.isFinite(at) && now - at >= 0 && now - at < DOWN_MS;
  } catch {
    return false;
  }
}

/** The hook's argv for this host: `{host}` and `{wait}` replaced in every word, nothing else. */
export const wakeArgv = (hook: WakeHook, host: string) => hook.command.map((a) => a.replaceAll("{host}", host).replaceAll("{wait}", String(hook.wait)));

export type WakeOutcome = {
  kind: "ready" | "retry" | "error";
  /** The last non-empty line the hook wrote on stderr, its reason when it didn't exit 0. */
  reason: string;
  code: number | null;
};

/** The last non-empty line of a text. */
const lastLine = (text: string) => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? "";

/**
 * Runs the hook for `host`: no stdin, stdout ignored, stderr's lines passed on to ours as they
 * come (they say what it is waiting for) and its tail kept. Stopped after wait + 30 seconds,
 * which counts as "starting". `signal` stops it early, as when the session ends.
 */
export function runWake(host: string, hook: WakeHook, signal?: AbortSignal, log: (line: string) => void = (l) => process.stderr.write(`cc-remote: ${l}\n`)): Promise<WakeOutcome> {
  const argv = wakeArgv(hook, host);
  return new Promise((done) => {
    let tail = "";
    let partial = "";
    let timedOut = false;
    let settled = false;
    const finish = (outcome: WakeOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(term);
      clearTimeout(kill);
      signal?.removeEventListener("abort", abort);
      done(outcome);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(argv[0]!, argv.slice(1), { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    } catch (e) {
      return finish({ kind: "error", reason: `could not run the wake hook ${argv[0]}: ${(e as Error).message}`, code: null });
    }
    let kill: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      child.kill("SIGTERM");
      kill = setTimeout(() => child.kill("SIGKILL"), WAKE.killGrace * 1000);
    };
    const term = setTimeout(() => {
      timedOut = true;
      stop();
    }, (hook.wait + WAKE.killAfter) * 1000);
    const abort = () => stop();
    signal?.addEventListener("abort", abort, { once: true });
    child.stderr!.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      tail = (tail + text).slice(-WAKE.stderrTail);
      partial += text;
      for (let nl = partial.indexOf("\n"); nl >= 0; nl = partial.indexOf("\n")) {
        const line = partial.slice(0, nl).trim();
        partial = partial.slice(nl + 1);
        if (line) log(`wake ${host}: ${line}`);
      }
    });
    child.once("error", (e) => finish({ kind: "error", reason: `could not run the wake hook ${argv[0]}: ${e.message}`, code: null }));
    child.once("close", (code, sig) => {
      if (partial.trim()) log(`wake ${host}: ${partial.trim()}`);
      const reason = lastLine(tail);
      if (timedOut) return finish({ kind: "retry", reason: reason || `the wake hook did not finish in ${hook.wait + WAKE.killAfter}s`, code: WAKE.retry });
      if (code === WAKE.ready) return finish({ kind: "ready", reason, code });
      if (code === WAKE.retry) return finish({ kind: "retry", reason, code });
      finish({ kind: "error", reason: reason || (sig ? `the wake hook was stopped (${sig})` : `the wake hook exited with ${code}`), code });
    });
  });
}
