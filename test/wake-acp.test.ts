import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fakeHost, ownHome } from "./fakehost";

/**
 * cc-remote as an ACP agent (claude-agent-acp, as Zed or paseo run it) on a host with a wake hook:
 * opening a session wakes nothing, the first prompt wakes the host once and runs once there. The
 * host is test/fakehost.ts with the stream-json claude; the hook is a script that "starts" it.
 */
const dir = realpathSync(mkdtempSync(join(tmpdir(), "cc-remote-wake-acp-")));
const MAIN = join(import.meta.dir, "..", "src", "main.ts");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** An ACP v1 client on cc-remote's stdio: requests, and what the agent says in the session. */
function acp(env: Record<string, string | undefined>, cwd: string) {
  const child: ChildProcess = spawn("bun", [MAIN, "--host", "box"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr!.on("data", (c) => (stderr += c));
  let id = 0;
  const pending = new Map<number, (m: any) => void>();
  const text: string[] = [];
  const send = (m: object) => child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  createInterface({ input: child.stdout! }).on("line", (line) => {
    const m = JSON.parse(line);
    if (m.id !== undefined && !m.method) return pending.get(m.id)?.(m);
    if (m.method === "session/update" && m.params.update.sessionUpdate === "agent_message_chunk") text.push(m.params.update.content.text ?? "");
    if (m.id !== undefined && m.method) send({ id: m.id, error: { code: -32601, message: "unsupported" } });
  });
  const call = (method: string, params: object, ms = 30_000) => new Promise<any>((done, fail) => {
    const i = ++id;
    const timer = setTimeout(() => fail(new Error(`${method}: no answer in ${ms}ms\n${stderr}`)), ms);
    pending.set(i, (m) => {
      clearTimeout(timer);
      done(m);
    });
    send({ id: i, method, params });
  });
  const stop = () => new Promise<void>((done) => {
    if (child.exitCode !== null) return done();
    child.once("exit", () => done());
    child.stdin!.end();
    setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
  });
  return { call, text, stop, stderr: () => stderr };
}

describe("cc-remote as an ACP agent on a host with a wake hook", () => {
  const SPAWNS = 90_000;
  const host = fakeHost(join(dir, "host"));
  const home = ownHome(join(dir, "home"));
  const work = join(dir, "work");
  const stopped = join(dir, "host-is-stopped");
  const claudeLog = join(dir, "claude.log");
  const wakeLog = join(dir, "wake.log");
  const wakeMode = join(dir, "wake.mode");
  const hookScript = join(dir, "vm-on-demand");
  const logged = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
  const ran = () => logged(claudeLog).filter((l) => l.startsWith("user "));

  beforeAll(() => {
    mkdirSync(work, { recursive: true });
    writeFileSync(hookScript, `#!/bin/sh
printf '%s\\n' "$*" >> "${wakeLog}"
case "$(cat "${wakeMode}")" in
  ready) rm -f "${stopped}"; echo "$3 is ready" >&2; exit 0;;
  retry) echo "$3 is STAGING; ssh is not up yet" >&2; exit 75;;
esac
exit 70`);
    chmodSync(hookScript, 0o755);
    mkdirSync(join(home.env.HOME, ".config", "cc-remote"), { recursive: true });
    writeFileSync(join(home.env.HOME, ".config", "cc-remote", "wake.json"), JSON.stringify({ version: 1, hosts: { box: { command: [hookScript, "wake", "--host", "{host}", "--wait", "{wait}"], wait: 5 } } }));
  });
  const env = () => ({
    ...Bun.env, ...host.env, ...home.env, CC_REMOTE_RECONNECT_GRACE: "0", CC_REMOTE_LANG: "en",
    FAKE_CLAUDE_STREAM: claudeLog, FAKE_HOST_STOPPED: stopped, FAKE_AUTH_STATUS: "in",
  });
  const reset = (state: { stopped: boolean; mode?: string }) => {
    host.reset();
    for (const f of [claudeLog, wakeLog]) writeFileSync(f, "");
    if (state.stopped) writeFileSync(stopped, "");
    else rmSync(stopped, { force: true });
    writeFileSync(wakeMode, state.mode ?? "ready");
  };
  const prompt = (sessionId: string, text: string) => ({ sessionId, prompt: [{ type: "text", text }] });

  test("the host's first session, while it is up, connects as it opens and remembers the handshake", async () => {
    reset({ stopped: false });
    const agent = acp(env(), work);
    expect((await agent.call("initialize", { protocolVersion: 1, clientCapabilities: {} })).result).toBeDefined();
    const created = await agent.call("session/new", { cwd: work, mcpServers: [] });
    expect(created.error).toBeUndefined();
    const done = await agent.call("session/prompt", prompt(created.result.sessionId, "warm up"));
    expect(done.result.stopReason).toBe("end_turn");
    expect(agent.text.join("")).toContain("ran: warm up");
    await agent.stop();
  }, SPAWNS);

  test("on a stopped host, session/new wakes nothing; the first prompt wakes it once and runs once", async () => {
    reset({ stopped: true, mode: "ready" });
    const agent = acp(env(), work);
    await agent.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const created = await agent.call("session/new", { cwd: work, mcpServers: [] });
    expect(created.error).toBeUndefined();
    await Bun.sleep(500);
    expect(logged(wakeLog)).toEqual([]);
    expect(logged(claudeLog)).toEqual([]);
    const done = await agent.call("session/prompt", prompt(created.result.sessionId, "do the thing"));
    expect(done.result.stopReason).toBe("end_turn");
    expect(agent.text.join("")).toContain("ran: do the thing");
    expect(logged(wakeLog)).toEqual(["wake --host box --wait 5"]);
    expect(ran()).toEqual(["user do the thing"]);
    await agent.stop();
  }, SPAWNS);

  test("while the host starts, the prompt ends normally saying so, nothing having run; the next prompt runs", async () => {
    reset({ stopped: true, mode: "retry" });
    const agent = acp(env(), work);
    await agent.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const created = await agent.call("session/new", { cwd: work, mcpServers: [] });
    const first = await agent.call("session/prompt", prompt(created.result.sessionId, "too early"));
    expect(first.result.stopReason).toBe("end_turn");
    expect(agent.text.join("")).toContain("box is starting up, so this message was not sent yet (box is STAGING; ssh is not up yet)");
    expect(ran()).toEqual([]);
    writeFileSync(wakeMode, "ready");
    const second = await agent.call("session/prompt", prompt(created.result.sessionId, "now"));
    expect(second.result.stopReason).toBe("end_turn");
    expect(agent.text.join("")).toContain("ran: now");
    expect(logged(wakeLog)).toHaveLength(2);
    expect(ran()).toEqual(["user now"]);
    await agent.stop();
  }, SPAWNS);
});
