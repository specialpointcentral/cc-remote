import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WINDOWS } from "./platform";
import { cacheFolder } from "./version";

/**
 * claude's answers to the SDK's handshake (`initialize`, `get_settings`), remembered per host and
 * folder from the last session that reached the host. A session on a host with a wake hook
 * (wake.ts) answers its handshake from here and connects only when the first message comes, so
 * opening a chat never starts a stopped host. The answers are as they came over the wire: under
 * redaction, with placeholders, which the proxy restores as it does claude's own lines.
 *
 * Like the version cache, the format is in the file's name and content, and a file this
 * cc-remote can't read counts as no cache.
 */
const FORMAT = 1;
/** Folders kept per host; the least recently used goes first. */
const KEPT = 20;

export type Handshake = "initialize" | "get_settings";
type Answer = { response: Record<string, unknown>; at: number };
type Entry = Partial<Record<Handshake, Answer>> & { used: number };
type File = { format: number; entries: Record<string, Entry> };

/** The same host through a different ssh command may be another machine. */
const file = (host: string) => join(cacheFolder(), `handshake-v${FORMAT}-${Bun.hash(`${host}\n${Bun.env.CC_REMOTE_SSH ?? ""}`).toString(36)}.json`);

function read(host: string): Record<string, Entry> {
  try {
    const saved: File = JSON.parse(readFileSync(file(host), "utf8"));
    return saved?.format === FORMAT && saved.entries && typeof saved.entries === "object" ? saved.entries : {};
  } catch {
    return {};
  }
}

/** Fields of an initialize answer that describe one session, not the host: wrong for another folder. */
const SESSION_FIELDS = ["cwd", "gitBranch", "tag", "createdAt"];

/**
 * The answer to remember for `kind`, from the host's last session in `cwd`, else from its last
 * session anywhere, without what belongs to that session alone. Undefined when there is none.
 */
export function cachedHandshake(host: string, cwd: string, kind: Handshake): Record<string, unknown> | undefined {
  const entries = read(host);
  const own = entries[cwd]?.[kind];
  if (own && typeof own.response === "object") return own.response;
  const latest = Object.values(entries)
    .filter((e) => e[kind] && typeof e[kind]!.response === "object")
    .sort((a, b) => b[kind]!.at - a[kind]!.at)[0]?.[kind];
  if (!latest) return undefined;
  const response = { ...latest.response };
  if (kind === "initialize") for (const f of SESSION_FIELDS) delete response[f];
  return response;
}

/** Remembers claude's answer. A cache that can't be written is no cache. */
export function rememberHandshake(host: string, cwd: string, kind: Handshake, response: unknown, now = Date.now()) {
  if (!response || typeof response !== "object" || Array.isArray(response)) return;
  try {
    const entries = read(host);
    entries[cwd] = { ...entries[cwd], [kind]: { response, at: now }, used: now };
    const kept = Object.fromEntries(Object.entries(entries).sort(([, a], [, b]) => (b.used ?? 0) - (a.used ?? 0)).slice(0, KEPT));
    mkdirSync(cacheFolder(), { recursive: true, mode: 0o700 });
    const path = file(host);
    const temp = `${path}.${process.pid}`;
    writeFileSync(temp, JSON.stringify({ format: FORMAT, entries: kept } satisfies File), { mode: 0o600 });
    if (!WINDOWS) chmodSync(temp, 0o600);
    renameSync(temp, path);
  } catch {}
}

/**
 * What claude reads at launch from an initialize request under --await-initialize, and the field
 * of its answer that says it did. The SDK ends a session whose answer leaves one out for a field it
 * sent, taking the claude for one too old to read it.
 */
const READ_AT_LAUNCH: [string, string][] = [
  ["mcpServers", "mcp_servers_applied"],
  ["settings", "settings_applied"],
  ["disallowedTools", "disallowed_tools_applied"],
  ["managedSettings", "managed_settings_applied"],
  ["additionalDirectories", "additional_directories_applied"],
];

/**
 * A remembered initialize answer made to fit this request: what it says about the request itself
 * (whether its hooks were registered, its plugins loaded, what it sent for the launch read) is said
 * of this one, as claude would. claude does read them: the request goes to it first when it starts.
 */
export function initializeAnswer(cached: Record<string, unknown>, request: Record<string, any>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cached)) if (!k.endsWith("_applied") && !k.endsWith("_parked")) out[k] = v;
  if (request.hooks && typeof request.hooks === "object" && Object.keys(request.hooks).length) out.hooks_applied = true;
  if (Array.isArray(request.plugins) && request.plugins.length) out.plugins_applied = true;
  for (const [field, applied] of READ_AT_LAUNCH) if (request[field] !== undefined) out[applied] = true;
  return out;
}
