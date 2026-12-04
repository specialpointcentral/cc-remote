/**
 * A real Orca Server's chats through cc-remote on a host with a wake hook, opt in: set
 * CC_REMOTE_LIVE_ORCA_APP to an Orca.app (macOS) whose bundled `orca serve` runs the server. The
 * default `bun test` skips it.
 *
 *   CC_REMOTE_LIVE_ORCA_APP=/Applications/Orca.app bun test test/live/orca-wake.test.ts
 *
 * orcad runs on a throwaway HOME and profile under a fresh /tmp folder, bound to 127.0.0.1 on a free
 * port, in a process group of its own that is stopped at the end. Its Claude Command runs this
 * checkout's cc-remote against test/fakehost.ts: a "host" on this machine whose claude speaks
 * stream-json (test/fake-claude-stream.py) and logs every message it runs, and which is "stopped"
 * while a file exists. The wake hook is a script that removes that file, or says the host is still
 * starting. No claude login and no model are used; nothing of the user's Orca is touched.
 *
 * It checks what the plan asks of a cold host: opening a chat wakes it 0 times, the first message
 * wakes it once and runs there once, and a message sent while it starts ends its turn saying so.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fakeHost } from "../fakehost";
import { fingerprint, freePort, OrcaRpc, operationId, ROOT, waitFor } from "./orca-live";

const APP = Bun.env.CC_REMOTE_LIVE_ORCA_APP || undefined;

describe.skipIf(!APP)("cc-remote under a real Orca Server, on a host with a wake hook (live)", () => {
  const work = mkdtempSync("/tmp/ccrw.");
  const home = join(work, "h");
  const profile = join(home, "profile");
  const project = join(work, "proj");
  const host = fakeHost(join(work, "host"));
  const stopped = join(work, "stopped");
  const claudeLog = join(work, "claude.log");
  const wakeLog = join(work, "wake.log");
  const wakeMode = join(work, "wake.mode");
  const launchLog = join(work, "launches.log");
  const rpc = new OrcaRpc(profile);
  let server: ReturnType<typeof Bun.spawn> | undefined;
  let worktree = "";
  const chats: string[] = [];

  const logged = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
  const ran = () => logged(claudeLog).filter((l) => l.startsWith("user "));
  const starts = () => logged(claudeLog).filter((l) => l.startsWith("start "));
  const chatLaunches = () => logged(launchLog).filter((l) => l.includes("--input-format"));

  beforeAll(async () => {
    if (!home.startsWith("/tmp/") || home === homedir()) throw new Error(`refusing to run Orca on ${home}: not a throwaway home`);
    for (const d of [profile, project]) mkdirSync(d, { recursive: true, mode: 0o700 });
    // The hook vm-on-demand would install, played by a script.
    const hook = join(work, "vm-on-demand");
    writeFileSync(hook, `#!/bin/sh
printf '%s\\n' "$*" >> '${wakeLog}'
case "$(cat '${wakeMode}')" in
  ready) rm -f '${stopped}'; echo "$3 is ready" >&2; exit 0;;
  retry) echo "$3 is STAGING; ssh is not up yet" >&2; exit 75;;
esac
exit 70`);
    chmodSync(hook, 0o755);
    mkdirSync(join(home, ".config", "cc-remote"), { recursive: true });
    writeFileSync(join(home, ".config", "cc-remote", "wake.json"), JSON.stringify({ version: 1, hosts: { box: { command: [hook, "wake", "--host", "{host}", "--wait", "{wait}"], wait: 10 } } }));
    // Orca's Claude Command: records each launch, then runs this checkout's cc-remote on the fake host.
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    const vars = { ...host.env, FAKE_CLAUDE_STREAM: claudeLog, FAKE_HOST_STOPPED: stopped, FAKE_AUTH_STATUS: "in", CC_REMOTE_LANG: "en", XDG_CACHE_HOME: join(home, ".cache") };
    const command = join(work, "claude-cmd");
    writeFileSync(command, `#!/bin/sh
printf '%s\\n' "$*" >> ${q(launchLog)}
export ${Object.entries(vars).map(([k, v]) => `${k}=${q(v)}`).join(" ")}
exec ${q(process.execPath)} ${q(join(ROOT, "src/main.ts"))} --host box claude "$@" 2>> ${q(join(work, "cc-remote.err"))}
`);
    chmodSync(command, 0o755);
    writeFileSync(wakeMode, "ready");

    const port = await freePort();
    const env = {
      HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8", TMPDIR: `${home}/`, SHELL: "/bin/sh",
      ORCA_USER_DATA_PATH: profile, ORCA_USER_DATA: profile, ORCA_SERVE_RUNTIME: "electron",
      XDG_DATA_HOME: join(home, ".local", "share"), XDG_CONFIG_HOME: join(home, ".config"),
    };
    server = Bun.spawn([join(APP!, "Contents", "Resources", "bin", "orca"), "serve", "--no-pairing", "--port", String(port)], {
      cwd: home, env, stdin: "ignore", stdout: Bun.file(join(work, "orca.log")), stderr: Bun.file(join(work, "orca.err")), detached: true,
    });
    const status = await waitFor("Orca Server to become ready", 120, async () => {
      if (server!.exitCode !== null) throw new Error(`orca serve exited (${server!.exitCode}): ${readFileSync(join(work, "orca.err"), "utf8").slice(-1500)}`);
      return rpc.ready();
    });
    console.log(`[live] Orca Server ${status.appVersion} on 127.0.0.1:${port}, profile ${profile}`);
    const set = await rpc.call("settings.mutateAgentLaunch", { type: "command", agent: "claude", value: command });
    expect(set.settings.agentCmdOverrides.claude).toBe(command);
    const group = await rpc.call("projectGroup.create", { name: "vm-on-demand live", parentPath: work });
    const folder = await rpc.call("folderWorkspace.create", { projectGroupId: group.group.id, name: "proj", folderPath: project });
    worktree = `id:folder:${folder.folderWorkspace.id}`;
  }, 180_000);

  afterAll(async () => {
    for (const id of chats) await rpc.call("agentSession.close", { sessionId: id }, 20_000).catch(() => {});
    if (server && server.exitCode === null) {
      // The whole group: orcad and every chat process it started.
      try { process.kill(-server.pid, "SIGTERM"); } catch {}
      await Promise.race([server.exited, Bun.sleep(20_000)]);
      try { process.kill(-server.pid, "SIGKILL"); } catch {}
    }
    // Orca's terminal daemon and crash handlers leave the group: they are found by the run's folder.
    const left = () => Bun.spawnSync(["pgrep", "-f", `${work}/`]).stdout.toString().split("\n").map(Number).filter((p) => p > 0 && p !== process.pid);
    for (const pid of left()) try { process.kill(pid, "SIGTERM"); } catch {}
    await Bun.sleep(2_000);
    for (const pid of left()) try { process.kill(pid, "SIGKILL"); } catch {}
    expect(left()).toEqual([]);
    if (!Bun.env.CC_REMOTE_LIVE_KEEP) rmSync(work, { recursive: true, force: true });
    else console.log(`[live] the run's files are in ${work}`);
  }, 60_000);

  async function page(sessionId: string, limit = 80) {
    return (await rpc.call("agentSession.history", { sessionId, direction: "tail", limit }, 20_000)).page;
  }
  async function createChat(): Promise<string> {
    const sessionId = `claude_${crypto.randomUUID().replaceAll("-", "")}`;
    const fields = { agent: "claude", worktree, options: { permissionMode: "ask" } };
    const created = await rpc.call("agentSession.create", {
      envelope: { sessionId, clientOperationId: operationId(), expectedRuntimeFence: null, payloadFingerprint: fingerprint("agentSession.create", sessionId, fields) },
      ...fields,
    }, 60_000);
    if (!created?.ok) throw new Error(`agentSession.create refused: ${JSON.stringify(created).slice(0, 500)}`);
    chats.push(sessionId);
    return sessionId;
  }
  const isAssistant = (item: any) => item?.body?.kind === "message" && item.body.role === "assistant";
  const text = (body: any): string => (Array.isArray(body?.blocks) ? body.blocks.map((b: any) => b?.text ?? "").join("") : String(body?.text ?? ""));
  /** Sends a message and waits for the turn's answer. */
  async function turn(sessionId: string, message: string): Promise<string> {
    const before = new Set(((await page(sessionId)).items ?? []).map((i: any) => i.itemId));
    const body = { kind: "message", role: "user", blocks: [{ type: "text", text: message }] };
    const fence = (await page(sessionId, 1)).fence;
    const sent = await rpc.call("agentSession.send", {
      envelope: { sessionId, clientOperationId: operationId(), expectedRuntimeFence: fence, payloadFingerprint: fingerprint("agentSession.send", sessionId, { body }) }, body,
    }, 30_000);
    expect(sent?.ok).toBe(true);
    let last: any;
    await waitFor("the turn to finish", 90, async () => {
      last = await page(sessionId);
      return !last.working && (last.items ?? []).some((i: any) => !before.has(i.itemId) && isAssistant(i));
    }, () => JSON.stringify(last ?? {}).slice(-2000));
    return (last.items ?? []).filter((i: any) => !before.has(i.itemId) && isAssistant(i)).map((i: any) => text(i.body)).join("\n");
  }

  test("while the host is up, the first chat connects as it opens and runs its message", async () => {
    const chat = await createChat();
    expect(await turn(chat, "warm up")).toContain("ran: warm up");
    expect(ran()).toEqual(["user warm up"]);
  }, 180_000);

  test("with the host stopped, a new chat wakes nothing; its first message wakes the host once and runs once", async () => {
    writeFileSync(stopped, "");
    writeFileSync(wakeMode, "ready");
    writeFileSync(claudeLog, "");
    writeFileSync(wakeLog, "");
    const launched = chatLaunches().length;
    const chat = await createChat();
    // Orca starts its Claude Command for the chat and does its handshake.
    await waitFor("Orca to launch the Claude Command", 60, () => chatLaunches().length > launched);
    await Bun.sleep(5_000);
    expect(logged(wakeLog)).toEqual([]);
    expect(starts()).toEqual([]);
    expect(await turn(chat, "first message")).toContain("ran: first message");
    expect(logged(wakeLog)).toEqual(["wake --host box --wait 10"]);
    expect(ran()).toEqual(["user first message"]);
  }, 180_000);

  test("a message sent while the host is starting ends its turn saying so, and runs nothing; the next one runs", async () => {
    writeFileSync(stopped, "");
    writeFileSync(wakeMode, "retry");
    writeFileSync(claudeLog, "");
    writeFileSync(wakeLog, "");
    const chat = await createChat();
    const reply = await turn(chat, "too early");
    expect(reply).toContain("box is starting up, so this message was not sent yet (box is STAGING; ssh is not up yet)");
    expect(ran()).toEqual([]);
    writeFileSync(wakeMode, "ready");
    expect(await turn(chat, "now")).toContain("ran: now");
    expect(logged(wakeLog)).toHaveLength(2);
    expect(ran()).toEqual(["user now"]);
  }, 180_000);
});
