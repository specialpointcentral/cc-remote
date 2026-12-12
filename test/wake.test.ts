import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachedHandshake, initializeAnswer, rememberHandshake } from "../src/handshake";
import { syntheticTurn, turnShape } from "../src/turn";
import { versionCache } from "../src/version";
import { runWake, WAKE, wakeArgv, wakeConfig } from "../src/wake";
import { fakeHost, ownHome } from "./fakehost";
import { processes } from "./processes";

// By its real path, as cc-remote sees its working directory: macOS reaches the temporary folder through /var.
const dir = realpathSync(mkdtempSync(join(tmpdir(), "cc-remote-wake-")));
const MAIN = join(import.meta.dir, "..", "src", "main.ts");
const savedCache = versionCache.dir;
beforeAll(() => (versionCache.dir = join(dir, "unit-cache")));
afterAll(() => {
  versionCache.dir = savedCache;
  rmSync(dir, { recursive: true, force: true });
});

/** A home with this wake.json, for wakeConfig. */
function homeWith(name: string, wake?: unknown) {
  const home = join(dir, name);
  mkdirSync(join(home, ".config", "cc-remote"), { recursive: true });
  if (wake !== undefined) writeFileSync(join(home, ".config", "cc-remote", "wake.json"), typeof wake === "string" ? wake : JSON.stringify(wake));
  return { HOME: home };
}

describe("wake.json", () => {
  test("no file, or a host not in it: no hook, and nothing to report", () => {
    expect(wakeConfig("box", homeWith("none"))).toEqual({});
    expect(wakeConfig("box", homeWith("other", { version: 1, hosts: { other: { command: ["/bin/true"] } } }))).toEqual({});
  });

  test("a host's command and wait, 90 seconds by default", () => {
    const env = homeWith("ok", { version: 1, hosts: { box: { command: ["/usr/local/bin/vm-on-demand", "wake", "--host", "{host}", "--wait", "{wait}"] }, slow: { command: ["/x"], wait: 600 } } });
    const box = wakeConfig("box", env).hook!;
    expect(box.wait).toBe(90);
    expect(wakeArgv(box, "box")).toEqual(["/usr/local/bin/vm-on-demand", "wake", "--host", "box", "--wait", "90"]);
    expect(wakeConfig("slow", env).hook!.wait).toBe(600);
  });

  test("a newer format is no configuration; a broken file or entry is no hook, with the reason", () => {
    expect(wakeConfig("box", homeWith("v2", { version: 2, hosts: { box: { command: ["/x"] } } }))).toEqual({});
    expect(wakeConfig("box", homeWith("bad-json", "{")).problem).toContain("is not JSON");
    expect(wakeConfig("box", homeWith("no-version", { hosts: {} })).problem).toContain("no version 1");
    expect(wakeConfig("box", homeWith("bad-command", { version: 1, hosts: { box: { command: "vm-on-demand wake" } } })).problem).toContain('"command"');
    expect(wakeConfig("box", homeWith("bad-wait", { version: 1, hosts: { box: { command: ["/x"], wait: 601 } } })).problem).toContain('"wait"');
    expect(wakeConfig("box", homeWith("neg-wait", { version: 1, hosts: { box: { command: ["/x"], wait: -1 } } })).hook).toBeUndefined();
  });
});

describe("runWake", () => {
  /** A hook script: what it does is in $1. */
  const hook = join(dir, "hook.sh");
  beforeAll(() => {
    writeFileSync(hook, `#!/bin/sh
printf 'stdin=%s\\n' "$(wc -c < /dev/stdin | tr -d ' ')" > "$2"
case "$1" in
  ready) echo "starting box" >&2; echo "box is ready" >&2; exit 0;;
  retry) echo "box is STAGING" >&2; printf 'waiting for ssh on box\\n\\n' >&2; exit 75;;
  quota) echo "ZONE_RESOURCE_POOL_EXHAUSTED in asia-northeast3-a" >&2; exit 69;;
  silent) exit 3;;
  hang) echo "waiting" >&2; exec sleep 60;;
esac`);
    chmodSync(hook, 0o755);
  });
  const run = (what: string, wait = 5) => runWake("box", { command: [hook, what, join(dir, `hook-${what}.out`)], wait }, undefined, () => {});

  test("0 is ready, 75 is starting, anything else an error; the reason is stderr's last line; no stdin", async () => {
    expect(await run("ready")).toEqual({ kind: "ready", reason: "box is ready", code: 0 });
    expect(await run("retry")).toEqual({ kind: "retry", reason: "waiting for ssh on box", code: 75 });
    expect(await run("quota")).toEqual({ kind: "error", reason: "ZONE_RESOURCE_POOL_EXHAUSTED in asia-northeast3-a", code: 69 });
    expect((await run("silent")).reason).toBe("the wake hook exited with 3");
    expect(readFileSync(join(dir, "hook-ready.out"), "utf8")).toBe("stdin=0\n");
  });

  test("a hook that runs past wait + 30 seconds is stopped and counts as starting", async () => {
    const saved = WAKE.killAfter;
    WAKE.killAfter = 1;
    try {
      const started = Date.now();
      const outcome = await run("hang", 0);
      expect(outcome.kind).toBe("retry");
      expect(outcome.reason).toBe("waiting");
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      WAKE.killAfter = saved;
    }
  });

  test("a command that can't run is an error that says so", async () => {
    const outcome = await runWake("box", { command: [join(dir, "missing")], wait: 1 }, undefined, () => {});
    expect(outcome.kind).toBe("error");
    expect(outcome.reason).toContain("could not run the wake hook");
  });

  test("stderr's lines are passed on as they come", async () => {
    const lines: string[] = [];
    await runWake("box", { command: [hook, "ready", join(dir, "hook-log.out")], wait: 5 }, undefined, (l) => lines.push(l));
    expect(lines).toEqual(["wake box: starting box", "wake box: box is ready"]);
  });
});

describe("handshake cache", () => {
  test("by host and folder; another folder gets the host's latest, without what belongs to that session", () => {
    rememberHandshake("h", "/a", "initialize", { commands: [{ name: "a" }], cwd: "/remote/a", gitBranch: "main", hooks_applied: true }, 1);
    rememberHandshake("h", "/b", "initialize", { commands: [{ name: "b" }], cwd: "/remote/b" }, 2);
    rememberHandshake("h", "/a", "get_settings", { effective: { model: "m" } }, 3);
    expect(cachedHandshake("h", "/a", "initialize")).toEqual({ commands: [{ name: "a" }], cwd: "/remote/a", gitBranch: "main", hooks_applied: true });
    expect(cachedHandshake("h", "/c", "initialize")).toEqual({ commands: [{ name: "b" }] });
    expect(cachedHandshake("h", "/b", "get_settings")).toEqual({ effective: { model: "m" } });
    expect(cachedHandshake("other", "/a", "initialize")).toBeUndefined();
  });

  test("an initialize answer says of this request what claude would: its hooks registered, its plugins loaded", () => {
    const cached = { commands: [], hooks_applied: true, plugins_applied: false, sdk_mcp_manifests_parked: {} };
    expect(initializeAnswer(cached, {})).toEqual({ commands: [] });
    expect(initializeAnswer(cached, { hooks: { PreToolUse: [{}] }, plugins: [{ type: "local", path: "p" }] })).toEqual({ commands: [], hooks_applied: true, plugins_applied: true });
  });

  test("and what it sent for claude to read at launch: without it said, the SDK ends the session, taking claude for one too old", () => {
    const cached = { commands: [], claude_code_version: "2.1.337", mcp_servers_applied: false, settings_applied: true };
    expect(initializeAnswer(cached, { mcpServers: {}, settings: { a: 1 }, disallowedTools: ["X"] })).toEqual({
      commands: [], claude_code_version: "2.1.337", mcp_servers_applied: true, settings_applied: true, disallowed_tools_applied: true,
    });
    expect(initializeAnswer(cached, {})).toEqual({ commands: [], claude_code_version: "2.1.337" });
  });
});

describe("syntheticTurn", () => {
  const user = { type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] }, parent_tool_use_id: null, session_id: "", uuid: "u-1" };

  test("an echo of the message when claude would replay it, then the text as answer and result", () => {
    const lines = syntheticTurn("wait", user, turnShape(["--replay-user-messages"], {}, "s-1")).map((l) => JSON.parse(l));
    expect(lines.map((m) => m.type)).toEqual(["user", "assistant", "result"]);
    expect(lines[0]).toMatchObject({ isReplay: true, uuid: "u-1", session_id: "s-1" });
    expect(lines[1].message).toMatchObject({ role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "wait" }] });
    expect(lines[2]).toMatchObject({ type: "result", subtype: "success", is_error: false, result: "wait", session_id: "s-1", num_turns: 0 });
  });

  test("with session state events, running before and idle after; no echo without --replay-user-messages", () => {
    const lines = syntheticTurn("wait", user, turnShape([], { CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1" })).map((l) => JSON.parse(l));
    expect(lines.map((m) => m.subtype ?? m.type)).toEqual(["session_state_changed", "assistant", "success", "session_state_changed"]);
    expect([lines[0].state, lines[3].state]).toEqual(["running", "idle"]);
  });
});

const until = async (check: () => boolean, ms = 20_000) => {
  for (const end = Date.now() + ms; !check();) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(25);
  }
};

/** Lines of JSON from a stream, as they come. */
function reader(stream: ReadableStream<Uint8Array>) {
  const lines: any[] = [];
  let buffer = "";
  void (async () => {
    for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
      buffer += Buffer.from(chunk).toString();
      for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        try {
          lines.push(JSON.parse(line));
        } catch {
          lines.push({ unparsed: line });
        }
      }
    }
  })();
  const find = async (match: (m: any) => boolean, ms = 20_000) => {
    for (const until = Date.now() + ms; Date.now() < until; await Bun.sleep(25)) {
      const found = lines.find(match);
      if (found !== undefined) return found;
    }
    throw new Error(`not seen; got:\n${lines.map((l) => JSON.stringify(l)).join("\n")}`);
  };
  return { lines, find };
}

describe("cc-remote claude on a host with a wake hook", () => {
  // Each case starts cc-remote (a new bun) and claude, which takes seconds on a busy machine.
  const SPAWNS = 60_000;
  const host = fakeHost(join(dir, "host"));
  const home = ownHome(join(dir, "home"));
  const work = join(dir, "work");
  const stopped = join(dir, "host-is-stopped");
  const claudeLog = join(dir, "claude.log");
  const wakeLog = join(dir, "wake.log");
  const wakeMode = join(dir, "wake.mode");
  const hookScript = join(dir, "vm-on-demand");
  const sessionId = "741f7a4e-c84b-4612-a796-478b87521238";
  /** What Orca gives its Claude Command for a chat (1.4.254), less what doesn't matter here. */
  const ORCA = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--permission-prompt-tool", "stdio",
    "--permission-mode", "default", "--include-partial-messages", `--session-id=${sessionId}`, "--replay-user-messages", "--settings", '{"fastMode":false}'];

  beforeAll(() => {
    mkdirSync(work, { recursive: true });
    // The hook vm-on-demand installs, played by a script: what it does is in $WAKE_MODE_FILE.
    writeFileSync(hookScript, `#!/bin/sh
printf '%s\\n' "$*" >> "${wakeLog}"
mode=$(cat "${wakeMode}" 2>/dev/null)
case "$mode" in
  ready) echo "starting $3" >&2; rm -f "${stopped}"; echo "$3 is ready" >&2; exit 0;;
  retry) echo "$3 is STAGING; ssh is not up yet" >&2; exit 75;;
  quota) echo "ZONE_RESOURCE_POOL_EXHAUSTED" >&2; exit 69;;
  hang) echo "waiting for $3" >&2; exec sleep 60;;
esac
exit 70`);
    chmodSync(hookScript, 0o755);
  });

  const env = (extra: Record<string, string> = {}) => ({
    ...Bun.env, ...host.env, ...home.env, CC_REMOTE_RECONNECT_GRACE: "0", CLAUDE_CODE_FROM_SDK: "1",
    FAKE_CLAUDE_STREAM: claudeLog, FAKE_HOST_STOPPED: stopped, FAKE_AUTH_STATUS: "in", CC_REMOTE_LANG: "en", ...extra,
  });
  const writeWake = (config: unknown) => {
    mkdirSync(join(home.env.HOME, ".config", "cc-remote"), { recursive: true });
    writeFileSync(join(home.env.HOME, ".config", "cc-remote", "wake.json"), JSON.stringify(config));
  };
  const managed = () => writeWake({ version: 1, hosts: { box: { command: [hookScript, "wake", "--host", "{host}", "--wait", "{wait}"], wait: 5 } } });
  const reset = (state: { stopped: boolean; mode?: string }) => {
    host.reset();
    for (const f of [claudeLog, wakeLog]) writeFileSync(f, "");
    if (state.stopped) writeFileSync(stopped, "");
    else rmSync(stopped, { force: true });
    writeFileSync(wakeMode, state.mode ?? "ready");
  };
  const logged = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
  const ran = () => logged(claudeLog).filter((l) => l.startsWith("user "));

  function session(extraEnv: Record<string, string> = {}, args = ORCA) {
    const proc = Bun.spawn(["bun", MAIN, "--host", "box", "claude", ...args], { cwd: work, env: env(extraEnv), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const out = reader(proc.stdout);
    let stderr = "";
    void (async () => { for await (const c of proc.stderr as unknown as AsyncIterable<Uint8Array>) stderr += Buffer.from(c).toString(); })();
    let n = 0;
    const send = (m: object) => proc.stdin.write(`${JSON.stringify(m)}\n`);
    const request = (request: object) => {
      const request_id = `req-${++n}`;
      send({ type: "control_request", request_id, request });
      return request_id;
    };
    const answer = (id: string) => out.find((m) => m.type === "control_response" && m.response?.request_id === id);
    const user = (text: string) => send({ type: "user", message: { role: "user", content: [{ type: "text", text }] }, parent_tool_use_id: null, session_id: "", uuid: crypto.randomUUID() });
    const result = (text: string) => out.find((m) => m.type === "result" && String(m.result).includes(text));
    /** The SDK's handshake as a chat opens: initialize, then the settings, then a setter. */
    const open = async () => {
      const init = await answer(request({ subtype: "initialize", hooks: {} }));
      const settings = await answer(request({ subtype: "get_settings" }));
      const mode = await answer(request({ subtype: "set_permission_mode", mode: "acceptEdits" }));
      return { init, settings, mode };
    };
    return { proc, out, send, request, answer, user, result, open, stderr: () => stderr, close: async () => { proc.stdin.end(); return proc.exited; } };
  }

  test("without a hook, nothing changes: the session connects as it opens, and a stopped host ends it", async () => {
    rmSync(join(home.env.HOME, ".config", "cc-remote", "wake.json"), { force: true });
    reset({ stopped: true });
    const s = session();
    s.request({ subtype: "initialize" });
    expect(await s.proc.exited).not.toBe(0);
    expect(host.calls().length).toBeGreaterThan(0);
    expect(logged(wakeLog)).toEqual([]);
  }, SPAWNS);

  test("before the host ever answered a handshake, a session connects as it opens, and remembers the answer", async () => {
    managed();
    reset({ stopped: false });
    const s = session();
    const { init, settings } = await s.open();
    expect(init.response.response.commands).toEqual([{ name: "host-skill", description: "a skill the host has", argumentHint: "" }]);
    // The host's folder, as the proxy shows it: the local one.
    expect(init.response.response.cwd).toBe(work);
    expect(settings.response.response.effective.model).toBe("host-model");
    expect(logged(claudeLog)[0]).toStartWith("start");
    s.user("first");
    await s.result("ran: first");
    expect(await s.close()).toBe(0);
    expect(logged(wakeLog)).toEqual([]);
  }, SPAWNS);

  test("on a stopped host, opening a chat answers the handshake from what the host said and runs nothing there", async () => {
    managed();
    reset({ stopped: true });
    const s = session();
    const { init, settings, mode } = await s.open();
    expect(init.response.subtype).toBe("success");
    expect(init.response.response.commands[0].name).toBe("host-skill");
    expect(init.response.response.hooks_applied).toBe(true);
    expect(init.response.response.cwd).toBe(work);
    expect(settings.response.response.effective.model).toBe("host-model");
    expect(mode.response.subtype).toBe("success");
    await Bun.sleep(300);
    expect(await s.close()).toBe(0);
    expect(host.calls()).toEqual([]);
    expect(logged(wakeLog)).toEqual([]);
    expect(logged(claudeLog)).toEqual([]);
  }, SPAWNS);

  test("Orca's MCP servers in the initialize request: a stopped host's remembered answer says they were taken; claude gets them bridged here", async () => {
    managed();
    reset({ stopped: true, mode: "ready" });
    // Orca 1.4.304 sends its servers in the request once claude is 2.1.326 or later, with --await-initialize.
    const s = session({}, [...ORCA, "--await-initialize"]);
    const init = await s.answer(s.request({ subtype: "initialize", hooks: {}, mcpServers: { "orca-local": { type: "stdio", command: join(dir, "no-such-orca-mcp") } } }));
    expect(init.response.subtype).toBe("success");
    expect(init.response.response.mcp_servers_applied).toBe(true);
    expect(host.calls()).toEqual([]);
    s.user("first");
    await s.result("ran: first");
    // The host's claude gets the request first, with the server served here and not named for it to start.
    expect(logged(claudeLog).filter((l) => /^(request|servers) /.test(l)).slice(0, 2)).toEqual(["request initialize", "servers mcp= sdk=cc,orca-local"]);
    expect(await s.close()).toBe(0);
  }, SPAWNS);

  test("the first message wakes the host once, and runs there once, after the handshake and settings it was opened with", async () => {
    managed();
    reset({ stopped: true, mode: "ready" });
    const s = session();
    const { init } = await s.open();
    await Bun.sleep(200);
    expect(host.calls()).toEqual([]);
    s.user("build it");
    await s.result("ran: build it");
    expect(logged(wakeLog)).toEqual(["wake --host box --wait 5"]);
    expect(ran()).toEqual(["user build it"]);
    // claude got the handshake first, and the setter, in order, before the message.
    expect(logged(claudeLog).filter((l) => l.startsWith("request")).slice(0, 3)).toEqual(["request initialize", "request get_settings", "request set_permission_mode"]);
    // The SDK had its answers already: claude's go no further.
    expect(s.out.lines.filter((m) => m.type === "control_response" && m.response.request_id === init.response.request_id)).toHaveLength(1);
    // The message's echo comes once, from claude.
    expect(s.out.lines.filter((m) => m.type === "user" && m.isReplay)).toHaveLength(1);
    s.user("and test it");
    await s.result("ran: and test it");
    expect(logged(wakeLog)).toHaveLength(1);
    expect(ran()).toEqual(["user build it", "user and test it"]);
    expect(await s.close()).toBe(0);
  }, SPAWNS);

  test("while the host is starting, the message ends its turn saying so, never having run; the next one gets through", async () => {
    managed();
    reset({ stopped: true, mode: "retry" });
    const s = session();
    await s.open();
    s.user("first try");
    const result = await s.result("is starting up");
    expect(result).toMatchObject({ subtype: "success", is_error: false, session_id: sessionId });
    expect(result.result).toContain("box is STAGING; ssh is not up yet");
    const echo = s.out.lines.find((m) => m.type === "user" && m.isReplay);
    expect(echo.message.content[0].text).toBe("first try");
    expect(s.out.lines.find((m) => m.type === "assistant").message.content[0].text).toBe(result.result);
    expect(logged(claudeLog)).toEqual([]);
    // The host is up now: the next message goes, and wakes again only because it was still stopped.
    writeFileSync(wakeMode, "ready");
    s.user("second try");
    await s.result("ran: second try");
    expect(logged(wakeLog)).toHaveLength(2);
    expect(ran()).toEqual(["user second try"]);
    expect(await s.close()).toBe(0);
  }, SPAWNS);

  test("a hook that fails ends the turn with its reason, and runs nothing", async () => {
    managed();
    reset({ stopped: true, mode: "quota" });
    const s = session();
    await s.open();
    s.user("go");
    const result = await s.result("Could not start box");
    expect(result.result).toContain("ZONE_RESOURCE_POOL_EXHAUSTED");
    expect(logged(claudeLog)).toEqual([]);
    expect(await s.close()).toBe(0);
  }, SPAWNS);

  test("a host that is up is not woken: the first message just connects", async () => {
    managed();
    reset({ stopped: false });
    const s = session();
    await s.open();
    expect(host.calls()).toEqual([]);
    s.user("quick");
    await s.result("ran: quick");
    expect(logged(wakeLog)).toEqual([]);
    expect(ran()).toEqual(["user quick"]);
    expect(await s.close()).toBe(0);
  }, SPAWNS);

  test("cancelling while the host starts ends the turn at once, stops the hook, and sends nothing", async () => {
    managed();
    reset({ stopped: true, mode: "hang" });
    const s = session();
    await s.open();
    s.user("never mind");
    for (let i = 0; i < 200 && !logged(wakeLog).length; i++) await Bun.sleep(25);
    expect(logged(wakeLog)).toHaveLength(1);
    const cancel = s.request({ subtype: "interrupt" });
    expect((await s.answer(cancel)).response.subtype).toBe("success");
    expect((await s.result("Cancelled before box was ready")).is_error).toBe(false);
    expect(await s.close()).toBe(0);
    expect(logged(claudeLog)).toEqual([]);
  }, SPAWNS);

  test("a request cc-remote doesn't know, before the first message, starts the host rather than hang", async () => {
    managed();
    reset({ stopped: true, mode: "ready" });
    const s = session();
    await s.open();
    const id = s.request({ subtype: "mcp_status" });
    expect((await s.answer(id)).response.subtype).toBe("success");
    expect(logged(wakeLog)).toHaveLength(1);
    expect(logged(claudeLog)).toContain("request mcp_status");
    expect(ran()).toEqual([]);
    expect(await s.close()).toBe(0);
  }, SPAWNS);

  /** Under the relay, as sessions run by default: its daemon's pid, and the bridge that carries the link. */
  const relayProcesses = () => {
    const root = join(host.home, ".cc-remote", "run");
    const daemons = (existsSync(root) ? readdirSync(root) : []).flatMap((run) => {
      const pid = Number(existsSync(join(root, run, "pid")) ? readFileSync(join(root, run, "pid"), "utf8") : 0);
      return pid && processes().some(([p]) => p === pid) ? [pid] : [];
    });
    const bridges = processes().filter(([pid, cmd]) => cmd.includes(host.home) && / run [0-9a-f]+ /.test(cmd) && !daemons.includes(pid)).map(([pid]) => pid);
    return { daemons, bridges };
  };
  const RELAY_ON = { CC_REMOTE_RECONNECT_GRACE: "120" };

  test("a chat left open while the host stopped: reconnecting alone wakes nothing; the next message wakes it once, and says to send it again", async () => {
    managed();
    reset({ stopped: false, mode: "ready" });
    const s = session(RELAY_ON);
    await s.open();
    s.user("one");
    await s.result("ran: one");
    const { daemons } = relayProcesses();
    expect(daemons).toHaveLength(1);
    // The idle shutdown: the host goes off, and everything on it with it.
    writeFileSync(stopped, "");
    process.kill(daemons[0]!, "SIGKILL");
    const attaches = () => host.calls().filter((c) => c.includes(" attach "));
    await until(() => attaches().length >= 2);
    expect(logged(wakeLog)).toEqual([]);
    s.user("two");
    const result = await s.result("had stopped while idle");
    expect(result.is_error).toBe(false);
    expect(logged(wakeLog)).toEqual(["wake --host box --wait 5"]);
    expect(ran()).toEqual(["user one"]);
    expect(await s.proc.exited).toBe(255);
    expect(s.stderr()).toContain("a message is waiting; running its wake hook");
  }, SPAWNS);

  test("a link that only dropped: the message waiting runs the hook, then goes through, once", async () => {
    managed();
    reset({ stopped: false, mode: "ready" });
    const s = session(RELAY_ON);
    await s.open();
    s.user("one");
    await s.result("ran: one");
    const { bridges } = relayProcesses();
    expect(bridges).toHaveLength(1);
    // Unreachable for a while (a network change); claude goes on on the host.
    writeFileSync(stopped, "");
    process.kill(bridges[0]!, "SIGKILL");
    await until(() => s.stderr().includes("reconnecting"));
    s.user("two");
    await s.result("ran: two");
    expect(logged(wakeLog)).toHaveLength(1);
    expect(ran()).toEqual(["user one", "user two"]);
    expect(s.out.lines.filter((m) => m.type === "result" && String(m.result).includes("not run"))).toEqual([]);
    expect(await s.close()).toBe(0);
  }, SPAWNS);

  /** cc-remote run as Orca and its plugin run it in the background, by itself. */
  const cli = (...args: string[]) => {
    const started = Date.now();
    const out = Bun.spawnSync(["bun", MAIN, "--host", "box", ...args], { cwd: work, env: env(), stdin: "ignore" });
    return { code: out.exitCode, stdout: out.stdout.toString(), stderr: out.stderr.toString(), ms: Date.now() - started };
  };
  /** The version cache, aged past its 10 minutes. */
  const ageVersionCache = () => {
    const name = require("node:fs").readdirSync(home.cache).find((n: string) => n.startsWith("claude-version-v1-") && n.endsWith(".json"));
    const path = join(home.cache, name);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), at: 0 }));
  };

  test("background traffic never wakes a stopped host, nor waits on it: version, auth status, usage, doctor", async () => {
    managed();
    reset({ stopped: false });
    // What the host says while it is up, remembered.
    expect(cli("claude", "--version").stdout).toBe("2.1.323 (Claude Code)\n");
    expect(cli("claude", "auth", "status", "--json").code).toBe(0);
    ageVersionCache();
    reset({ stopped: true });

    // Orca's version probe: what the host said last, without ssh, however old.
    const version = cli("claude", "--version");
    expect(version.stdout).toBe("2.1.323 (Claude Code)\n");
    expect(host.calls()).toEqual([]);

    // claude-agent-acp's auth checks as a session opens, together: one connection attempt between them.
    const auth = await Promise.all([1, 2, 3].map(() => Bun.spawn(["bun", MAIN, "--host", "box", "--cli", "auth", "status", "--json"], { cwd: work, env: env(), stdin: "ignore", stdout: "pipe", stderr: "pipe" })).map(async (p) => ({ code: await p.exited, out: await new Response(p.stdout).text() })));
    for (const a of auth) expect(JSON.parse(a.out)).toMatchObject({ loggedIn: true, email: "me@example.com" });
    expect(host.calls().length).toBeLessThanOrEqual(1);

    // The usage plugin's refresh: a quick failure that shows what was saved.
    const usage = cli("usage");
    expect(usage.code).toBe(1);
    expect(usage.stderr).toContain("box is not reachable (it may be stopped, and a usage refresh doesn't start it)");

    // doctor says what the host said last, and that it isn't reachable.
    const doctor = cli("doctor");
    expect(doctor.stdout).toContain(`wake hook: ${hookScript} wake --host box --wait 5`);
    expect(doctor.stdout).toContain("remote claude: 2.1.323 (Claude Code) (as last seen: box is not reachable, probably stopped; doctor doesn't start it)");
    expect(doctor.code).toBe(0);

    expect(logged(wakeLog)).toEqual([]);
    // Each of them gave up on the connection at once (the fake host fails it at once) or never tried.
    for (const c of host.calls()) expect(c).toContain("ConnectTimeout=4");
  }, SPAWNS);

  test("without a hook, background traffic goes to the host as before", () => {
    rmSync(join(home.env.HOME, ".config", "cc-remote", "wake.json"), { force: true });
    reset({ stopped: false });
    ageVersionCache();
    expect(cli("claude", "--version").stdout).toBe("2.1.323 (Claude Code)\n");
    expect(host.calls()).toHaveLength(1);
    expect(host.calls()[0]).not.toContain("ConnectTimeout=4");
    reset({ stopped: true });
    const doctor = cli("doctor");
    expect(doctor.code).toBe(1);
    expect(doctor.stdout).not.toContain("wake hook");
    expect(logged(wakeLog)).toEqual([]);
  }, SPAWNS);
});
