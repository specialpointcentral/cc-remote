import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { WINDOWS } from "./platform";

/**
 * The oldest host claude cc-remote starts. Every session leaves out claude's dynamic prompt
 * sections (`excludeDynamicSections`), which describe the host; before 2.1.268 that broke prompt
 * caching and extended thinking mid-session. The rest cc-remote relies on (the transcript mirror,
 * tool aliases, SDK servers in `initialize`) has worked since 2.1.248 at least.
 */
export const MIN_CLAUDE = "2.1.268";

/** Whether version `a` comes before `b`, comparing major.minor.patch. */
export function older(a: string, b: string): boolean {
  const [x, y] = [a, b].map((s) => s.split(/[.-]/).map(Number));
  for (let i = 0; i < 3; i++) if (x![i] !== y![i]) return x![i]! < y![i]!;
  return false;
}

/** The version number in what `claude --version` prints, such as `2.1.323 (Claude Code)`. */
export const versionNumber = (output: string) => output.trim().match(/^\d+\.\d+\.\d+/)?.[0];

/** Why a host claude that printed this can't be used, or undefined when it can (or can't be told). */
export function tooOld(host: string, output: string): string | undefined {
  const version = versionNumber(output);
  if (!version || !older(version, MIN_CLAUDE)) return undefined;
  return `claude on ${host} is ${version}, older than the ${MIN_CLAUDE} cc-remote needs. Run \`claude update\` on ${host}, then \`cc-remote doctor\`.`;
}

/**
 * cc-remote's cache folder for an environment, found as layout(env) finds the install: in
 * ~/Library/Caches on macOS, %LOCALAPPDATA% on Windows, else $XDG_CACHE_HOME or ~/.cache.
 */
export function cacheDir(env: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform): string {
  const home = env.HOME || env.USERPROFILE || homedir();
  const root = platform === "win32" ? env.LOCALAPPDATA || join(home, "AppData", "Local")
    : platform === "darwin" ? join(home, "Library", "Caches")
    : env.XDG_CACHE_HOME || join(home, ".cache");
  return join(root, "cc-remote");
}

/**
 * Each host's `claude --version`, remembered for a while. An app such as Orca asks for the version
 * before every chat, and every session start checks it; neither needs an ssh round trip for that.
 * `dir` pins the cache folder (tests do); unset, the folder is the environment's at each use.
 */
export const versionCache = { dir: undefined as string | undefined, ttlMs: 10 * 60_000 };

/** The cache folder now, which the auth status, grants, usage and update status share. */
export const cacheFolder = (env: Record<string, string | undefined> = process.env) => versionCache.dir ?? cacheDir(env);

/**
 * The cache file's format. Older and newer cc-remotes may run side by side and share the cache
 * folder: the format is in the name and the content, and anything else reads as no cache.
 */
const FORMAT = 1;

/** The same host through a different ssh command may be another machine. */
const file = (host: string) => join(cacheFolder(), `claude-version-v${FORMAT}-${Bun.hash(`${host}\n${Bun.env.CC_REMOTE_SSH ?? ""}`).toString(36)}.json`);

/**
 * CC_REMOTE_NO_VERSION_CACHE=1 turns the cache off both ways, so every answer comes live from the
 * host: for setup's end-to-end check, for `update` checking the host with a new version, and for
 * debugging.
 */
const disabled = () => Bun.env.CC_REMOTE_NO_VERSION_CACHE === "1";

/** What the host's claude printed for --version, if that was less than the TTL ago. */
export function cachedVersion(host: string, now = Date.now()): string | undefined {
  if (disabled()) return undefined;
  try {
    const { format, output, at } = JSON.parse(readFileSync(file(host), "utf8"));
    const fresh = typeof at === "number" && now - at >= 0 && now - at < versionCache.ttlMs;
    return format === FORMAT && typeof output === "string" && fresh ? output : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the host's claude printed for --version when it was last asked, however long ago: for a
 * host with a wake hook, which may be stopped, where an app's version probe must not wait on it.
 * With `anyway`, even when the cache is turned off: for doctor to say what it last saw.
 */
export function savedVersion(host: string, anyway = false): string | undefined {
  if (disabled() && !anyway) return undefined;
  try {
    const { format, output } = JSON.parse(readFileSync(file(host), "utf8"));
    return format === FORMAT && typeof output === "string" && versionNumber(output) ? output : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The host's version for probes that start together, as Orca's two for each new chat do: the
 * first takes the host's lock and asks, the others wait up to `waitMs` for what it remembers, then
 * ask themselves. Without this, two probes on a host with no shared connection yet would each open
 * a connection of their own.
 */
export async function versionOnce(host: string, ask: () => Promise<string | undefined>, waitMs = 4_000): Promise<string | undefined> {
  const lock = `${file(host)}.lock`;
  let held = false;
  if (!disabled()) {
    try {
      mkdirSync(cacheFolder(), { recursive: true, mode: 0o700 });
      // One left by a probe that was killed: the next one takes over.
      if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > 15_000) rmSync(lock, { force: true });
      closeSync(openSync(lock, "wx", 0o600));
      held = true;
    } catch {
      for (const until = Date.now() + waitMs; Date.now() < until;) {
        await Bun.sleep(25);
        const hit = cachedVersion(host);
        if (hit) return hit;
        if (!existsSync(lock)) break;
      }
    }
  }
  try {
    return cachedVersion(host) ?? (await ask());
  } finally {
    if (held) rmSync(lock, { force: true });
  }
}

/** Remembers what the host's claude printed for --version. A cache that can't be written is no cache. */
export function rememberVersion(host: string, output: string, now = Date.now()) {
  if (!versionNumber(output) || disabled()) return;
  try {
    mkdirSync(cacheFolder(), { recursive: true, mode: 0o700 });
    const path = file(host);
    const temp = `${path}.${process.pid}`;
    writeFileSync(temp, JSON.stringify({ format: FORMAT, output: output.trim(), at: now }), { mode: 0o600 });
    if (!WINDOWS) chmodSync(temp, 0o600);
    renameSync(temp, path);
  } catch {}
}
