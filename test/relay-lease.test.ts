import { afterAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RelayClient } from "../src/relay";

// relay.py's activity lease, as vm-on-demand's docs/superpowers/specs/2026-12-04-activity-lease.md
// asks of it, on a run folder of the test's own (VM_ON_DEMAND_RUN_DIR) and a fake claude.

const RELAY = join(import.meta.dir, "..", "src", "relay.py");
const dir = realpathSync(mkdtempSync(join(tmpdir(), "cc-remote-lease-")));
const holders: ChildProcess[] = [];
afterAll(() => {
  for (const h of holders) h.kill("SIGKILL");
  // A case that failed half way may have left a daemon running; each names its pid in its run folder.
  for (const home of readdirSync(dir).filter((n) => n.startsWith("home-"))) {
    const runs = join(dir, home, ".cc-remote", "run");
    for (const run of existsSync(runs) ? readdirSync(runs) : []) {
      try {
        process.kill(Number(readFileSync(join(runs, run, "pid"), "utf8")), "SIGTERM");
      } catch {}
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

const SPAWNS = 30_000;
const text = (s: string) => new TextEncoder().encode(s);
const decode = (b: Uint8Array) => new TextDecoder().decode(b);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const EN_STOPPING = "The host is shutting down after being idle, so this message was not run. Send it again in a minute: cc-remote will start the host again.";
const ZH_STOPPING = "主机空闲后正在停机，这条消息没有执行。请稍等一分钟后重新发送，cc-remote 会再次开机。";
const failed = (reason: string) => `cc-remote could not register this turn with the host's idle shutdown service (${reason}), so this message was not run. Send it again.`;

/** The interpreters to run the relay under: python3, and the system's own when it is another version (3.9 on macOS). */
const PYTHONS = (() => {
  const found = new Map<string, string>();
  for (const py of ["python3", "/usr/bin/python3"]) {
    try {
      const r = Bun.spawnSync([py, "-S", "-c", "import sys; print(sys.version)"]);
      const version = r.stdout.toString().trim();
      if (r.exitCode === 0 && !found.has(version)) found.set(version, py);
    } catch {}
  }
  return [...found].map(([version, py]) => ({ py, version: version.split(" ")[0]! }));
})();

/**
 * A fake claude. For each user message it says whether a lease is locked as it gets it (as the
 * idle shutdown checks: flock on an fd of its own), then answers with a result, except for "hold",
 * which it leaves running, and "late", which answers the turn before it, writes more, and only
 * later answers itself. A control_response (a permission answer) gets a result; a "poke" ends the
 * line it starts with FAKE_PARTIAL. Its input goes to FAKE_IN, its output to FAKE_OUT as well.
 * "bg", "queue", "ambient" and "left" play out background tasks as claude 2.1.346 reports them
 * (background_tasks_changed, task_* notices, a turn of its own when one ends), with probes of the
 * lease along the way.
 */
const FAKE = join(dir, "claude.py");
writeFileSync(FAKE, String.raw`
import fcntl, json, os, sys, time

leases = os.path.join(os.environ.get("VM_ON_DEMAND_RUN_DIR", "/nonexistent"), "leases")

def held():
    n = 0
    for name in (os.listdir(leases) if os.path.isdir(leases) else []):
        if name.startswith(".") or not name.endswith(".lease"):
            continue
        fd = os.open(os.path.join(leases, name), os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            n += 1
        finally:
            os.close(fd)
    return n

def notes():
    # The notes of the leases held, as the idle service's status shows them.
    found = []
    for name in (os.listdir(leases) if os.path.isdir(leases) else []):
        if name.startswith(".") or not name.endswith(".lease"):
            continue
        fd = os.open(os.path.join(leases, name), os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            found.append(json.loads(os.read(fd, 4096).decode())["note"])
        finally:
            os.close(fd)
    return sorted(found)

def say(obj, end="\n"):
    line = (obj if isinstance(obj, str) else json.dumps(obj)) + end
    with open(os.environ["FAKE_OUT"], "a") as f:
        f.write(line)
    sys.stdout.write(line)
    sys.stdout.flush()

def bg(tasks):
    say({"type": "system", "subtype": "background_tasks_changed", "tasks": tasks, "session_id": "sess-init"})

def probe(text):
    # Time for the relay to read what came before.
    time.sleep(0.4)
    say({"type": "probe", "text": text, "held": held(), "notes": notes(), "pid": os.getpid()})

def own(text):
    say({"type": "system", "subtype": "init", "session_id": "sess-init"})
    say({"type": "assistant", "parent_tool_use_id": None, "message": {"content": [{"type": "text", "text": text}]}})

def result(text):
    say({"type": "result", "subtype": "success", "result": text, "session_id": "sess-init"})
    if os.environ.get("FAKE_IDLE"):
        say({"type": "system", "subtype": "session_state_changed", "state": "idle", "session_id": "sess-init"})

if os.environ.get("FAKE_INIT") != "0":
    say({"type": "system", "subtype": "init", "session_id": "sess-init"})
if os.environ.get("FAKE_PARTIAL"):
    say('{"type":"system","subtype":"partial"', end="")

while True:
    raw = sys.stdin.buffer.readline()
    if not raw:
        break
    with open(os.environ["FAKE_IN"], "ab") as f:
        f.write(raw)
    msg = json.loads(raw)
    if msg.get("type") == "poke":
        say("}")
    elif msg.get("type") == "control_response":
        result("answered")
    elif msg.get("type") == "user":
        word = msg["message"]["content"]
        say({"type": "probe", "text": word, "held": held(), "pid": os.getpid()})
        if word == "bg":
            # A subagent in the background runs past the turn's result, says things, and ends; claude
            # takes up its end in a turn of its own.
            bg([{"task_id": "t1", "task_type": "local_agent", "description": "sub"}])
            say({"type": "system", "subtype": "task_started", "task_id": "t1", "is_backgrounded": True})
            result("bg")
            probe("bg running")
            say({"type": "assistant", "parent_tool_use_id": "toolu_1", "message": {"content": [{"type": "text", "text": "sub at work"}]}})
            say({"type": "system", "subtype": "task_progress", "task_id": "t1"})
            probe("sub said")
            say({"type": "system", "subtype": "task_notification", "task_id": "t1", "status": "completed"})
            bg([])
            probe("bg ended")
            own("taking it up")
            probe("own turn")
            result("own")
            probe("own ended")
            continue
        if word == "queue":
            # A user message comes while claude is at a turn of its own: that turn's result doesn't answer it.
            bg([{"task_id": "t3", "task_type": "local_bash"}])
            result("queue")
            bg([])
            own("taking it up")
            probe("own turn 2")
            raw = sys.stdin.buffer.readline()
            with open(os.environ["FAKE_IN"], "ab") as f:
                f.write(raw)
            nxt = json.loads(raw)["message"]["content"]
            result("own 2")
            probe("waiting " + nxt)
            result(nxt)
            probe("all answered")
            continue
        if word == "ambient":
            bg([{"task_id": "w1", "task_type": "monitor", "ambient": True}])
            result("ambient")
            probe("watching")
            continue
        if word == "left":
            bg([{"task_id": "t2", "task_type": "local_bash", "description": "a server\nthat " + "runs and runs " * 6}])
            result("left")
            probe("left running")
            continue
        if word == "late":
            result("hold")
            time.sleep(0.3)
            say({"type": "assistant", "message": {"content": [{"type": "text", "text": "still at it"}]}})
            time.sleep(float(os.environ.get("FAKE_LATE", "2")))
        if word != "hold":
            result(word)
`);

/** A user message as the SDK writes one. */
const user = (content: string, more: Record<string, unknown> = {}) =>
  `${JSON.stringify({ type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: "", ...more })}\n`;

/** The whole lines of claude's output that arrived, parsed. */
const parsed = (out: string): any[] =>
  out.split("\n").slice(0, -1).map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return { raw: l };
    }
  });

/** A run folder as vm-on-demand's tmpfiles rule makes it: leases/ and host.lock, or neither. */
function runDir(managed = true) {
  const run = mkdtempSync(join(dir, "run-"));
  if (managed) {
    mkdirSync(join(run, "leases"));
    writeFileSync(join(run, "host.lock"), "");
  }
  return run;
}

const LOCKS = String.raw`
import fcntl, json, os, sys
d = sys.argv[1]
names = sorted(os.listdir(d)) if os.path.isdir(d) else []
held = free = 0
for n in names:
    if n.startswith(".") or not n.endswith(".lease"):
        continue
    fd = os.open(os.path.join(d, n), os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        free += 1
    except OSError:
        held += 1
    finally:
        os.close(fd)
print(json.dumps({"held": held, "free": free, "names": names}))
`;

/** The leases in a run folder, tried as the idle shutdown tries them. */
function leases(run: string): { held: number; free: number; names: string[] } {
  return JSON.parse(Bun.spawnSync(["python3", "-c", LOCKS, join(run, "leases")]).stdout.toString());
}

/** host.lock taken exclusively for `seconds`, as the idle shutdown takes it while it decides. */
async function lockHost(run: string, seconds: number) {
  const script = "import fcntl, os, sys, time\nfd = os.open(sys.argv[1], os.O_RDONLY)\nfcntl.flock(fd, fcntl.LOCK_EX)\nprint('locked', flush=True)\ntime.sleep(float(sys.argv[2]))";
  const child = spawn("python3", ["-c", script, join(run, "host.lock"), String(seconds)], { stdio: ["ignore", "pipe", "inherit"] });
  holders.push(child);
  await new Promise<void>((done) => child.stdout!.once("data", () => done()));
  return child;
}

/** The paths a process has open: /proc where there is one, else lsof. */
function openFiles(pid: number): string[] {
  if (existsSync(`/proc/${pid}/fd`)) {
    return readdirSync(`/proc/${pid}/fd`).flatMap((n) => {
      try {
        return [readlinkSync(`/proc/${pid}/fd/${n}`)];
      } catch {
        return [];
      }
    });
  }
  const out = Bun.spawnSync(["lsof", "-n", "-P", "-Fn", "-p", String(pid)]).stdout.toString();
  return out.split("\n").filter((l) => l.startsWith("n")).map((l) => l.slice(1));
}
const CAN_LIST = existsSync("/proc/self/fd") || Bun.which("lsof") !== null;

const until = async (check: () => boolean, ms = 10_000) => {
  for (const end = Date.now() + ms; !check();) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(20);
  }
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// What the caller's environment may have set that these cases set themselves.
const BASE_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !["VM_ON_DEMAND_RUN_DIR", "CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS", "CC_REMOTE_RELAY_FOLD_SECONDS"].includes(k)),
);

/** A home for the relay, and a way to talk to it as cc-remote does, over python's stdio (as in relay.test.ts). */
function host(py: string, env: Record<string, string>) {
  const home = mkdtempSync(join(dir, "home-"));
  const fakeIn = join(home, "claude-in");
  const fakeOut = join(home, "claude-out");
  const events = { out: "", exits: [] as [number | null, string | null][], hellos: 0 };
  const client = new RelayClient({
    output: (b) => (events.out += decode(b)),
    stderr: () => {},
    exit: (code, signal) => events.exits.push([code, signal]),
    hello: () => events.hellos++,
  });
  let current: ChildProcess | undefined;
  const open = (args: string[]) => {
    const child = spawn(py, ["-S", RELAY, ...args], { env: { ...BASE_ENV, HOME: home, FAKE_IN: fakeIn, FAKE_OUT: fakeOut, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    child.stderr!.resume();
    child.stdout!.on("data", (b: Buffer) => {
      if (current === child) client.receive(b);
    });
    current = child;
    client.connect((b) => child.stdin!.write(b));
    const closed = new Promise<number | null>((done) => child.on("close", (code) => done(code)));
    return { child, closed };
  };
  const drop = async (c: { child: ChildProcess; closed: Promise<unknown> }) => {
    client.disconnect();
    current = undefined;
    c.child.kill("SIGKILL");
    await c.closed;
  };
  const end = async (c: { closed: Promise<unknown> }) => {
    client.end();
    await until(() => events.exits.length > 0);
    await c.closed;
  };
  const daemon = (id: string) => Number(readFileSync(join(home, ".cc-remote", "run", id, "pid"), "utf8"));
  const lines = () => parsed(events.out);
  const results = () => lines().filter((l) => l.type === "result").map((l) => l.result as string);
  const probes = () => lines().filter((l) => l.type === "probe").map((l) => [l.text, l.held]);
  const claudeGot = () => (existsSync(fakeIn) ? readFileSync(fakeIn, "utf8") : "");
  return { home, events, client, open, drop, end, daemon, lines, results, probes, claudeGot, fakeOut };
}

for (const [index, { py, version }] of PYTHONS.entries()) {
  describe(`relay.py's activity lease, under Python ${version}`, () => {
    test("a host without leases/ gets none, and claude's stream goes through as it is", async () => {
      // host.lock and a stop intent, but no leases/: not a managed host, so neither counts.
      const run = runDir(false);
      writeFileSync(join(run, "host.lock"), "");
      writeFileSync(join(run, "stopping"), "");
      const h = host(py, { VM_ON_DEMAND_RUN_DIR: run });
      const first = h.open(["run", "n1", "--session", "s-n", "--grace", "30", "--", "python3", FAKE]);
      const one = user("one");
      h.client.write(text(one.slice(0, 15)));
      await Bun.sleep(100);
      h.client.write(text(one.slice(15)));
      await until(() => h.results().includes("one"));
      h.client.write(text(user("two")));
      await until(() => h.results().includes("two"));
      await h.end(first);
      expect(h.events.out).toBe(readFileSync(h.fakeOut, "utf8"));
      expect(h.claudeGot()).toBe(one + user("two"));
      expect(h.probes()).toEqual([["one", 0], ["two", 0]]);
      expect(existsSync(join(run, "leases"))).toBe(false);
      expect(h.events.exits).toEqual([[0, null]]);
    }, SPAWNS);

    test("holds a lease while claude has a turn, one for messages that overlap, and lets it go at the last result", async () => {
      const run = runDir();
      const h = host(py, { VM_ON_DEMAND_RUN_DIR: run });
      const first = h.open(["run", "l1", "--session", "s-1", "--grace", "30", "--", "python3", FAKE]);
      // A user message in two pieces: claude gets it whole, and only under a lease.
      const one = user("one");
      h.client.write(text(one.slice(0, 20)));
      await Bun.sleep(200);
      h.client.write(text(one.slice(20)));
      await until(() => h.results().includes("one"));
      expect(h.probes()).toEqual([["one", 1]]);
      // Let go by the time its result reaches cc-remote, and left for the idle shutdown to remove.
      expect(leases(run)).toMatchObject({ held: 0, free: 1 });
      const name = leases(run).names[0]!;
      expect(name).toMatch(/^relay\.\d+-[0-9a-f]{12}\.lease$/);
      expect(statSync(join(run, "leases", name)).mode & 0o777).toBe(0o644);
      const meta = JSON.parse(readFileSync(join(run, "leases", name), "utf8"));
      expect(meta).toMatchObject({ v: 1, kind: "relay", id: "session:s-1", pid: h.daemon("l1"), note: "cc-remote turn" });
      expect(typeof meta.started_at).toBe("number");

      // Two at once: the second rides on the first one's lease, which stays until both are answered.
      h.client.write(text(user("hold") + user("two")));
      await until(() => h.results().includes("two"));
      expect(h.probes().slice(1)).toEqual([["hold", 1], ["two", 1]]);
      expect(leases(run)).toMatchObject({ held: 1, free: 1 });
      // Other input isn't a turn, and goes straight through: here a permission answer ends "hold".
      h.client.write(text(`${JSON.stringify({ type: "control_response", response: {} })}\n`));
      await until(() => h.results().includes("answered"));
      expect(leases(run)).toMatchObject({ held: 0, free: 2 });
      await h.end(first);
      expect(h.claudeGot()).toBe(`${one}${user("hold")}${user("two")}${JSON.stringify({ type: "control_response", response: {} })}\n`);
      expect(leases(run).names.filter((n) => n.startsWith("."))).toEqual([]);
    }, SPAWNS);

    test("keeps the lease across a dropped connection and a permission wait, and lets it go when claude exits", async () => {
      const run = runDir();
      const h = host(py, { VM_ON_DEMAND_RUN_DIR: run });
      const first = h.open(["run", "r1", "--grace", "30", "--", "python3", FAKE]);
      h.client.write(text(user("hold")));
      await until(() => h.probes().length === 1);
      const daemon = h.daemon("r1");
      expect(leases(run).held).toBe(1);
      // Without --session, the run's id names it.
      expect(JSON.parse(readFileSync(join(run, "leases", leases(run).names[0]!), "utf8")).id).toBe("run:r1");
      await h.drop(first);
      await Bun.sleep(1500);
      expect(leases(run).held).toBe(1);
      const second = h.open(["attach", "r1"]);
      await until(() => h.events.hellos === 2);
      expect(leases(run).held).toBe(1);
      h.client.write(text(`${JSON.stringify({ type: "control_response", response: {} })}\n`));
      await until(() => h.results().includes("answered"));
      expect(leases(run)).toMatchObject({ held: 0, free: 1 });

      // claude exits in the middle of a turn while no one is attached: the daemon, still there for
      // cc-remote, lets the lease go.
      h.client.write(text(user("hold")));
      await until(() => h.probes().length === 2);
      expect(leases(run)).toMatchObject({ held: 1, free: 1 });
      const claude = h.lines().filter((l) => l.type === "probe")[1].pid as number;
      await h.drop(second);
      process.kill(claude, "SIGKILL");
      await until(() => leases(run).held === 0);
      expect(alive(daemon)).toBe(true);
      const third = h.open(["attach", "r1"]);
      await until(() => h.events.exits.length > 0);
      expect(h.events.exits).toEqual([[null, "SIGKILL"]]);
      await third.closed;
      expect(leases(run)).toMatchObject({ held: 0, free: 2 });
    }, SPAWNS);

    test("while the host stops, or the lease fails, claude never gets the message: cc-remote gets an end of turn instead", async () => {
      // Shutting down, plain claude, --session and no init line from claude.
      const run = runDir();
      writeFileSync(join(run, "stopping"), "");
      const a = host(py, { VM_ON_DEMAND_RUN_DIR: run, FAKE_INIT: "0" });
      const first = a.open(["run", "s1", "--session", "s-opt", "--grace", "30", "--", "python3", FAKE]);
      a.client.write(text(user("go", { uuid: "u-1", session_id: "from-frame" })));
      await until(() => a.results().length === 1);
      const got = a.lines();
      expect(got.map((l) => l.type)).toEqual(["assistant", "result"]);
      expect(got[0]).toEqual({
        type: "assistant",
        message: {
          id: expect.stringMatching(/^msg_ccr_[0-9a-f]{24}$/), type: "message", role: "assistant", model: "<synthetic>",
          content: [{ type: "text", text: EN_STOPPING }], stop_reason: "end_turn", stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        },
        parent_tool_use_id: null, session_id: "s-opt", uuid: expect.stringMatching(UUID),
      });
      expect(got[1]).toEqual({
        type: "result", subtype: "success", is_error: false, duration_ms: 0, duration_api_ms: 0, num_turns: 0, result: EN_STOPPING,
        stop_reason: "end_turn", session_id: "s-opt", total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        modelUsage: {}, permission_denials: [], uuid: expect.stringMatching(UUID),
      });
      await until(() => a.client.unacknowledged === 0);
      expect(a.claudeGot()).toBe("");
      expect(leases(run).names).toEqual([]);
      // Taking leases again: the next message goes through.
      unlinkSync(join(run, "stopping"));
      a.client.write(text(user("again")));
      await until(() => a.results().includes("again"));
      expect(a.probes()).toEqual([["again", 1]]);
      expect(a.claudeGot()).toBe(user("again"));
      expect(leases(run)).toMatchObject({ held: 0, free: 1 });
      await a.end(first);

      // In Chinese, to a claude that emits state changes and replays user messages, after its init line.
      const run2 = runDir();
      writeFileSync(join(run2, "stopping"), "");
      const b = host(py, { VM_ON_DEMAND_RUN_DIR: run2 });
      const second = b.open(["run", "s2", "--session", "s-opt", "--lang", "zh", "--grace", "30", "--",
        "env", "CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1", "python3", FAKE, "--replay-user-messages"]);
      await until(() => b.lines().length === 1);
      b.client.write(text(user("go", { uuid: "u-2", session_id: "from-frame" })));
      await until(() => b.results().length === 1);
      await until(() => b.lines().length === 6);
      const zh = b.lines().slice(1);
      expect(zh.map((l) => [l.type, l.subtype ?? null, l.state ?? null])).toEqual([
        ["system", "session_state_changed", "running"], ["user", null, null], ["assistant", null, null], ["result", "success", null],
        ["system", "session_state_changed", "idle"],
      ]);
      expect(zh[1]).toEqual({ type: "user", message: { role: "user", content: "go" }, parent_tool_use_id: null, session_id: "sess-init", uuid: "u-2", isReplay: true });
      expect(zh[2].message.content).toEqual([{ type: "text", text: ZH_STOPPING }]);
      expect(zh[3].result).toBe(ZH_STOPPING);
      for (const l of zh) expect(l.session_id).toBe("sess-init");
      for (const l of [zh[0], zh[2], zh[3], zh[4]]) expect(l.uuid).toMatch(UUID);
      expect(b.claudeGot()).toBe("");
      await b.end(second);

      // host.lock missing: the lease fails, and says why. State changes as the daemon's own environment asks.
      const run3 = runDir();
      unlinkSync(join(run3, "host.lock"));
      const c = host(py, { VM_ON_DEMAND_RUN_DIR: run3, FAKE_INIT: "0", CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1" });
      const third = c.open(["run", "s3", "--grace", "30", "--", "python3", FAKE]);
      c.client.write(text(user("go", { session_id: "from-frame" })));
      await until(() => c.lines().length === 4);
      const failure = c.lines();
      expect(failure.map((l) => [l.type, l.state ?? null])).toEqual([["system", "running"], ["assistant", null], ["result", null], ["system", "idle"]]);
      expect(failure[2].result).toBe(failed("cannot open host.lock: No such file or directory"));
      for (const l of failure) expect(l.session_id).toBe("from-frame");
      expect(c.claudeGot()).toBe("");
      await c.end(third);
    }, SPAWNS);

    test("ends a refused turn only where a line of claude's own ends", async () => {
      const run = runDir();
      writeFileSync(join(run, "stopping"), "");
      const h = host(py, { VM_ON_DEMAND_RUN_DIR: run, FAKE_PARTIAL: "1" });
      const first = h.open(["run", "p1", "--session", "s-p", "--grace", "30", "--", "python3", FAKE]);
      await until(() => h.events.out.endsWith('"subtype":"partial"'));
      h.client.write(text(user("go")));
      await until(() => h.client.unacknowledged === 0);
      await Bun.sleep(300);
      expect(h.events.out.endsWith('"subtype":"partial"')).toBe(true);
      h.client.write(text('{"type":"poke"}\n'));
      await until(() => h.results().length === 1);
      expect(h.lines().map((l) => [l.type, l.subtype ?? null])).toEqual([["system", "init"], ["system", "partial"], ["assistant", null], ["result", "success"]]);
      expect(h.results()).toEqual([EN_STOPPING]);
      await h.end(first);
    }, SPAWNS);

    test("keeps the lease while claude's background tasks run past its result, and for the turns it begins itself", async () => {
      const run = runDir();
      const h = host(py, { VM_ON_DEMAND_RUN_DIR: run });
      const first = h.open(["run", "b1", "--session", "s-b", "--grace", "30", "--", "python3", FAKE]);
      h.client.write(text(user("bg")));
      await until(() => h.probes().length === 6);
      // Held after the result while the subagent runs, its own output and notices aside; free once it
      // ends; held again for the turn claude begins to take its end up, and free at that turn's result.
      expect(h.probes()).toEqual([["bg", 1], ["bg running", 1], ["sub said", 1], ["bg ended", 0], ["own turn", 1], ["own ended", 0]]);
      // The note says what holds the lease now, for vm-on-demand status: rewritten in place, whole JSON.
      const said = () => h.lines().filter((l) => l.type === "probe" && l.notes).map((l) => [l.text, l.notes]);
      expect(said()).toEqual([
        ["bg running", ["cc-remote background: sub"]],
        ["sub said", ["cc-remote background: sub"]],
        ["bg ended", []],
        ["own turn", ["cc-remote turn by claude"]],
        ["own ended", []],
      ]);
      const notes = () => leases(run).names.map((n) => JSON.parse(readFileSync(join(run, "leases", n), "utf8")).note).sort();
      expect(leases(run)).toMatchObject({ held: 0, free: 2 });
      expect(notes()).toEqual(["cc-remote background: sub", "cc-remote turn by claude"]);

      // A user message during claude's own turn waits for a result of its own.
      h.client.write(text(user("queue")));
      await until(() => h.probes().length === 8);
      h.client.write(text(user("two")));
      await until(() => h.probes().length === 10);
      expect(h.probes().slice(6)).toEqual([["queue", 1], ["own turn 2", 1], ["waiting two", 1], ["all answered", 0]]);
      // A user's turn comes first in the note, and a task without a description goes by its type.
      expect(said().slice(5)).toEqual([["own turn 2", ["cc-remote turn by claude"]], ["waiting two", ["cc-remote turn"]], ["all answered", []]]);
      expect(h.results().slice(-3)).toEqual(["queue", "own 2", "two"]);

      // Ambient tasks, such as watchers, are not work.
      h.client.write(text(user("ambient")));
      await until(() => h.probes().length === 12);
      expect(h.probes().slice(10)).toEqual([["ambient", 1], ["watching", 0]]);

      // A task still running when claude exits ends with it, and so does the lease.
      h.client.write(text(user("left")));
      await until(() => h.probes().length === 14);
      expect(h.probes().slice(12)).toEqual([["left", 1], ["left running", 1]]);
      expect(leases(run).held).toBe(1);
      // A long description on one line, cut short.
      const long = `a server that ${"runs and runs ".repeat(6)}`.trim();
      expect(said().at(-1)).toEqual(["left running", [`cc-remote background: ${long.slice(0, 59)}\u2026`]]);
      await h.end(first);
      expect(leases(run).held).toBe(0);
    }, SPAWNS);

    test("lets the lease go when claude folded a message into its turn, and not while claude is still at it", async () => {
      const run = runDir();
      const h = host(py, { VM_ON_DEMAND_RUN_DIR: run, CC_REMOTE_RELAY_FOLD_SECONDS: "1", FAKE_LATE: "2.5", FAKE_IDLE: "1" });
      const first = h.open(["run", "f1", "--grace", "30", "--", "python3", FAKE]);
      // Two messages and one result, then only the state change claude writes when idle.
      h.client.write(text(user("hold") + user("go")));
      await until(() => h.results().includes("go"));
      const answered = Date.now();
      expect(leases(run).held).toBe(1);
      await until(() => leases(run).held === 0, 5_000);
      expect(Date.now() - answered).toBeGreaterThanOrEqual(700);

      // Output after the result: claude is still at it, past the wait, until its own result.
      h.client.write(text(user("hold") + user("late")));
      await until(() => h.results().filter((r) => r === "hold").length === 1);
      await Bun.sleep(1800);
      expect(leases(run).held).toBe(1);
      await until(() => h.results().includes("late"));
      expect(leases(run)).toMatchObject({ held: 0, free: 2 });
      await h.end(first);
    }, SPAWNS);

    test.skipIf(!CAN_LIST)("the lease is open in the daemon only, not in claude or a command the daemon runs", async () => {
      const run = runDir();
      const h = host(py, { VM_ON_DEMAND_RUN_DIR: run });
      const first = h.open(["run", "x1", "--grace", "30", "--", "python3", FAKE]);
      h.client.write(text(user("hold")));
      await until(() => h.probes().length === 1);
      expect(leases(run).held).toBe(1);
      // The listing does show it where it is.
      expect(openFiles(h.daemon("x1")).some((p) => p.includes("/leases/relay."))).toBe(true);
      const claude = h.lines().find((l) => l.type === "probe").pid as number;
      expect(openFiles(claude).filter((p) => p.includes("/leases/"))).toEqual([]);
      // Started while the daemon holds the lease.
      const r = await h.client.exec("if [ -d /proc/$$/fd ]; then ls -l /proc/$$/fd; else lsof -n -P -Fn -p $$; fi");
      expect(r.code).toBe(0);
      expect(decode(r.out)).not.toBe("");
      expect(decode(r.out)).not.toContain("/leases/");
      await h.end(first);
      expect(leases(run)).toMatchObject({ held: 0, free: 1 });
    }, SPAWNS);

    // Ten seconds of waiting: under one interpreter only.
    test.skipIf(index > 0)("waits for host.lock while the idle shutdown holds it, and refuses the turn when it stays locked", async () => {
      const run = runDir();
      const h = host(py, { VM_ON_DEMAND_RUN_DIR: run });
      const first = h.open(["run", "w1", "--grace", "30", "--", "python3", FAKE]);
      await until(() => h.events.hellos === 1);
      await lockHost(run, 1);
      const asked = Date.now();
      h.client.write(text(user("one")));
      await until(() => h.results().includes("one"));
      expect(Date.now() - asked).toBeGreaterThanOrEqual(500);
      expect(h.probes()).toEqual([["one", 1]]);
      const holder = await lockHost(run, 20);
      const again = Date.now();
      h.client.write(text(user("two")));
      await until(() => h.results().length === 2, 15_000);
      expect(Date.now() - again).toBeGreaterThanOrEqual(9_500);
      expect(h.results()[1]).toBe(failed("host.lock stayed locked for 10 seconds"));
      expect(h.probes()).toEqual([["one", 1]]);
      holder.kill("SIGKILL");
      await h.end(first);
    }, SPAWNS);
  });
}
