import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json";
import { layout } from "../src/install/layout";
import { installedVersion, managedSelf, SETTLE_MS, type SwitchPlan, VersionSwitch, watchInstall } from "../src/switch";
import { turnShape } from "../src/turn";
import { versionCache } from "../src/version";
import { fakeHost, ownHome } from "./fakehost";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "cc-remote-switch-")));
const MAIN = join(import.meta.dir, "..", "src", "main.ts");
const savedCache = versionCache.dir;
beforeAll(() => (versionCache.dir = join(dir, "unit-cache")));
afterAll(() => {
  versionCache.dir = savedCache;
  rmSync(dir, { recursive: true, force: true });
});

const j = (m: object) => JSON.stringify(m);
const userMsg = (text: string) => j({ type: "user", message: { role: "user", content: [{ type: "text", text }] }, parent_tool_use_id: null, session_id: "", uuid: crypto.randomUUID() });
const assistant = (content: object[], parent: string | null = null) => j({ type: "assistant", message: { role: "assistant", content }, parent_tool_use_id: parent, session_id: "s" });
const result = j({ type: "result", subtype: "success", result: "done", session_id: "s" });
const tasks = (list: object[]) => j({ type: "system", subtype: "background_tasks_changed", tasks: list, session_id: "s" });
const toolResult = (id: string, isError = false) => j({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: "x" }] }, parent_tool_use_id: null, session_id: "s" });

/** A switch on a clock and timers of its own, with what it did. */
function rig(over: Partial<SwitchPlan> = {}) {
  let now = 1_000_000;
  const seen = { ended: 0, killed: 0, toApp: [] as any[], log: [] as string[] };
  const state = { installed: "1.0.0-new" as string | undefined, commands: 0 };
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  let changed = () => {};
  const sw = new VersionSwitch({
    later: (fn, ms) => {
      const t = { at: now + ms, fn, live: true };
      timers.push(t);
      return () => (t.live = false);
    },
    watch: (onChange) => {
      changed = onChange;
      return () => (changed = () => {});
    },
    self: "1.0.0-old",
    installed: () => state.installed,
    commands: () => state.commands,
    end: () => seen.ended++,
    kill: () => seen.killed++,
    toApp: (line) => seen.toApp.push(JSON.parse(line)),
    shape: () => turnShape(["--replay-user-messages"], {}, "s"),
    now: () => now,
    log: (line) => seen.log.push(line),
    ...over,
  });
  /** Moves the clock on and checks, as the timer would. */
  const after = (ms: number) => {
    now += ms;
    return sw.check();
  };
  /** When the looks armed now come. */
  const armed = () => timers.filter((t) => t.live).map((t) => t.at - now);
  /** Moves the clock to the next look and runs it. */
  const fire = () => {
    const next = timers.filter((t) => t.live).sort((a, b) => a.at - b.at)[0];
    if (!next) throw new Error("no look armed");
    now = next.at;
    next.live = false;
    next.fn();
  };
  return { sw, seen, state, after, armed, fire, wait: (ms: number) => (now += ms), installChanged: () => changed() };
}

describe("VersionSwitch", () => {
  test("ends claude once idle for the settle time with another version installed, once", () => {
    const { sw, seen, after } = rig();
    sw.inbound(userMsg("hi"));
    sw.outbound(assistant([{ type: "text", text: "hello" }]));
    expect(after(SETTLE_MS * 2)).toBe(false);
    sw.outbound(result);
    expect(after(SETTLE_MS - 1)).toBe(false);
    expect(after(1)).toBe(true);
    expect(sw.switching).toBe("1.0.0-new");
    expect(seen.ended).toBe(1);
    expect(seen.log[0]).toContain("1.0.0-new is installed");
    expect(after(SETTLE_MS)).toBe(false);
    expect(seen.ended).toBe(1);
  });

  test("stays while the install names this version, names none, or this binary isn't the install's", () => {
    const same = rig();
    same.state.installed = "1.0.0-old";
    expect(same.after(SETTLE_MS)).toBe(false);
    same.state.installed = undefined;
    expect(same.after(SETTLE_MS)).toBe(false);
    same.state.installed = "1.0.0-new";
    expect(same.after(0)).toBe(true);
    const unmanaged = rig({ self: undefined });
    expect(unmanaged.after(SETTLE_MS * 10)).toBe(false);
    expect(unmanaged.seen.ended).toBe(0);
  });

  test("background tasks past the result hold it, ambient ones don't; then claude's own turn holds it", () => {
    const { sw, after } = rig();
    sw.inbound(userMsg("start a subagent"));
    sw.outbound(tasks([{ task_id: "a", task_type: "local_agent", description: "sub" }, { task_id: "w", ambient: true }]));
    sw.outbound(result);
    expect(sw.holding()).toBe("background tasks");
    expect(after(SETTLE_MS * 10)).toBe(false);
    sw.outbound(tasks([{ task_id: "w", ambient: true }]));
    // claude takes up the task's end in a turn of its own, with no user message.
    sw.outbound(j({ type: "system", subtype: "init", session_id: "s" }));
    sw.outbound(j({ type: "stream_event", event: { type: "message_start" }, parent_tool_use_id: null, session_id: "s" }));
    expect(sw.holding()).toBe("a turn claude began");
    expect(after(SETTLE_MS * 10)).toBe(false);
    sw.outbound(result);
    expect(sw.holding()).toBeUndefined();
    expect(after(SETTLE_MS)).toBe(true);
  });

  test("a subagent's output and claude's notices are no turn of claude's own", () => {
    const { sw } = rig();
    sw.outbound(assistant([{ type: "text", text: "sub" }], "toolu_1"));
    sw.outbound(j({ type: "system", subtype: "task_progress", session_id: "s" }));
    sw.outbound(j({ type: "keep_alive" }));
    expect(sw.holding()).toBeUndefined();
  });

  test("messages folded into one turn hold it until a minute without the turn going on", () => {
    const { sw, after } = rig();
    sw.inbound(userMsg("one"));
    sw.inbound(userMsg("two"));
    sw.outbound(result);
    expect(sw.holding()).toBe("a turn");
    expect(after(59_000)).toBe(false);
    // claude still at it: the second message is its own turn after all.
    sw.outbound(assistant([{ type: "text", text: "two" }]));
    expect(after(120_000)).toBe(false);
    sw.outbound(result);
    expect(after(SETTLE_MS)).toBe(true);
  });

  test("a permission prompt holds it until answered; the app's own request, until claude answers or a minute passes", () => {
    const { sw, after } = rig();
    sw.outbound(j({ type: "control_request", request_id: "p1", request: { subtype: "can_use_tool", tool_name: "Write" } }));
    expect(sw.holding()).toBe("a request to the app");
    expect(after(SETTLE_MS * 10)).toBe(false);
    sw.inbound(j({ type: "control_response", response: { subtype: "success", request_id: "p1", response: { behavior: "allow" } } }));
    sw.inbound(j({ type: "control_request", request_id: "a1", request: { subtype: "get_context_usage" } }));
    expect(sw.holding()).toBe("a request to claude");
    sw.outbound(j({ type: "control_response", response: { subtype: "success", request_id: "a1", response: {} } }));
    expect(sw.holding()).toBeUndefined();
    // Requests and their answers aren't activity: the settle time runs from the last check that found the chat held.
    expect(after(SETTLE_MS)).toBe(true);
    const never = rig();
    never.sw.inbound(j({ type: "control_request", request_id: "a2", request: { subtype: "mcp_status" } }));
    expect(never.after(59_000)).toBe(false);
    expect(never.sw.holding()).toBe("a request to claude");
    expect(never.after(1_000)).toBe(false);
    expect(never.sw.holding()).toBeUndefined();
    expect(never.after(SETTLE_MS)).toBe(true);
  });

  test("CronCreate holds the chat on its version; one that failed doesn't; CronDelete lets it go", () => {
    const { sw, after } = rig();
    /** A turn that makes one call, with how it went. */
    const call = (id: string, name: string, input: object, failed = false) => {
      sw.inbound(userMsg(name));
      sw.outbound(assistant([{ type: "tool_use", id, name, input }]));
      sw.outbound(toolResult(id, failed));
      sw.outbound(result);
    };
    call("c1", "CronCreate", { cron: "7 * * * *", prompt: "x" }, true);
    expect(sw.holding()).toBeUndefined();
    call("c2", "CronCreate", { cron: "7 * * * *", prompt: "x" });
    expect(sw.holding()).toBe("scheduled prompts");
    expect(after(SETTLE_MS * 100)).toBe(false);
    call("d1", "CronDelete", { id: "nope" }, true);
    expect(sw.holding()).toBe("scheduled prompts");
    call("d2", "CronDelete", { id: "job" });
    expect(sw.holding()).toBeUndefined();
    expect(after(SETTLE_MS)).toBe(true);
  });

  test("a ScheduleWakeup holds it until its time and five minutes more; stop lets it go", () => {
    const wake = (sw: VersionSwitch, id: string, input: object) => {
      sw.inbound(userMsg("/loop"));
      sw.outbound(assistant([{ type: "tool_use", id, name: "ScheduleWakeup", input }]));
      sw.outbound(toolResult(id));
      sw.outbound(result);
    };
    const { sw, after } = rig();
    wake(sw, "w1", { delaySeconds: 1200, prompt: "x", reason: "r" });
    expect(sw.holding()).toBe("a scheduled wakeup");
    expect(after(1200_000 + 299_000)).toBe(false);
    expect(sw.holding()).toBe("a scheduled wakeup");
    expect(after(1_000)).toBe(false);
    expect(sw.holding()).toBeUndefined();
    expect(after(SETTLE_MS)).toBe(true);
    const stop = rig();
    wake(stop.sw, "w1", { delaySeconds: 1200, prompt: "x", reason: "r" });
    wake(stop.sw, "w2", { stop: true });
    expect(stop.sw.holding()).toBeUndefined();
  });

  test("commands running on this machine hold it", () => {
    const { state, after } = rig();
    state.commands = 1;
    expect(after(SETTLE_MS * 10)).toBe(false);
    state.commands = 0;
    expect(after(SETTLE_MS - 1)).toBe(false);
    expect(after(1)).toBe(true);
  });

  test("while claude ends, nothing more reaches it: a message is answered as not sent, a request with an error", () => {
    const { sw, seen, after } = rig();
    expect(after(SETTLE_MS)).toBe(true);
    expect(sw.inbound(userMsg("late"))).toBeNull();
    expect(seen.toApp.map((m) => m.type)).toEqual(["user", "assistant", "result"]);
    expect(seen.toApp[0].isReplay).toBe(true);
    expect(seen.toApp[2].result).toContain("1.0.0-new");
    expect(seen.toApp[2].result).toContain("Send it again");
    expect(seen.toApp[2].session_id).toBe("s");
    expect(sw.inbound(j({ type: "control_request", request_id: "r1", request: { subtype: "get_context_usage" } }))).toBeNull();
    expect(sw.inbound(j({ type: "control_request", request_id: "r2", request: { subtype: "interrupt" } }))).toBeNull();
    expect(seen.toApp.slice(3).map((m) => [m.response.request_id, m.response.subtype])).toEqual([["r1", "error"], ["r2", "success"]]);
    expect(sw.inbound(j({ type: "keep_alive" }))).toBeNull();
  });

  test("says it in Chinese under a Chinese locale", () => {
    const { sw, seen, after } = rig({ zh: true });
    after(SETTLE_MS);
    sw.inbound(userMsg("late"));
    expect(seen.toApp[2].result).toContain("请重新发送");
  });
});

describe("VersionSwitch looks only when something happens", () => {
  test("once the chat has been idle for the settle time; after that only when the install changes", () => {
    const { sw, seen, state, armed, fire, wait, installChanged } = rig();
    state.installed = "1.0.0-old";
    sw.start();
    sw.inbound(userMsg("hi"));
    sw.outbound(assistant([{ type: "text", text: "hello" }]));
    expect(armed()).toEqual([]);
    sw.outbound(result);
    expect(armed()).toEqual([SETTLE_MS]);
    sw.outbound(j({ type: "keep_alive" }));
    expect(armed()).toEqual([SETTLE_MS]);
    fire();
    expect(sw.switching).toBeUndefined();
    expect(armed()).toEqual([]);
    wait(3_600_000);
    state.installed = "1.0.0-new";
    expect(armed()).toEqual([]);
    installChanged();
    expect(sw.switching).toBe("1.0.0-new");
    expect(seen.ended).toBe(1);
  });

  test("an update made during a turn is taken up when the chat has been idle for the settle time", () => {
    const { sw, seen, armed, fire } = rig();
    sw.start();
    sw.inbound(userMsg("update cc-remote"));
    sw.outbound(result);
    expect(armed()).toEqual([SETTLE_MS]);
    fire();
    expect(seen.ended).toBe(1);
  });

  test("the install changing before the settle time is up waits for it", () => {
    const { sw, armed, wait, installChanged } = rig();
    sw.start();
    sw.inbound(userMsg("hi"));
    sw.outbound(result);
    wait(10_000);
    installChanged();
    expect(sw.switching).toBeUndefined();
    expect(armed()).toEqual([SETTLE_MS - 10_000]);
  });

  test("activity after the result moves the end of the settle time: the look armed finds it too soon and arms again", () => {
    const { sw, armed, fire, wait } = rig();
    sw.inbound(userMsg("hi"));
    sw.outbound(result);
    wait(10_000);
    sw.outbound(tasks([]));
    expect(armed()).toEqual([SETTLE_MS - 10_000]);
    fire();
    expect(sw.switching).toBeUndefined();
    expect(armed()).toEqual([10_000]);
    fire();
    expect(sw.switching).toBe("1.0.0-new");
  });

  test("a command on this machine ending, which no line tells of, is looked at from then", () => {
    const { sw, state, armed, fire, wait } = rig();
    state.commands = 1;
    sw.inbound(userMsg("start the dev server"));
    sw.outbound(result);
    expect(armed()).toEqual([]);
    wait(3_600_000);
    state.commands = 0;
    sw.nudge();
    expect(armed()).toEqual([SETTLE_MS]);
    fire();
    expect(sw.switching).toBe("1.0.0-new");
  });

  test("a hold that ends by time is looked at then: a wakeup past its time, messages folded into a turn", () => {
    const wake = rig();
    wake.sw.inbound(userMsg("/loop"));
    wake.sw.outbound(assistant([{ type: "tool_use", id: "w1", name: "ScheduleWakeup", input: { delaySeconds: 600, prompt: "x", reason: "r" } }]));
    wake.sw.outbound(toolResult("w1"));
    wake.sw.outbound(result);
    expect(wake.armed()).toEqual([600_000 + 300_000]);
    wake.fire();
    expect(wake.sw.switching).toBe("1.0.0-new");
    const fold = rig();
    fold.sw.inbound(userMsg("one"));
    fold.sw.inbound(userMsg("two"));
    fold.sw.outbound(result);
    expect(fold.armed()).toEqual([60_000]);
    fold.fire();
    expect(fold.sw.switching).toBe("1.0.0-new");
  });

  test("nothing is armed or watched for a binary that isn't the install's", () => {
    const { sw, armed, installChanged } = rig({ self: undefined });
    sw.start();
    sw.inbound(userMsg("hi"));
    sw.outbound(result);
    expect(armed()).toEqual([]);
    installChanged();
    expect(sw.switching).toBeUndefined();
  });
});

describe("managedSelf and installedVersion", () => {
  const home = join(dir, "layout-home");
  const l = layout({ HOME: home }, "darwin");
  const exe = join(dir, "exe");
  beforeAll(() => {
    writeFileSync(exe, "");
    for (const v of ["1.0.0-a", "1.0.0-b"]) mkdirSync(join(l.versions, v), { recursive: true });
    symlinkSync(exe, join(l.versions, "1.0.0-a", "cc-remote"));
    writeFileSync(join(l.versions, "1.0.0-b", "cc-remote"), "");
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    symlinkSync(join(l.versions, "1.0.0-a", "cc-remote"), l.stable);
  });

  test("this binary counts only as the install's file of its own version", () => {
    expect(managedSelf(l, "1.0.0-a", exe)).toBe("1.0.0-a");
    expect(managedSelf(l, "1.0.0-b", exe)).toBeUndefined();
    expect(managedSelf(l, "1.0.0-a", join(dir, "elsewhere"))).toBeUndefined();
  });

  test("the install's version is the one the stable path names, as it moves", () => {
    expect(installedVersion(l)).toBe("1.0.0-a");
    const temp = `${l.stable}.new`;
    symlinkSync(join(l.versions, "1.0.0-b", "cc-remote"), temp);
    renameSync(temp, l.stable);
    expect(installedVersion(l)).toBe("1.0.0-b");
    expect(installedVersion(layout({ HOME: join(dir, "nobody") }, "darwin"))).toBeUndefined();
  });

  test("watchInstall tells of the stable path being switched, not of other files beside it", async () => {
    let told = 0;
    const stop = watchInstall(l)(() => told++);
    // macOS may tell of changes made just before the watch began, such as the last test's switch.
    await Bun.sleep(500);
    told = 0;
    writeFileSync(join(home, ".local", "bin", "other-tool"), "");
    await Bun.sleep(300);
    expect(told).toBe(0);
    const temp = join(home, ".local", "bin", ".cc-remote.new.1");
    symlinkSync(join(l.versions, "1.0.0-a", "cc-remote"), temp);
    renameSync(temp, l.stable);
    for (const until = Date.now() + 3_000; !told && Date.now() < until;) await Bun.sleep(25);
    expect(told).toBeGreaterThan(0);
    stop();
    expect(watchInstall(layout({ HOME: join(dir, "nobody") }, "darwin"))(() => told++)).toBeFunction();
  });
});

describe("cc-remote claude moves to a newly installed version", () => {
  const SPAWNS = 60_000;
  const host = fakeHost(join(dir, "host"));
  const home = ownHome(join(dir, "home"));
  const work = join(dir, "work");
  const claudeLog = join(dir, "claude.log");
  const l = layout(home.env, process.platform);
  const ORCA = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--permission-prompt-tool", "stdio",
    "--permission-mode", "default", "--include-partial-messages", "--session-id=741f7a4e-c84b-4612-a796-478b87521238", "--replay-user-messages"];

  /** This bun as the install's binary of cc-remote's version, as a managed install's chat runs it, and another version beside it. */
  const install = (version: string) => {
    rmSync(l.stable, { force: true });
    symlinkSync(join(l.versions, version, "cc-remote"), l.stable);
  };
  beforeAll(() => {
    mkdirSync(work, { recursive: true });
    mkdirSync(join(l.versions, pkg.version), { recursive: true });
    mkdirSync(join(l.versions, "9.9.9"), { recursive: true });
    symlinkSync(realpathSync(process.execPath), join(l.versions, pkg.version, "cc-remote"));
    writeFileSync(join(l.versions, "9.9.9", "cc-remote"), "");
    mkdirSync(join(home.env.HOME, ".local", "bin"), { recursive: true });
  });

  function session(extra: Record<string, string> = {}) {
    writeFileSync(claudeLog, "");
    host.reset();
    const env = { ...Bun.env, ...host.env, ...home.env, CC_REMOTE_RECONNECT_GRACE: "0", CLAUDE_CODE_FROM_SDK: "1", FAKE_CLAUDE_STREAM: claudeLog,
      FAKE_AUTH_STATUS: "in", CC_REMOTE_LANG: "en", CC_REMOTE_NO_UPDATE_CHECK: "1", CC_REMOTE_SWITCH_SECONDS: "0.3", ...extra };
    const proc = Bun.spawn([process.execPath, MAIN, "--host", "box", "claude", ...ORCA], { cwd: work, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const lines: any[] = [];
    let stderr = "";
    void (async () => {
      let buffer = "";
      for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
        buffer += Buffer.from(chunk).toString();
        for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
          lines.push(JSON.parse(buffer.slice(0, nl)));
          buffer = buffer.slice(nl + 1);
        }
      }
    })();
    void (async () => { for await (const c of proc.stderr as unknown as AsyncIterable<Uint8Array>) stderr += Buffer.from(c).toString(); })();
    const send = (m: object) => proc.stdin.write(`${JSON.stringify(m)}\n`);
    const seen = async (match: (m: any) => boolean) => {
      for (const until = Date.now() + 20_000; Date.now() < until; await Bun.sleep(25)) if (lines.some(match)) return;
      throw new Error(`not seen; got:\n${lines.map((m) => JSON.stringify(m)).join("\n")}\n${stderr}`);
    };
    /** Opens the chat and runs one message to its result. */
    const turn = async () => {
      send({ type: "control_request", request_id: "init", request: { subtype: "initialize", hooks: {} } });
      await seen((m) => m.type === "control_response" && m.response?.request_id === "init");
      send(JSON.parse(userMsg("first")));
      await seen((m) => m.type === "result" && m.result === "ran: first");
    };
    return { proc, turn, stderr: () => stderr };
  }

  const claudeEnded = () => readFileSync(claudeLog, "utf8").split("\n").includes("exit");

  test("stays while the install names its version; once another is installed, ends idle as a closed chat does", async () => {
    install(pkg.version);
    const s = session();
    await s.turn();
    await Bun.sleep(1_500);
    expect(s.proc.exitCode).toBeNull();
    install("9.9.9");
    expect(await s.proc.exited).toBe(0);
    expect(s.stderr()).toContain("9.9.9 is installed");
    // claude read the end of its input and ended by itself.
    expect(claudeEnded()).toBe(true);
  }, SPAWNS);

  test("CC_REMOTE_NO_UPDATE_SWITCH=1 keeps the chat on its version", async () => {
    install(pkg.version);
    const s = session({ CC_REMOTE_NO_UPDATE_SWITCH: "1" });
    await s.turn();
    install("9.9.9");
    await Bun.sleep(1_500);
    expect(s.proc.exitCode).toBeNull();
    s.proc.stdin.end();
    expect(await s.proc.exited).toBe(0);
    expect(existsSync(claudeLog)).toBe(true);
  }, SPAWNS);
});
