import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { forkSession, type SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { encodePlan, forkPlan, members, rebuildFork, refinePlan, type Run } from "../src/fork-history";
import { quote } from "../src/sh";
import { Redactor, resetRedaction } from "../src/redact";
import { projectKey } from "../src/sessions";
import { hostDir, launch } from "../src/ssh";
import { versionCache } from "../src/version";
import { fakeHost } from "./fakehost";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "cc-remote-fork-")));
const host = fakeHost(dir);
const hostConfig = join(dir, "host-config");
const localConfig = join(dir, "local-config");
const KEYS = ["CC_REMOTE_SSH", "FAKE_SSH_LOG", "FAKE_HOST_HOME", "FAKE_HOST_CONFIG", "FAKE_HOST_PATH", "FAKE_SSH_STDIN", "CLAUDE_CONFIG_DIR", "CC_REMOTE_FORK_REBUILD", "CC_REMOTE_FORK_REBUILD_MIN", "CC_REMOTE_RECONNECT_GRACE"];
const saved = Object.fromEntries(KEYS.map((k) => [k, Bun.env[k]]));
const savedCache = { ...versionCache };
const OFF = new Redactor(new Uint8Array(32), [], { on: false });

beforeAll(() => {
  for (const k of KEYS) delete Bun.env[k];
  Object.assign(Bun.env, host.env, { CLAUDE_CONFIG_DIR: localConfig, FAKE_HOST_CONFIG: hostConfig, CC_REMOTE_FORK_REBUILD_MIN: "0" });
});
beforeEach(() => {
  host.reset();
  resetRedaction(OFF);
  for (const k of ["FAKE_HOST_PATH", "FAKE_SSH_STDIN", "CC_REMOTE_FORK_REBUILD"]) delete Bun.env[k];
  versionCache.dir = mkdtempSync(join(dir, "cache-"));
});
afterAll(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete Bun.env[k];
    else Bun.env[k] = saved[k];
  }
  Object.assign(versionCache, savedCache);
  resetRedaction();
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
const uuid = (tag: string) => `${tag.padEnd(8, "0").slice(0, 8)}-0000-4000-8000-${String(++n).padStart(12, "0")}`;
/** Session ids the SDK accepts: hexadecimal. */
const TAGS: Record<string, string> = { parent00: "a1b2c3d4", plain000: "9e8d7c6b" };

/** A parent session's records: A → B → C → D, with B a tool's large output, as claude writes them. */
function parentRecords(session: string, cwd: string, big: string) {
  const [a, b, c, d] = [uuid("aaaaaaaa"), uuid("bbbbbbbb"), uuid("cccccccc"), uuid("dddddddd")];
  const at = (i: number) => new Date(Date.UTC(2026, 10, 20, 8, 0, i)).toISOString();
  const base = (u: string, parent: string | null, i: number) => ({ parentUuid: parent, isSidechain: false, userType: "external", cwd, sessionId: session, version: "2.1.330", gitBranch: "main", uuid: u, timestamp: at(i) });
  const records = [
    { ...base(a, null, 1), type: "user", message: { role: "user", content: "Read the log, then say \"done\" — ✓ {not a brace} [x] \\ 😀" }, promptId: "p1" },
    {
      ...base(b, a, 2), type: "user",
      message: { role: "user", content: [{ tool_use_id: "toolu_1", type: "tool_result", content: big }] },
      toolUseResult: { stdout: big, stderr: "", interrupted: false, isImage: false, n: 1e21, f: 0.5, neg: -0 },
      sourceToolAssistantUUID: a,
    },
    { ...base(c, b, 3), type: "assistant", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "done\n\twith tabs" }, { type: "tool_use", id: "toolu_2", name: "Write", input: { file_path: `${cwd}/notes.md`, content: "x" } }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 2 } }, requestId: "req_1" },
    { ...base(d, c, 4), type: "user", message: { role: "user", content: "what next?" } },
  ];
  return { records, a, b, c, d };
}

const lines = (records: unknown[]) => records.map((r) => `${JSON.stringify(r)}\n`).join("");
const put = (path: string, content: string | Uint8Array) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

let projects = 0;
/** A local project, and where its transcripts live here and on the host. */
function project() {
  const cwd = join(dir, `project-${++projects}`);
  mkdirSync(cwd, { recursive: true });
  const key = join(host.home, hostDir(cwd)).replace(/[^a-zA-Z0-9]/g, "-");
  return {
    cwd,
    local: (id: string) => join(localConfig, "projects", projectKey(cwd), `${id}.jsonl`),
    remote: (id: string) => join(hostConfig, "projects", key, `${id}.jsonl`),
    remoteDir: join(hostConfig, "projects", key),
  };
}

/** Forks `records` at `upTo` with the SDK, as Orca does: the child's records, written as Orca writes them. */
async function sdkFork(parent: string, records: unknown[], upTo: string) {
  let child: SessionStoreEntry[] = [];
  const result = await forkSession(parent, {
    upToMessageId: upTo,
    sessionStore: { load: async () => records as SessionStoreEntry[], append: async (_key, entries) => void (child = entries) },
  });
  return { id: result.sessionId, records: child as Record<string, any>[], text: lines(child) };
}

type Started = { code: number | null; out: string; channels: number };

/** Launches like the SDK resuming a session, and collects stdout, and the stderr of the whole run. */
async function resume(cwd: string, id: string, count = 1): Promise<{ runs: Started[]; err: string }> {
  let err = "";
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => ((err += chunk.toString()), true)) as typeof process.stderr.write;
  try {
    const one = async (): Promise<Started> => {
      const child = launch("box", cwd, ["--resume", id], {});
      child.stdin.end("hello\n");
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => (out += chunk));
      const ended = new Promise((done) => child.stdout.on("end", done));
      const code = await new Promise<number | null>((done) => child.on("exit", done));
      await ended;
      return { code, out, channels: child.channels };
    };
    return { runs: await Promise.all(Array.from({ length: count }, one)), err };
  } finally {
    process.stderr.write = write;
  }
}

/** The log line's fields: path=, rounds=, sent=, whole=, reused=. */
function logged(err: string): Record<string, string> {
  const line = err.split("\n").find((l) => l.startsWith("cc-remote: fork history"));
  if (!line) return {};
  return Object.fromEntries([...line.matchAll(/(\w+)=(\S+?)(?=[\s\]])/g)].map((m) => [m[1]!, m[2]!]));
}

/** What the host got on stdin over every channel, as recorded by the fake ssh. */
function wire(prefix: string): Buffer {
  const d = dirname(prefix);
  const base = prefix.slice(d.length + 1);
  return Buffer.concat(readdirSync(d).filter((f) => f.startsWith(`${base}.`)).map((f) => readFileSync(join(d, f))));
}

/** A tool output of `bytes`, random so nothing squeezes it, marked so it can be found. */
const bigOutput = (bytes: number, mark: string) => `${mark}\n${randomBytes(bytes / 2).toString("hex")}\n${mark}`;

describe("members", () => {
  test("splits a line into its top-level members, exactly, and refuses anything else", () => {
    const line = JSON.stringify({ a: "x,\"}y", b: [1, { c: "]" }], "k\"ey": null, d: -1.5e-7, e: true, f: {} });
    const got = members(line)!;
    expect(got.map((m) => m[0])).toEqual(["a", "b", "k\"ey", "d", "e", "f"]);
    expect(`{${got.map((m) => m[1]).join(",")}}`).toBe(line);
    expect(members("{}")).toEqual([]);
    for (const bad of ["[1]", "{\"a\":1", "{\"a\":1}x", "", "{\"a\" 1}"]) expect(members(bad)).toBeUndefined();
  });
});

describe("forkPlan", () => {
  test("names the parent and the records reused, and why it would rather send the transcript whole", async () => {
    const p = uuid(TAGS.parent00!);
    const { records, c } = parentRecords(p, "/w", "small output");
    const child = await sdkFork(p, records, c);
    const sent = new TextEncoder().encode(child.text);
    const parentBytes = new TextEncoder().encode(lines(records));
    for (const bad of ["../parent", "arbitrary metadata", child.id]) {
      const malformed = Buffer.from(child.text.replaceAll(p, bad));
      expect(forkPlan(child.id, malformed, () => { throw new Error("invalid parent lookup"); }, 0)).toHaveProperty("reason");
    }
    const plan = forkPlan(child.id, sent, (id) => (id === p ? parentBytes : undefined), 0);
    expect("reason" in plan).toBe(false);
    if ("reason" in plan) return;
    expect(plan.parent).toBe(p);
    // A, B and C each come from the parent; the title and the transcript's end go as they are.
    expect(plan.ops.filter((o) => o.kind === "F").map((o) => o.kind === "F" && o.from)).toEqual([records[0]!.uuid, records[1]!.uuid, c]);
    // What the SDK changed goes as it is; the rest is taken from the host's copy.
    const [first] = plan.ops.filter((o) => o.kind === "F");
    if (first?.kind !== "F") throw new Error("no reused line");
    expect([...first.copy]).toContain("message");
    expect([...first.copy]).not.toContain("uuid");
    expect([...first.copy]).not.toContain("forkedFrom");

    expect(forkPlan(child.id, sent, () => undefined, 0)).toEqual({ reason: "no local transcript of the parent" });
    expect(forkPlan(child.id, sent, () => parentBytes, sent.length + 1)).toEqual({ reason: "small" });
    // Fork metadata in a transcript that isn't the one --resume names is never used.
    const other = new TextEncoder().encode(child.text.replace(`"sessionId":"${child.id}"`, `"sessionId":"${p}"`));
    expect(forkPlan(child.id, other, () => parentBytes, 0)).toEqual({ reason: "transcript names another session" });
    expect(forkPlan(p, parentBytes, () => parentBytes, 0)).toEqual({ reason: "not a fork" });
    expect(forkPlan(child.id, new Uint8Array([0xff, 0xfe]), () => parentBytes, 0)).toEqual({ reason: "transcript is not UTF-8" });
    // A second plan sends as they are what the host said differs, and nothing when the report was cut.
    // The host's report for line 0: every member there as the plan has it, but `message`.
    const sha = (t: string) => createHash("sha256").update(t, "utf8").digest("hex").slice(0, 16);
    const line0 = plan.ops[0]!;
    if (line0.kind !== "F") throw new Error("the first line is reused");
    const there: [string, string][] = line0.members.map(([k, t]) => [k, k === "message" ? "0".repeat(16) : sha(t)]);
    const refined = refinePlan(plan, [[0, there]], 0)!;
    const op = refined.ops[0]!;
    if (op.kind !== "F") throw new Error("the line still takes members from the parent");
    expect([...op.copy]).not.toContain("message");
    expect([...op.copy].length).toBe([...line0.copy].length - 1);
    // The member that differs goes as it is, and nothing else of it grows.
    expect(encodePlan(refined).length).toBeGreaterThan(encodePlan(plan).length);
    // A host with no such record, or a report cut short, leaves nothing to reuse.
    expect(refinePlan(plan, [[0, null]], 0)!.ops[0]!.kind).toBe("L");
    expect(refinePlan(plan, [], 3)).toBeUndefined();
  });
});

describe("resuming a fork the host has never seen", () => {
  /** A parent here and on the host, and its SDK fork at C here. */
  async function setup(opts: { big?: number; hostParent?: (local: string, cwd: string) => string | undefined } = {}) {
    const where = project();
    const p = uuid(TAGS.parent00!);
    const mark = `CCR-BIG-${randomBytes(4).toString("hex")}`;
    const { records, a, b, c, d } = parentRecords(p, where.cwd, bigOutput(opts.big ?? 2 << 20, mark));
    const parentText = lines(records);
    put(where.local(p), parentText);
    const onHost = opts.hostParent ? opts.hostParent(parentText, where.cwd) : parentText;
    if (onHost !== undefined) put(where.remote(p), onHost);
    const child = await sdkFork(p, records, c);
    put(where.local(child.id), child.text);
    return { ...where, p, child, mark, uuids: { a, b, c, d } };
  }

  test("rebuilds it from the parent there: A, B and C without D, exactly as the upload would, without B's output on the wire", async () => {
    const s = await setup();
    Bun.env.FAKE_SSH_STDIN = join(dir, `stdin-${projects}`);
    const { runs, err } = await resume(s.cwd, s.child.id);
    expect(runs[0]!.code).toBe(0);
    expect(runs[0]!.out).toContain("hello\n");
    const rebuilt = readFileSync(s.remote(s.child.id), "utf8");
    expect(rebuilt).toBe(s.child.text);
    // The chain it resumes: A', B', C' from the parent, none from D, and the child's own ids.
    const records = rebuilt.trim().split("\n").map((l) => JSON.parse(l));
    expect(records.filter((r) => r.forkedFrom).map((r) => r.forkedFrom.messageUuid)).toEqual([s.uuids.a, s.uuids.b, s.uuids.c]);
    expect(records.every((r) => r.sessionId === s.child.id)).toBe(true);
    const last = records.filter((r) => r.type === "user" || r.type === "assistant").at(-1);
    expect(last.forkedFrom.messageUuid).toBe(s.uuids.c);
    expect(rebuilt).not.toContain(s.uuids.d);
    // The parent is as it was.
    expect(readFileSync(s.remote(s.p), "utf8")).toBe(readFileSync(s.local(s.p), "utf8"));

    const log = logged(err);
    expect(log).toMatchObject({ path: "rebuilt", rounds: "1", reused: "3", whole: String(Buffer.byteLength(s.child.text)) });
    expect(Number(log.sent)).toBeLessThan(Buffer.byteLength(s.child.text) / 100);
    const sentOver = wire(Bun.env.FAKE_SSH_STDIN);
    expect(sentOver.includes(s.mark)).toBe(false);
    expect(sentOver.length).toBeLessThan(Buffer.byteLength(s.child.text) / 100);
    // Nothing of the rebuild left behind, and the next start finds it.
    expect(readdirSync(join(host.home, ".cc-remote")).filter((f) => f.startsWith(".upload"))).toEqual([]);
    expect(readdirSync(s.remoteDir).sort()).toEqual([`${s.child.id}.jsonl`, `${s.p}.jsonl`].sort());
    expect((await resume(s.cwd, s.child.id)).runs[0]!.channels).toBe(1);
  });

  test("a host parent as claude there wrote it, the host folder for cwd and the local tools as mcp__cc__ names, is rebuilt in one round with nothing of it sent again", async () => {
    // What the mirror (proxy.ts) undid on the way back: the host's copy has them, this machine's doesn't.
    const asHost = (t: string, cwd: string) => t.replaceAll(JSON.stringify(cwd).slice(1, -1), join(host.home, hostDir(cwd))).replaceAll('"name":"Write"', '"name":"mcp__cc__Write"');
    const s = await setup({ hostParent: asHost });
    const there = readFileSync(s.remote(s.p), "utf8");
    expect(there).toContain(`${join(host.home, hostDir(s.cwd))}/notes.md`);
    expect(there).toContain('"name":"mcp__cc__Write"');
    expect(there).not.toBe(readFileSync(s.local(s.p), "utf8"));
    Bun.env.FAKE_SSH_STDIN = join(dir, `stdin-${projects}`);
    const { runs, err } = await resume(s.cwd, s.child.id);
    expect(runs[0]!.code).toBe(0);
    expect(readFileSync(s.remote(s.child.id), "utf8")).toBe(s.child.text);
    expect(logged(err)).toMatchObject({ path: "rebuilt", rounds: "1", reused: "3" });
    expect(wire(Bun.env.FAKE_SSH_STDIN).includes(s.mark)).toBe(false);
  });

  test("members that differ in a way the mirror doesn't explain are sent again, and only those", async () => {
    // The host's copy has the host folder for cwd, as claude there wrote it.
    const s = await setup({ hostParent: (t) => t.replaceAll(JSON.stringify(join(dir, `project-${projects}`)), JSON.stringify("/home/me/.cc-remote/ws/x")) });
    Bun.env.FAKE_SSH_STDIN = join(dir, `stdin-${projects}`);
    const { runs, err } = await resume(s.cwd, s.child.id);
    expect(runs[0]!.code).toBe(0);
    expect(readFileSync(s.remote(s.child.id), "utf8")).toBe(s.child.text);
    expect(logged(err)).toMatchObject({ path: "rebuilt", rounds: "2", reused: "3" });
    expect(wire(Bun.env.FAKE_SSH_STDIN).includes(s.mark)).toBe(false);
  });

  test("an ancestor that differs on the host, its uuid and count the same: that record goes as it is, and the child comes out right", async () => {
    let changedMark = "";
    const s = await setup({
      hostParent: (t) => {
        const rows = t.trim().split("\n").map((l) => JSON.parse(l));
        changedMark = `CHANGED-${randomBytes(4).toString("hex")}`;
        rows[1].toolUseResult.stdout = changedMark;
        rows[1].message.content[0].content = changedMark;
        return lines(rows);
      },
    });
    const { runs, err } = await resume(s.cwd, s.child.id);
    expect(runs[0]!.code).toBe(0);
    const rebuilt = readFileSync(s.remote(s.child.id), "utf8");
    expect(rebuilt).toBe(s.child.text);
    expect(rebuilt).not.toContain(changedMark);
    expect(rebuilt).toContain(s.mark);
    // The host named B as wrong; sending B's output as it is would be most of the transcript, so it
    // all went up whole after the first plan.
    expect(logged(err)).toMatchObject({ path: "whole", rounds: "1" });
    expect(err).toContain("too much of the parent differs");
  });

  test("an ancestor that differs in a small member: only that member goes again, and B's output never does", async () => {
    const s = await setup({
      hostParent: (t) => {
        const rows = t.trim().split("\n").map((l) => JSON.parse(l));
        rows[1].gitBranch = "feature/elsewhere";
        return lines(rows);
      },
    });
    Bun.env.FAKE_SSH_STDIN = join(dir, `stdin-${projects}`);
    const { runs, err } = await resume(s.cwd, s.child.id);
    expect(runs[0]!.code).toBe(0);
    const rebuilt = readFileSync(s.remote(s.child.id), "utf8");
    expect(rebuilt).toBe(s.child.text);
    expect(rebuilt).not.toContain("feature/elsewhere");
    expect(logged(err)).toMatchObject({ path: "rebuilt", rounds: "2", reused: "3" });
    expect(wire(Bun.env.FAKE_SSH_STDIN).includes(s.mark)).toBe(false);
  });

  test("a host parent unlike this one's goes up whole, and still comes out right", async () => {
    const s = await setup({ hostParent: (t) => t.replaceAll("\"version\":\"2.1.330\"", "\"version\":\"9.9.9\"").replaceAll("e", "E") });
    const { runs, err } = await resume(s.cwd, s.child.id);
    expect(runs[0]!.code).toBe(0);
    expect(readFileSync(s.remote(s.child.id), "utf8")).toBe(s.child.text);
    const log = logged(err);
    expect(log.path).toBe("whole");
    expect(err).toContain("sending the whole transcript");
  });

  test("goes up whole when it can't be rebuilt: no parent on the host, none here, no python3 there, turned off", async () => {
    const noHostParent = await setup({ hostParent: () => undefined });
    let r = await resume(noHostParent.cwd, noHostParent.child.id);
    expect(r.runs[0]!.code).toBe(0);
    expect(readFileSync(noHostParent.remote(noHostParent.child.id), "utf8")).toBe(noHostParent.child.text);
    expect(r.err).toContain("the host has no transcript of the parent");
    expect(logged(r.err)).toMatchObject({ path: "whole", rounds: "1" });

    const noLocalParent = await setup();
    rmSync(noLocalParent.local(noLocalParent.p));
    r = await resume(noLocalParent.cwd, noLocalParent.child.id);
    expect(readFileSync(noLocalParent.remote(noLocalParent.child.id), "utf8")).toBe(noLocalParent.child.text);
    expect(r.err).toContain("no local transcript of the parent");
    expect(logged(r.err)).toMatchObject({ path: "whole", rounds: "0", sent: "0" });

    const noPython = await setup();
    const bin = join(dir, `bin-${projects}`);
    mkdirSync(bin);
    for (const tool of ["sh", "mkdir", "ln", "mktemp", "rm", "rmdir", "mv", "tar", "sed", "pwd", "sleep", "printf", "cat", "env", "dirname", "ls", "chmod", "find", "touch", "ps", "grep", "tee"]) {
      const found = Bun.which(tool);
      if (found) writeFileSync(join(bin, tool), `#!/bin/sh\nexec ${found} "$@"\n`), chmodSync(join(bin, tool), 0o755);
    }
    Bun.env.FAKE_HOST_PATH = bin;
    r = await resume(noPython.cwd, noPython.child.id);
    delete Bun.env.FAKE_HOST_PATH;
    expect(r.runs[0]!.code).toBe(0);
    expect(readFileSync(noPython.remote(noPython.child.id), "utf8")).toBe(noPython.child.text);
    expect(r.err).toContain("no python3 3.6 or later on the host");

    const off = await setup();
    Bun.env.CC_REMOTE_FORK_REBUILD = "0";
    r = await resume(off.cwd, off.child.id);
    expect(readFileSync(off.remote(off.child.id), "utf8")).toBe(off.child.text);
    expect(r.err).not.toContain("fork history");
  });

  test("a plain resume and a new session are as before: no rebuild, no log", async () => {
    const where = project();
    const id = uuid(TAGS.plain000!);
    put(where.local(id), '{"type":"user","sessionId":"x"}\n');
    let r = await resume(where.cwd, id);
    expect(r.runs[0]!.channels).toBe(3);
    expect(readFileSync(where.remote(id), "utf8")).toBe('{"type":"user","sessionId":"x"}\n');
    expect(r.err).not.toContain("fork history");
    // A session the host has: one channel.
    r = await resume(where.cwd, id);
    expect(r.runs[0]!.channels).toBe(1);
  });

  test("under redaction the host's copy is what the upload would have put there, and no original value leaves", async () => {
    const SECRET = "zebracorp-internal";
    const r = new Redactor(new Uint8Array(32).fill(7), [{ kind: "name", text: SECRET }], { on: true });
    resetRedaction(r);
    const where = project();
    const p = uuid(TAGS.parent00!);
    const mark = `CCR-BIG-${randomBytes(4).toString("hex")}`;
    const { records, c } = parentRecords(p, where.cwd, `${bigOutput(2 << 20, mark)} ${SECRET}.example`);
    (records[0] as any).message.content = `deploy to ${SECRET} please`;
    const parentText = lines(records);
    put(where.local(p), parentText);
    // The host's parent is what its claude wrote: placeholders where this machine's values were.
    put(where.remote(p), new TextDecoder().decode(r.jsonLines(new TextEncoder().encode(parentText))));
    const child = await sdkFork(p, records, c);
    put(where.local(child.id), child.text);
    Bun.env.FAKE_SSH_STDIN = join(dir, `stdin-${projects}`);

    const { runs, err } = await resume(where.cwd, child.id);
    expect(runs[0]!.code).toBe(0);
    const expected = new TextDecoder().decode(r.jsonLines(new TextEncoder().encode(child.text)));
    const rebuilt = readFileSync(where.remote(child.id), "utf8");
    expect(rebuilt).toBe(expected);
    expect(rebuilt).not.toContain(SECRET);
    expect(rebuilt).toContain("ccr-name-");
    expect(logged(err).path).toBe("rebuilt");
    expect(err).not.toContain(SECRET);
    const sentOver = wire(Bun.env.FAKE_SSH_STDIN);
    expect(sentOver.includes(SECRET)).toBe(false);
    expect(sentOver.includes(mark)).toBe(false);
  });

  test("starts at once resume it once: one rebuild is put in place, the other finds it, neither overwrites", async () => {
    const s = await setup();
    const { runs, err } = await resume(s.cwd, s.child.id, 3);
    for (const r of runs) {
      expect(r.code).toBe(0);
      expect(r.out).toContain("hello\n");
    }
    expect(readFileSync(s.remote(s.child.id), "utf8")).toBe(s.child.text);
    const paths = err.split("\n").filter((l) => l.startsWith("cc-remote: fork history")).map((l) => /path=(\w+)/.exec(l)?.[1]);
    expect(paths.filter((p) => p === "rebuilt")).toHaveLength(1);
    expect(paths.length).toBeLessThanOrEqual(3);
    expect(existsSync(join(host.home, ".cc-remote", ".install-lock"))).toBe(false);
  });

  test("a writer outside the install lock can win final publication without losing its turn", async () => {
    const s = await setup();
    const dir = mkdtempSync(join(tmpdir(), "cc-fork-race-"));
    const wrapper = join(dir, "ln");
    writeFileSync(wrapper, `#!/bin/sh\nprintf winner > ${quote(s.remote(s.child.id))}\nexec ${quote(Bun.which("ln")!)} "$@"\n`, { mode: 0o755 });
    try {
      Bun.env.FAKE_HOST_PATH = `${dir}:${Bun.env.PATH}`;
      const r = await resume(s.cwd, s.child.id);
      expect(readFileSync(s.remote(s.child.id), "utf8")).toBe("winner");
      expect(logged(r.err)).toMatchObject({ path: "exists" });
    } finally {
      delete Bun.env.FAKE_HOST_PATH;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a child the host has already, with its new turns, is never touched", async () => {
    const s = await setup();
    const going = `${s.child.text}{"type":"user","sessionId":"${s.child.id}","uuid":"${uuid("newturn0")}","message":{"role":"user","content":"new turn on the host"}}\n`;
    put(s.remote(s.child.id), going);
    const { runs, err } = await resume(s.cwd, s.child.id);
    expect(runs[0]!.channels).toBe(1);
    expect(readFileSync(s.remote(s.child.id), "utf8")).toBe(going);
    expect(err).not.toContain("fork history");
  });

  test("a rebuild killed after writing its scratch copy leaves nothing claude reads; the retry puts the right one in place", async () => {
    const s = await setup();
    // A python3 that writes half the transcript where the rebuild writes it, then dies.
    const bin = join(dir, `crash-${projects}`);
    mkdirSync(bin);
    const real = Bun.which("python3")!;
    writeFileSync(join(bin, "python3"), `#!/bin/sh
case "$3" in *fork-history.ts*) printf '%s' "$(head -c 1000 ${JSON.stringify(s.local(s.child.id))})" > "$5"; kill -9 $$;; esac
exec ${real} "$@"
`);
    chmodSync(join(bin, "python3"), 0o755);
    // The rebuild alone, as the launch runs it, so nothing goes up whole after the crash.
    const sent = new TextEncoder().encode(s.child.text);
    const parent = (id: string) => (existsSync(s.local(id)) ? readFileSync(s.local(id)) : undefined);
    const folder = `"$HOME"/${quote(hostDir(s.cwd))}`;
    const run: Run = async (command, input) => {
      const p = Bun.spawn([host.ssh, "box", command], { stdin: input, stdout: "pipe", stderr: "pipe", env: process.env });
      const out = await new Response(p.stdout).text();
      return { code: await p.exited, out };
    };
    Bun.env.FAKE_HOST_PATH = `${bin}:${Bun.env.PATH}`;
    const crashed = await rebuildFork(s.child.id, sent, parent, `mkdir -p ${folder} && cd ${folder}`, run, { min: 0 });
    delete Bun.env.FAKE_HOST_PATH;
    expect(crashed).toMatchObject({ path: "whole", rounds: 1 });
    expect(crashed.reason).toContain("without an answer");
    // Nothing claude would read: no transcript, half or whole, and the scratch copy is gone.
    expect(existsSync(s.remote(s.child.id))).toBe(false);
    expect(readdirSync(s.remoteDir).filter((f) => f !== `${s.p}.jsonl`)).toEqual([]);
    expect(readdirSync(join(host.home, ".cc-remote")).filter((f) => f.startsWith(".upload"))).toEqual([]);
    // The retry rebuilds it.
    const retried = await rebuildFork(s.child.id, sent, parent, `mkdir -p ${folder} && cd ${folder}`, run, { min: 0 });
    expect(retried).toMatchObject({ path: "rebuilt", rounds: 1 });
    expect(readFileSync(s.remote(s.child.id), "utf8")).toBe(s.child.text);
    // Once there, another rebuild leaves it as it is, new turns and all.
    const going = `${s.child.text}{"type":"user","sessionId":"${s.child.id}"}\n`;
    writeFileSync(s.remote(s.child.id), going);
    expect(await rebuildFork(s.child.id, sent, parent, `mkdir -p ${folder} && cd ${folder}`, run, { min: 0 })).toMatchObject({ path: "exists" });
    expect(readFileSync(s.remote(s.child.id), "utf8")).toBe(going);

    // A scratch folder and a lock that a killed run left behind don't stop the next one, and aren't read.
    const s2 = await setup();
    put(join(host.home, ".cc-remote", ".upload-v1.99999", "0"), s2.child.text.slice(0, 500));
    mkdirSync(join(host.home, ".cc-remote", ".install-lock"), { recursive: true });
    const again = await resume(s2.cwd, s2.child.id);
    expect(again.runs[0]!.code).toBe(0);
    expect(logged(again.err).path).toBe("rebuilt");
    expect(readFileSync(s2.remote(s2.child.id), "utf8")).toBe(s2.child.text);
    rmSync(join(host.home, ".cc-remote", ".upload-v1.99999"), { recursive: true, force: true });
  }, 30_000);
});
