import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkHostClaude, HOST_DOWN, hostClaudeLine, hostClaudeStatus, updateAvailable, updateHostClaude } from "../src/host-claude";
import { setLang } from "../src/setup/ui/i18n";
import { main as update } from "../src/update/index";
import { cachedVersion, rememberVersion, versionCache } from "../src/version";
import { fakeHost } from "./fakehost";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "cc-remote-host-claude-")));
const host = fakeHost(dir);
const localHome = join(dir, "local-home");
const stopped = join(dir, "host-is-stopped");
const hookLog = join(dir, "hook.log");
const KEYS = [...Object.keys(host.env), "HOME", "FAKE_HOST_CONFIG", "CLAUDE_CONFIG_DIR", "FAKE_CLAUDE_VERSION", "FAKE_CLAUDE_UPDATE", "FAKE_HOST_STOPPED", "CC_REMOTE_CLAUDE_RELEASES_URL", "CC_REMOTE_NO_UPDATE_CHECK", "CC_REMOTE_USAGE_CACHE_DIR"];
const savedEnv = Object.fromEntries(KEYS.map((k) => [k, Bun.env[k]]));
const savedCache = { ...versionCache };

/** downloads.claude.ai/claude-code-releases, as claude's installer reads it: a version per channel. */
const channels: Record<string, string> = { latest: "2.1.346", stable: "2.1.332" };
let asked: string[] = [];
const releases = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    const path = new URL(req.url).pathname;
    const channel = path.split("/").pop()!;
    asked.push(channel);
    return path.startsWith("/claude-code-releases/") && channel in channels ? new Response(`${channels[channel]}\n`) : new Response("no such channel", { status: 404 });
  },
});

const settings = (value: unknown) => {
  mkdirSync(join(host.home, ".claude"), { recursive: true });
  writeFileSync(join(host.home, ".claude", "settings.json"), JSON.stringify(value, null, 2));
};
const sshRuns = () => host.calls().filter((c) => !c.includes(" -O "));

beforeAll(() => {
  for (const k of KEYS) delete Bun.env[k];
  // A wake hook that only says it ran: a stopped host must never get to it here.
  mkdirSync(join(localHome, ".config", "cc-remote"), { recursive: true });
  const hook = join(dir, "wake-hook");
  writeFileSync(hook, `#!/bin/sh\necho "$*" >> "${hookLog}"\nexit 70\n`);
  chmodSync(hook, 0o755);
  writeFileSync(join(dir, "wake.json"), JSON.stringify({ version: 1, hosts: { box: { command: [hook, "wake", "{host}"], wait: 5 } } }));
});
beforeEach(() => {
  setLang("en");
  for (const k of KEYS) delete Bun.env[k];
  Object.assign(Bun.env, host.env, { HOME: localHome, CC_REMOTE_CLAUDE_RELEASES_URL: `http://127.0.0.1:${releases.port}/claude-code-releases`, FAKE_CLAUDE_VERSION: "2.1.337" });
  versionCache.dir = mkdtempSync(join(dir, "cache-"));
  rmSync(join(host.home, ".claude"), { recursive: true, force: true });
  rmSync(join(host.home, ".fake-claude-version"), { force: true });
  rmSync(join(localHome, ".config", "cc-remote", "wake.json"), { force: true });
  rmSync(hookLog, { force: true });
  host.reset();
  asked = [];
});
afterAll(() => {
  for (const k of KEYS) {
    if (savedEnv[k] === undefined) delete Bun.env[k];
    else Bun.env[k] = savedEnv[k];
  }
  Object.assign(versionCache, savedCache);
  releases.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

/** The host with the wake hook above, stopped: every connection times out, as a stopped cloud machine's. */
const stoppedManaged = () => {
  writeFileSync(join(localHome, ".config", "cc-remote", "wake.json"), readFileSync(join(dir, "wake.json")));
  writeFileSync(stopped, "");
  Bun.env.FAKE_HOST_STOPPED = stopped;
};

describe("the host's claude against its update channel", () => {
  test("one round trip reads its version and channel; the channel's newest comes from where its installer reads it", async () => {
    settings({ model: "opus", autoUpdatesChannel: "stable" });
    const s = await checkHostClaude("box");
    expect(s).toMatchObject({ host: "box", current: "2.1.337", channel: "stable", latest: "2.1.332" });
    expect(updateAvailable(s)).toBe(false);
    expect(sshRuns()).toHaveLength(1);
    expect(asked).toEqual(["stable"]);
    // What --version says is cached too, for Orca's probe.
    expect(cachedVersion("box")).toBe("2.1.337 (Claude Code)");
    expect(hostClaudeStatus("box")).toEqual(s);
  });

  test("without a channel set it follows latest; within the hour nothing is asked again, unless forced", async () => {
    const s = await checkHostClaude("box");
    expect(s).toMatchObject({ current: "2.1.337", channel: "latest", latest: "2.1.346" });
    expect(updateAvailable(s)).toBe(true);
    expect(await checkHostClaude("box")).toEqual(s!);
    expect(await checkHostClaude("box", { now: s!.checkedAt + 59 * 60_000 })).toEqual(s!);
    expect(sshRuns()).toHaveLength(1);
    await checkHostClaude("box", { force: true });
    expect(sshRuns()).toHaveLength(2);
  });

  test("a channel whose version can't be read keeps what was read before; with none, it says so", async () => {
    settings({ autoUpdatesChannel: "beta" });
    // Not a channel claude knows: latest, as claude would.
    expect(await checkHostClaude("box")).toMatchObject({ channel: "latest", latest: "2.1.346" });
    Bun.env.CC_REMOTE_CLAUDE_RELEASES_URL = `http://127.0.0.1:${releases.port}/nowhere/x`;
    const kept = await checkHostClaude("box", { force: true });
    expect(kept).toMatchObject({ latest: "2.1.346" });
    expect(hostClaudeLine(kept, "box")).toBe("claude on box: 2.1.337; 2.1.346 is out on latest: cc-remote update --host-claude");
    for (const f of readdirSync(versionCache.dir!).filter((f) => f.startsWith("host-claude-v1-"))) rmSync(join(versionCache.dir!, f));
    const none = await checkHostClaude("box", { force: true });
    expect(none?.latest).toBeUndefined();
    expect(hostClaudeLine(none, "box")).toBe("claude on box: 2.1.337; the newest on latest couldn't be read");
    expect(hostClaudeLine(undefined, "box")).toBe("claude on box: not known yet (it hasn't been reached)");
  });

  test("off with the update check (CC_REMOTE_NO_UPDATE_CHECK=1), as under update's own doctor run", async () => {
    Bun.env.CC_REMOTE_NO_UPDATE_CHECK = "1";
    expect(await checkHostClaude("box", { force: true })).toBeUndefined();
    expect(sshRuns()).toHaveLength(0);
  });

  test("a stopped host with a wake hook is never started for it: its claude is as it was last seen", async () => {
    rememberVersion("box", "2.1.337 (Claude Code)");
    stoppedManaged();
    const s = await checkHostClaude("box", { force: true });
    expect(s).toMatchObject({ current: "2.1.337", channel: "latest", latest: "2.1.346" });
    expect(existsSync(hookLog)).toBe(false);
    // Found down: the next check, within the minute, doesn't even try ssh.
    const tried = sshRuns().length;
    await checkHostClaude("box", { force: true });
    expect(sshRuns()).toHaveLength(tried);
  });
});

describe("claude update on the host", () => {
  test("updates it there; what it is now goes to the version cache and the plugin's file", async () => {
    await checkHostClaude("box");
    Bun.env.FAKE_CLAUDE_UPDATE = "2.1.346";
    const said: string[] = [];
    expect(await updateHostClaude("box", (s) => said.push(s))).toBe(0);
    expect(said).toContain("  Successfully updated to version 2.1.346");
    expect(said.at(-1)).toBe("claude on box: 2.1.337 → 2.1.346");
    const s = hostClaudeStatus("box");
    expect(s).toMatchObject({ current: "2.1.346", latest: "2.1.346" });
    expect(updateAvailable(s)).toBe(false);
    expect(cachedVersion("box")).toBe("2.1.346 (Claude Code)");
  });

  test("a failed update says so, in claude's own words, and changes nothing it reports", async () => {
    Bun.env.FAKE_CLAUDE_UPDATE = "fail";
    const said: string[] = [];
    expect(await updateHostClaude("box", (s) => said.push(s))).toBe(1);
    expect(said).toContain("  Error: failed to download the update");
    expect(said.at(-1)).toBe("claude update failed on box (exit 1).");
    expect(hostClaudeStatus("box")?.current).toBe("2.1.337");
  });

  test("a stopped host with a wake hook isn't started to update: exit 75, and how to start it", async () => {
    rememberVersion("box", "2.1.337 (Claude Code)");
    stoppedManaged();
    const said: string[] = [];
    expect(await updateHostClaude("box", (s) => said.push(s))).toBe(HOST_DOWN);
    expect(said.at(-1)).toContain("doesn't start it to update claude");
    expect(existsSync(hookLog)).toBe(false);
    // Now known down: the next try says so at once.
    const tried = sshRuns().length;
    expect(await updateHostClaude("box", () => {})).toBe(HOST_DOWN);
    expect(sshRuns()).toHaveLength(tried);
  });

  test("cc-remote update --host-claude: --check only says, without it updates; it goes with --check and --host alone", async () => {
    const out: string[] = [];
    const io = { env: process.env, out: { write: (s: string) => (out.push(s), true) } as unknown as NodeJS.WriteStream };
    expect(await update(["--host-claude", "--check", "--host", "box", "--lang", "en"], io)).toBe(0);
    expect(out.join("")).toBe("claude on box: 2.1.337; 2.1.346 is out on latest: cc-remote update --host-claude\n");
    out.length = 0;
    Bun.env.FAKE_CLAUDE_UPDATE = "2.1.346";
    expect(await update(["--host-claude", "--host", "box", "--lang", "zh"], io)).toBe(0);
    expect(out.join("")).toContain("box 上的 claude：2.1.337 → 2.1.346\n");
    out.length = 0;
    expect(await update(["--host-claude", "--rollback", "--lang", "en"], io)).toBe(2);
    expect(out.join("")).toContain("--host-claude goes with --check and --host only");
  });
});
