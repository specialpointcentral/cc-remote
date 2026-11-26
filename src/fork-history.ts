import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import script from "./fork-rebuild.py" with { type: "text" };
import { placedLine, rebuildScript } from "./host-files";
import { localTranscript } from "./sessions";

/**
 * A fork resumed on the host without its transcript, made there from its parent's instead of sent.
 *
 * An app such as Orca forks a session with the SDK's forkSession: the child's transcript is the
 * parent's chain up to the branch point, each record with a new uuid, links to match, the child's
 * sessionId and `forkedFrom: {sessionId, messageUuid}` naming the parent and the record it came
 * from. The host usually has that parent already, so instead of the whole transcript (tens of MB
 * for a long chat) cc-remote sends a plan: for each line of the child's transcript, the parent
 * record it came from and which of its members to take from the host's copy of that record, with
 * the rest as they are. The host rebuilds the transcript from it and keeps it only when it comes
 * out exactly, byte for byte, as the one the upload would have put there: the local transcript as
 * redaction sends it. A line that doesn't come out right is named with digests of the host's
 * members, and a second plan sends those members as they are. Whatever still doesn't add up, or
 * can't be tried (no python3 there, no parent there or here, not a fork), goes up whole as before.
 *
 * Nothing is trusted about the host's parent: it only supplies bytes, and the digests decide. The
 * metadata is the child's own transcript, the one `--resume` names, so it can't be another's.
 */

/** One line of the child's transcript, as the plan has it. */
type Op =
  | { kind: "L"; text: string }
  | { kind: "F"; from: string; digest: string; text: string; members: [key: string, text: string][]; copy: Set<string> };

/**
 * How this machine's copy of the parent came from the host's: what proxy.ts does to every
 * transcript line it writes back. The host does the same to the members it takes (see
 * fork-rebuild.py), so a member that differs only so costs nothing.
 */
export type Mirror = {
  /** Local tools, whose `mcp__cc__<name>` the mirror has as `<name>`. */
  names: string[];
  /** The host folder as it stands in a JSON string, replaced by `local`: the local folder, likewise. */
  host: string;
  local: string;
};

export type ForkPlan = {
  child: string;
  parent: string;
  ops: Op[];
  mirror?: Mirror;
  /** The transcript as the upload sends it: size and sha256. */
  size: number;
  sha256: string;
};

/** Why a fork's transcript goes up whole. */
export type Fallback = { reason: string };

/** Below this (bytes, as sent), a fork's transcript goes up whole: a rebuild's round trip costs more. */
const MIN_BYTES = 1 << 20;
/** A plan of more than this share of the transcript isn't worth it. */
const WORTH = 0.5;

const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** Where the whitespace JSON allows ends. */
function skip(s: string, i: number): number {
  while (i < s.length && (s[i] === " " || s[i] === "\t" || s[i] === "\n" || s[i] === "\r")) i++;
  return i;
}

/** The end of the JSON string starting at `i` (its opening quote), or -1. */
function stringEnd(s: string, i: number): number {
  for (let j = i + 1; j < s.length; j++) {
    const c = s.charCodeAt(j);
    if (c === 92) j++;
    else if (c === 34) return j + 1;
  }
  return -1;
}

/** The end of the JSON value starting at `i`, or -1. Brackets are counted, strings skipped. */
function valueEnd(s: string, i: number): number {
  const c = s[i];
  if (c === '"') return stringEnd(s, i);
  if (c === "{" || c === "[") {
    let depth = 0;
    for (let j = i; j < s.length; j++) {
      const d = s.charCodeAt(j);
      if (d === 34) {
        j = stringEnd(s, j) - 1;
        if (j < 0) return -1;
      } else if (d === 123 || d === 91) depth++;
      else if (d === 125 || d === 93) {
        if (--depth === 0) return j + 1;
      }
    }
    return -1;
  }
  let j = i;
  while (j < s.length && !",}] \t\r\n".includes(s[j]!)) j++;
  return j > i ? j : -1;
}

/**
 * A JSON object's top-level members in order, each its key and its exact text (`"key":value`), as
 * fork-rebuild.py reads them; undefined for anything that isn't one JSON object.
 */
export function members(line: string): [string, string][] | undefined {
  let i = skip(line, 0);
  if (line[i] !== "{") return undefined;
  i = skip(line, i + 1);
  const out: [string, string][] = [];
  if (line[i] === "}") return skip(line, i + 1) === line.length ? out : undefined;
  for (;;) {
    i = skip(line, i);
    if (line[i] !== '"') return undefined;
    const start = i;
    const keyEnd = stringEnd(line, i);
    if (keyEnd < 0) return undefined;
    let key: unknown;
    try { key = JSON.parse(line.slice(i, keyEnd)); } catch { return undefined; }
    i = skip(line, keyEnd);
    if (line[i] !== ":") return undefined;
    const end = valueEnd(line, skip(line, i + 1));
    if (end < 0) return undefined;
    out.push([key as string, line.slice(start, end)]);
    i = skip(line, end);
    if (line[i] === ",") { i++; continue; }
    if (line[i] === "}" && skip(line, i + 1) === line.length) return out;
    return undefined;
  }
}

type Entry = { uuid?: unknown; sessionId?: unknown; forkedFrom?: { sessionId?: unknown; messageUuid?: unknown } };

const parse = (line: string): Entry | undefined => {
  try {
    const v = JSON.parse(line);
    return v && typeof v === "object" && !Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
};

/** Bytes as text, or undefined when they aren't UTF-8. */
const text = (b: Uint8Array) => {
  try { return strict.decode(b); } catch { return undefined; }
};

/**
 * The plan for session `child`, whose local transcript is `sent` as the upload would send it, or
 * why it goes up whole. `parentSent` reads the parent's local transcript the same way, by its id.
 */
export function forkPlan(child: string, sent: Uint8Array, parentSent: (id: string) => Uint8Array | undefined, min = MIN_BYTES, mirror?: Mirror): ForkPlan | Fallback {
  const all = text(sent);
  if (all === undefined) return { reason: "transcript is not UTF-8" };
  const rows = all.split("\n");
  const sources: (string | undefined)[] = [];
  let invalid = false;
  const parents = new Set<string>();
  let foreign = false;
  for (const line of rows) {
    const r = parse(line);
    const from = r?.forkedFrom;
    sources.push(typeof from?.messageUuid === "string" ? from.messageUuid : undefined);
    if (from !== undefined && (typeof from?.sessionId !== "string" || typeof from?.messageUuid !== "string" || r?.sessionId !== child)) invalid = true;
    if (r?.sessionId !== undefined && r.sessionId !== child) foreign = true;
    if (typeof r?.forkedFrom?.sessionId === "string" && typeof r.forkedFrom.messageUuid === "string") parents.add(r.forkedFrom.sessionId);
  }
  if (!parents.size) return { reason: "not a fork" };
  // The metadata must be this session's: every record of it names it, as the SDK's fork writes them.
  if (foreign || invalid) return { reason: "transcript names another session" };
  if (parents.size > 1) return { reason: "forked from more than one session" };
  const parent = [...parents][0]!;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(parent) || parent === child) return { reason: "invalid parent id" };
  if (sent.length < min) return { reason: "small" };

  const parentBytes = parentSent(parent);
  const parentText = parentBytes && text(parentBytes);
  if (parentText === undefined) return { reason: "no local transcript of the parent" };
  const byUuid = new Map<string, string>();
  for (const line of parentText.split("\n")) {
    const uuid = parse(line)?.uuid;
    if (typeof uuid === "string" && !byUuid.has(uuid)) byUuid.set(uuid, line);
  }

  const ops: Op[] = rows.map((line, i) => {
    const from = sources[i];
    const source = from !== undefined ? byUuid.get(from) : undefined;
    const mine = source === undefined ? undefined : members(line);
    const theirs = mine && members(source!);
    if (!mine || !theirs || `{${mine.map((m) => m[1]).join(",")}}` !== line) return { kind: "L", text: line };
    const had = new Map(theirs);
    const copy = new Set(mine.filter(([k, t]) => had.get(k) === t).map(([k]) => k));
    if (!copy.size) return { kind: "L", text: line };
    return { kind: "F", from: from!, digest: sha256(line).slice(0, 32), text: line, members: mine, copy };
  });
  if (!ops.some((op) => op.kind === "F")) return { reason: "no record of the parent to reuse" };
  return { child, parent, ops, size: sent.length, sha256: createHash("sha256").update(sent).digest("hex"), ...(mirror ? { mirror } : {}) };
}

/** The plan as fork-rebuild.py reads it. */
export function encodePlan(plan: ForkPlan): Uint8Array {
  const lines = [JSON.stringify({ v: 1, count: plan.ops.length, size: plan.size, sha256: plan.sha256, ...(plan.mirror ? { mirror: plan.mirror } : {}) })];
  for (const op of plan.ops) {
    lines.push(JSON.stringify(op.kind === "L" ? ["L", op.text] : ["F", op.from, op.digest, op.members.map(([k, t]) => (op.copy.has(k) ? k : [t]))]));
  }
  return new TextEncoder().encode(`${lines.join("\n")}\n`);
}

/** How many lines take members from the parent, and how many go as they are. */
export function planCounts(plan: ForkPlan) {
  const reused = plan.ops.filter((op) => op.kind === "F").length;
  return { reused, literal: plan.ops.length - reused };
}

/** The lines the host couldn't make, each with its members' digests there (null: no such record). */
export type Mismatch = [index: number, members: [key: string, digest: string][] | null];

/**
 * The plan again with what the host reported wrong sent as it is: the members whose digests differ
 * there, or the whole line when the host has no such record. Undefined when the report is cut short.
 */
export function refinePlan(plan: ForkPlan, wrong: Mismatch[], more: number): ForkPlan | undefined {
  if (more > 0) return undefined;
  const ops = plan.ops.slice();
  for (const [index, theirs] of wrong) {
    const op = ops[index];
    if (op?.kind !== "F") return undefined;
    if (!theirs) {
      ops[index] = { kind: "L", text: op.text };
      continue;
    }
    const there = new Map(theirs);
    const copy = new Set([...op.copy].filter((k) => there.get(k) === sha256(op.members.find((m) => m[0] === k)![1]).slice(0, 16)));
    ops[index] = copy.size ? { ...op, copy } : { kind: "L", text: op.text };
  }
  return { ...plan, ops };
}

/** A channel to the host, as the launch runs it: the command's stdout, and whether it ran at all. */
export type Run = (command: string, input: Uint8Array) => Promise<{ code: number | null; out: string }>;

type Answer = { ok: true; placed: "installed" | "exists"; reused: number } | { ok: false; why: string; lines?: Mismatch[]; more?: number };

/** What a rebuild's run printed: the script's answer, and where the transcript went. */
function readAnswer(out: string, token: string, code: number | null): Answer {
  let answer: { ok?: boolean; why?: string; lines?: Mismatch[]; more?: number; reused?: number } | undefined;
  let placed: string | undefined;
  for (const line of out.split("\n")) {
    if (line.startsWith(`${placedLine(token)} `)) placed = line.slice(placedLine(token).length + 1).trim();
    else if (line.startsWith(`${token} `)) answer = parse(line.slice(token.length + 1)) as unknown as typeof answer;
  }
  if (!answer) return { ok: false, why: `the rebuild ended without an answer (exit ${code ?? "by signal"})` };
  if (!answer.ok) return { ok: false, why: answer.why ?? "unknown", lines: answer.lines, more: answer.more };
  if (code !== 0 || (placed !== "installed" && placed !== "exists")) return { ok: false, why: "not put in place" };
  return { ok: true, placed, reused: answer.reused ?? 0 };
}

const WHY: Record<string, string> = {
  "no-parent": "the host has no transcript of the parent",
  mismatch: "the host's parent differs",
  digest: "the rebuilt transcript differs",
  "bad-plan": "the host could not read the plan",
  "no-python": "no python3 3.6 or later on the host",
};

/** A size for the log: bytes, KiB or MiB. */
export function size(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1 << 20) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1 << 20)).toFixed(1)} MiB`;
}

/** The outcome of trying, for the log and for tests. */
export type Outcome = {
  child: string;
  parent?: string;
  path: "rebuilt" | "exists" | "whole";
  reason?: string;
  rounds: number;
  /** The plans' bytes, all rounds. */
  sent: number;
  /** The transcript's bytes as the upload sends it. */
  whole: number;
  reused?: number;
  /** How long trying took, milliseconds: planning, the channels and the host's work. */
  ms?: number;
};

/** The line cc-remote logs: ids, counts and sizes, never what the transcript holds. */
export function describe(o: Outcome): string {
  const head = `cc-remote: fork history ${o.child}`;
  const counts = `path=${o.path} rounds=${o.rounds} sent=${o.sent} whole=${o.whole}${o.reused !== undefined ? ` reused=${o.reused}` : ""}${o.ms !== undefined ? ` ms=${o.ms}` : ""}`;
  if (o.path === "whole") {
    const tried = o.rounds ? `, after ${size(o.sent)} in ${o.rounds} round${o.rounds > 1 ? "s" : ""}` : "";
    return `${head}: sending the whole transcript (${size(o.whole)}): ${o.reason}${tried} [${counts}${o.parent ? ` parent=${o.parent}` : ""}]`;
  }
  const what = o.path === "exists" ? "already on the host" : `rebuilt on the host from ${o.parent}`;
  return `${head}: ${what}, ${size(o.sent)} sent instead of ${size(o.whole)} [${counts}]`;
}

/**
 * Tries to make the transcript of fork `child` on the host from its parent's, in at most two rounds.
 * `sent` is the local transcript as the upload sends it; `parentSent` the same for another session;
 * `enter` the sh that enters the host folder. Resolves to the outcome: on "whole", the upload
 * sends it as before.
 */
export async function rebuildFork(
  child: string, sent: Uint8Array, parentSent: (id: string) => Uint8Array | undefined, enter: string, run: Run, options: { min?: number; mirror?: Mirror } = {},
): Promise<Outcome> {
  const began = performance.now();
  const outcome = await attempt(child, sent, parentSent, enter, run, options.min ?? MIN_BYTES, options.mirror);
  return outcome.rounds || outcome.reason !== "not a fork" ? { ...outcome, ms: Math.round(performance.now() - began) } : outcome;
}

async function attempt(
  child: string, sent: Uint8Array, parentSent: (id: string) => Uint8Array | undefined, enter: string, run: Run, min: number, mirror?: Mirror,
): Promise<Outcome> {
  const first = forkPlan(child, sent, parentSent, min, mirror);
  if ("reason" in first) return { child, path: "whole", reason: first.reason, rounds: 0, sent: 0, whole: sent.length };
  const outcome: Outcome = { child, parent: first.parent, path: "whole", rounds: 0, sent: 0, whole: sent.length };
  let plan: ForkPlan | undefined = first;
  while (plan && outcome.rounds < 2) {
    const body = encodePlan(plan);
    if (body.length > sent.length * WORTH) return { ...outcome, reason: outcome.rounds ? "too much of the parent differs" : "too little to reuse" };
    outcome.rounds++;
    outcome.sent += body.length;
    const token = `cc-remote-v1-fork-${crypto.randomUUID()}`;
    const result = await run(`${enter} && ${rebuildScript(child, plan.parent, script, token)}`, body);
    const answer = readAnswer(result.out, token, result.code);
    if (answer.ok) return { ...outcome, path: answer.placed === "exists" ? "exists" : "rebuilt", reused: answer.reused };
    outcome.reason = WHY[answer.why] ?? (answer.why.startsWith("the rebuild ended without an answer") ? `the rebuild ended without an answer (exit ${result.code ?? "by signal"})` : "unrecognized rebuild response");
    if (answer.why !== "mismatch" || !answer.lines) return outcome;
    plan = refinePlan(plan, answer.lines, answer.more ?? 0);
    if (!plan) return { ...outcome, reason: "too many records of the parent differ" };
  }
  return outcome;
}

/** The local transcript of session `id` as the upload sends it, when there is one. */
export function sentTranscript(id: string, cwd: string, filter?: (b: Uint8Array) => Uint8Array): Uint8Array | undefined {
  const path = localTranscript(id, cwd);
  if (!path) return undefined;
  try {
    const data = readFileSync(path);
    return filter ? filter(data) : data;
  } catch {
    return undefined;
  }
}
