import { createHash } from "node:crypto";
import { join } from "node:path";
import { readPrivateJson, writePrivateJson } from "./setup/files";
import { t } from "./setup/ui/i18n";
import { quote, REMOTE_PATH } from "./sh";
import { rsh } from "./ssh";
import { cacheFolder, older, rememberVersion, savedVersion, versionNumber } from "./version";
import { BACKGROUND_SSH, downRecently, managed, markDown, markUp, unreachable } from "./wake";

/**
 * Whether the host's claude has a newer release on its update channel: what doctor says, what the
 * Orca usage plugin offers to update, and what `cc-remote update --host-claude` acts on. The check
 * rides along with `cc-remote usage`, which the plugin runs, at most once an hour: one ssh round
 * trip reads the host's `claude --version` and its `autoUpdatesChannel` (`latest` unless set), and
 * this machine reads that channel's version where claude's own installer does. A host with a wake
 * hook that can't be reached is never started for it: its claude is as it was last seen. Off, as
 * the update check is, with CC_REMOTE_NO_UPDATE_CHECK=1. Never throws.
 */
export type HostClaude = {
  host: string;
  /** The host's claude version, such as 2.1.337. */
  current: string;
  /** The channel `claude update` follows there: latest or stable. */
  channel: string;
  /** That channel's version, when it could be read. */
  latest?: string;
  checkedAt: number;
};

const TTL = 60 * 60_000;
const CHANNELS = new Set(["latest", "stable"]);

/** Where claude's native installer reads each channel's version; CC_REMOTE_CLAUDE_RELEASES_URL for tests. */
const releases = () => Bun.env.CC_REMOTE_CLAUDE_RELEASES_URL || "https://downloads.claude.ai/claude-code-releases";

/** Beside the usage files and named as they are, by the host's sha256, so the Orca plugin finds it as it finds them. */
const file = (host: string) =>
  join(Bun.env.CC_REMOTE_USAGE_CACHE_DIR || cacheFolder(), `host-claude-v1-${createHash("sha256").update(host).digest("hex").slice(0, 24)}.json`);

export function hostClaudeStatus(host: string): HostClaude | undefined {
  const d = readPrivateJson(file(host));
  if (d?.host !== host || typeof d.current !== "string" || typeof d.channel !== "string" || typeof d.checkedAt !== "number") return undefined;
  return d.latest === undefined || typeof d.latest === "string" ? (d as HostClaude) : undefined;
}

export function saveHostClaudeStatus(status: HostClaude) {
  try {
    writePrivateJson(file(status.host), status);
  } catch {}
}

export const updateAvailable = (s: HostClaude | undefined): s is HostClaude & { latest: string } => !!s?.latest && older(s.current, s.latest);

/** The host's claude version and update channel, in one round trip. */
const PROBE = [
  `${REMOTE_PATH} claude --version`,
  `s="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"`,
  `c=$(sed -n 's/.*"autoUpdatesChannel"[[:space:]]*:[[:space:]]*"\\([a-z]*\\)".*/\\1/p' "$s" 2>/dev/null | head -n 1)`,
  `echo "channel=\${c:-latest}"`,
].join("; ");

/** ssh to the host for `script`, as background traffic on a host with a wake hook: quick to give up, never a wake. */
async function onHost(host: string, script: string, timeout: number) {
  const background = managed(host);
  const proc = Bun.spawn([...rsh(true, background ? BACKGROUND_SSH : ["-o", "BatchMode=yes"]), "-T", host, `sh -c ${quote(script)}`], {
    stdout: "pipe", stderr: "pipe", stdin: "ignore", env: process.env, timeout, killSignal: "SIGKILL", windowsHide: true,
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const down = code === 255 && unreachable(err);
  if (background) {
    if (down) markDown(host);
    else markUp(host);
  }
  return { out, err, code, down };
}

async function probe(host: string): Promise<{ version: string; channel: string } | undefined> {
  if (managed(host) && downRecently(host)) return undefined;
  const { out } = await onHost(host, PROBE, 30_000);
  const lines = out.split("\n").map((l) => l.trim());
  const version = lines.find((l) => versionNumber(l));
  if (!version) return undefined;
  // What --version asks for is cached too: Orca chooses what to send by it.
  rememberVersion(host, version);
  const channel = lines.find((l) => l.startsWith("channel="))?.slice(8);
  return { version, channel: channel && CHANNELS.has(channel) ? channel : "latest" };
}

/** The version claude's installer would fetch on `channel`. */
async function release(channel: string): Promise<string | undefined> {
  try {
    const r = await fetch(`${releases()}/${channel}`, { signal: AbortSignal.timeout(10_000) });
    return r.ok ? versionNumber(await r.text()) : undefined;
  } catch {
    return undefined;
  }
}

/** The host's claude against its channel, checked when the last check is an hour old, or `force`. */
export async function checkHostClaude(host: string, options: { force?: boolean; now?: number } = {}): Promise<HostClaude | undefined> {
  try {
    if (Bun.env.CC_REMOTE_NO_UPDATE_CHECK === "1") return undefined;
    const now = options.now ?? Date.now();
    const saved = hostClaudeStatus(host);
    if (!options.force && saved && now - saved.checkedAt >= 0 && now - saved.checkedAt < TTL) return saved;
    const seen = await probe(host);
    const current = versionNumber(seen?.version ?? savedVersion(host, true) ?? "");
    if (!current) return saved;
    const channel = seen?.channel ?? saved?.channel ?? "latest";
    const latest = (await release(channel)) ?? (saved?.channel === channel ? saved.latest : undefined);
    const status: HostClaude = { host, current, channel, ...(latest ? { latest } : {}), checkedAt: now };
    saveHostClaudeStatus(status);
    return status;
  } catch {
    return undefined;
  }
}

/** The line for doctor and `update --host-claude --check`. */
export function hostClaudeLine(s: HostClaude | undefined, host: string): string {
  if (!s) return t(`claude on ${host}: not known yet (it hasn't been reached)`, `${host} 上的 claude：还不知道（还没连上过）`);
  if (!s.latest) return t(`claude on ${host}: ${s.current}; the newest on ${s.channel} couldn't be read`, `${host} 上的 claude：${s.current}；读不到 ${s.channel} 渠道的最新版本`);
  if (updateAvailable(s)) return t(`claude on ${host}: ${s.current}; ${s.latest} is out on ${s.channel}: cc-remote update --host-claude`, `${host} 上的 claude：${s.current}；${s.channel} 渠道已有 ${s.latest}：cc-remote update --host-claude`);
  return t(`claude on ${host}: ${s.current}, the newest on ${s.channel}`, `${host} 上的 claude：${s.current}，已是 ${s.channel} 渠道最新`);
}

/** The exit status when the host can't be reached: EX_TEMPFAIL, as a wake hook's "try again later". */
export const HOST_DOWN = 75;

/**
 * `claude update` on the host, then the check again, so the version cache and the plugin's file say
 * what is there now. A host that can't be reached isn't started for it: HOST_DOWN, and a message.
 * Sessions running there keep the claude they started with; new ones get the new one.
 */
export async function updateHostClaude(host: string, say: (s: string) => void): Promise<number> {
  const background = managed(host);
  const stopped = () => {
    say(background
      ? t(`${host} can't be reached, probably stopped; cc-remote doesn't start it to update claude. Send a chat message to start it, then update.`,
        `连不上 ${host}，可能已停机；cc-remote 不会为了更新 claude 而开机。发一条聊天消息让它开机后再更新。`)
      : t(`${host} can't be reached.`, `连不上 ${host}。`));
    return HOST_DOWN;
  };
  if (background && downRecently(host)) return stopped();
  const before = versionNumber(savedVersion(host, true) ?? "") ?? hostClaudeStatus(host)?.current;
  say(t(`Running claude update on ${host}…`, `正在 ${host} 上运行 claude update…`));
  const { out, err, code, down } = await onHost(host, `${REMOTE_PATH} claude update`, 10 * 60_000);
  if (down) return stopped();
  for (const line of `${out}\n${err}`.split("\n").map((l) => l.trimEnd()).filter(Boolean)) say(`  ${line}`);
  const after = await checkHostClaude(host, { force: true });
  if (code !== 0) {
    say(t(`claude update failed on ${host} (exit ${code}).`, `${host} 上的 claude update 失败（退出码 ${code}）。`));
    return code || 1;
  }
  if (after && before && after.current !== before) say(t(`claude on ${host}: ${before} → ${after.current}`, `${host} 上的 claude：${before} → ${after.current}`));
  else say(hostClaudeLine(after, host));
  return 0;
}
