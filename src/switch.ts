import { realpathSync, watch } from "node:fs";
import { basename, dirname } from "node:path";
import { binary, installed, type Layout, readInstall } from "./install/layout";
import type { Layer } from "./proxy";
import { controlError, controlSuccess, syntheticTurn, type TurnShape } from "./turn";

/**
 * A chat moves to a newly installed cc-remote by itself. `cc-remote update` switches the stable
 * path and leaves running chats on the version they started with; a chat's cc-remote that sees the
 * install's current version is no longer its own ends once the session has been idle a while, as
 * it does when the app closes the chat: claude's stdin closes, claude ends as it would then, and
 * cc-remote with it. The app starts it again for the next message, from the stable path, with
 * --resume, as Orca does after any end it didn't see coming while idle, so that message runs on
 * the new version, in the same session.
 *
 * Idle means nothing that would be lost with this claude or this cc-remote:
 *
 * - no user message without its result, and no turn claude began itself, counted as relay.py
 *   counts them for the host's lease, messages folded into a turn included;
 * - no background task claude lists, ambient ones aside, as for the lease;
 * - no request of claude's the app hasn't answered (a permission prompt), and none of the app's
 *   claude hasn't (for a minute);
 * - no prompt claude has scheduled: a CronCreate job lives only in claude's memory, so any one
 *   created holds this chat on its version until it ends; a ScheduleWakeup until its time is past;
 * - no command running on this machine (the local shell's, run_in_background ones too), which
 *   ends with cc-remote;
 *
 * and that for SETTLE_MS, so a message the app sends right after a result doesn't race the end.
 * One that comes while claude ends anyway gets an end of turn saying to send it again; a request,
 * an error. CC_REMOTE_NO_UPDATE_SWITCH=1 keeps a chat on its version until it ends.
 *
 * Nothing polls. It looks when the chat has been idle for SETTLE_MS, when the stable path changes
 * (a watch on its folder, for an update made while the chat sits idle), when a command on this
 * machine ends (no line on the stream says so), and when a hold that ends by time runs out.
 */
export const SETTLE_MS = 30_000;
/** relay.py's FOLD_WAIT: a result that leaves messages unanswered, then this long without a turn. */
const FOLD_MS = 60_000;
/** The app's requests are answered at once; one claude never answered doesn't hold the chat. */
const ASK_MS = 60_000;
/** A wakeup fires at its time, give or take: after this much more it has (and claude's turn holds instead). */
const WAKE_SLACK_MS = 5 * 60_000;
/** claude ends this long after its stdin closes at most; then it is stopped. */
const END_WAIT_MS = 15_000;

/** claude's notices that say nothing of a turn going on (relay.py's IDLE_NOTICES). */
const IDLE_NOTICES = new Set(["session_state_changed", "background_tasks_changed", "task_started", "task_progress", "task_updated", "task_notification"]);
const CONTROL = new Set(["control_request", "control_response", "control_cancel_request"]);

export type SwitchPlan = {
  /** This binary's version, when it is the managed install's (managedSelf); without one, nothing switches. */
  self?: string;
  /** The version the stable path names now, if a managed install's. */
  installed(): string | undefined;
  /** How many commands run on this machine now. */
  commands(): number;
  /** Closes claude's stdin, as the app closing the chat does. */
  end(): void;
  /** Stops claude, which hasn't ended by itself. */
  kill(): void;
  /** Writes a line for the app. */
  toApp(line: string): void;
  shape(): TurnShape;
  zh?: boolean;
  settleMs?: number;
  now?: () => number;
  log?: (line: string) => void;
  /** Calls `changed` when the install may have moved on (watchInstall); returns how to stop. */
  watch?: (changed: () => void) => () => void;
  /** Runs `fn` in `ms`, never keeping the process alive for it; returns how to cancel. */
  later?: (fn: () => void, ms: number) => () => void;
};

const unrefTimeout = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

const parse = (line: string): any => {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
};

const blocks = (m: any): any[] => (Array.isArray(m?.message?.content) ? m.message.content.filter((b: unknown) => b && typeof b === "object") : []);

/** Watches a chat's stream, as a Layer, for the moment it may end and come back on the new version. */
export class VersionSwitch implements Layer {
  /** The version it went for, once it has. */
  switching?: string;
  private turns = 0;
  private ownTurn = false;
  private background = 0;
  private foldAt?: number;
  /** claude's requests the app has yet to answer, and the app's claude has yet to, with when. */
  private asks = new Set<string>();
  private appAsks = new Map<string, number>();
  private crons = 0;
  private wakeUntil = 0;
  /** How to take back a scheduling call that failed, by its tool_use id. */
  private undo = new Map<string, () => void>();
  private busyAt: number;
  /** The one look armed, if any, and when it comes. */
  private timer?: { at: number; cancel: () => void };
  private unwatch?: () => void;
  private readonly now: () => number;
  private readonly later: (fn: () => void, ms: number) => () => void;
  private readonly settle: number;

  constructor(private readonly plan: SwitchPlan) {
    this.now = plan.now ?? Date.now;
    this.later = plan.later ?? unrefTimeout;
    this.settle = plan.settleMs ?? SETTLE_MS;
    this.busyAt = this.now();
  }

  /** Watches the install; the stream's lines arm the rest. */
  start() {
    if (!this.plan.self || this.unwatch) return this;
    this.unwatch = this.plan.watch?.(() => this.tick()) ?? (() => {});
    return this;
  }

  /** Something no line on the stream tells of has ended, such as a command on this machine: idle from now. */
  nudge() {
    this.busyAt = this.now();
    this.look();
  }

  /** What keeps the chat on its version now, if anything. */
  holding(): string | undefined {
    return this.hold(this.now())?.why;
  }

  /** What holds the chat, and when that ends by itself if it does: undefined when a line or a nudge will say. */
  private hold(now: number): { why: string; until?: number } | undefined {
    if (this.foldAt !== undefined && now >= this.foldAt) {
      this.turns = 0;
      this.foldAt = undefined;
    }
    for (const [id, at] of this.appAsks) if (now - at >= ASK_MS) this.appAsks.delete(id);
    if (this.turns) return { why: "a turn", until: this.foldAt };
    if (this.ownTurn) return { why: "a turn claude began" };
    if (this.background) return { why: "background tasks" };
    if (this.asks.size) return { why: "a request to the app" };
    if (this.appAsks.size) return { why: "a request to claude", until: Math.min(...[...this.appAsks.values()].map((at) => at + ASK_MS)) };
    if (this.crons) return { why: "scheduled prompts" };
    if (now < this.wakeUntil) return { why: "a scheduled wakeup", until: this.wakeUntil };
    if (this.plan.commands()) return { why: "commands on this machine" };
    return undefined;
  }

  /**
   * Arms a look for when one may find something new: the end of the settle time once idle, or
   * when a hold runs out by time. Idle that long already, only the install changing or a line can.
   */
  private look() {
    if (this.switching || !this.plan.self) return;
    const now = this.now();
    const held = this.hold(now);
    const at = held ? held.until : now < this.busyAt + this.settle ? this.busyAt + this.settle : undefined;
    if (at === undefined || (this.timer && this.timer.at <= at)) return;
    this.timer?.cancel();
    const timer = {
      at,
      cancel: this.later(() => {
        if (this.timer === timer) this.timer = undefined;
        this.tick();
      }, Math.max(0, at - now)),
    };
    this.timer = timer;
  }

  private tick() {
    if (!this.check()) this.look();
  }

  /** Ends claude when the chat has been idle long enough and another version is installed; says whether it did. */
  check(): boolean {
    if (this.switching || !this.plan.self) return false;
    const now = this.now();
    if (this.hold(now)) {
      this.busyAt = now;
      return false;
    }
    if (now - this.busyAt < this.settle) return false;
    const current = this.plan.installed();
    if (!current || current === this.plan.self) return false;
    this.switching = current;
    this.timer?.cancel();
    this.timer = undefined;
    this.unwatch?.();
    this.plan.log?.(`cc-remote: ${current} is installed; this chat is idle, so its claude ends and the next message starts it again on ${current}`);
    this.plan.end();
    setTimeout(() => this.plan.kill(), END_WAIT_MS).unref?.();
    return true;
  }

  /** A line from the app. While claude ends, nothing more reaches it: what wants an answer gets one here. */
  inbound(line: string): string | null {
    const m = parse(line);
    if (this.switching) {
      this.refuse(m);
      return null;
    }
    if (m?.type === "user") {
      this.turns++;
      this.foldAt = undefined;
      this.busyAt = this.now();
    } else if (m?.type === "control_request" && typeof m.request_id === "string") {
      this.appAsks.set(m.request_id, this.now());
    } else if (m?.type === "control_response") {
      this.asks.delete(m.response?.request_id);
    } else if (m?.type === "control_cancel_request") {
      this.appAsks.delete(m.request_id);
    }
    this.look();
    return line;
  }

  /** A line from claude, on its way to the app as it is. */
  outbound(line: string): string | null {
    const m = parse(line);
    if (!m) return line;
    const now = this.now();
    const type = m.type;
    const subtype = type === "system" ? m.subtype : undefined;
    if (type !== "keep_alive" && !CONTROL.has(type)) this.busyAt = now;
    if (type === "result") {
      // A turn claude began itself ends before the user messages that came during it.
      if (this.ownTurn) this.ownTurn = false;
      else this.turns = Math.max(0, this.turns - 1);
      this.foldAt = this.turns > 0 ? now + FOLD_MS : undefined;
    } else if (subtype === "background_tasks_changed") {
      if (Array.isArray(m.tasks)) this.background = m.tasks.filter((t: any) => t && typeof t === "object" && !t.ambient).length;
    } else if (type === "control_request" && typeof m.request_id === "string") {
      this.asks.add(m.request_id);
    } else if (type === "control_cancel_request") {
      this.asks.delete(m.request_id);
    } else if (type === "control_response") {
      this.appAsks.delete(m.response?.request_id);
    } else if (type !== "keep_alive" && !IDLE_NOTICES.has(subtype) && m.parent_tool_use_id == null) {
      this.foldAt = undefined;
      if ((type === "assistant" || type === "stream_event") && this.turns === 0 && !this.ownTurn) this.ownTurn = true;
    }
    if (type === "assistant") for (const b of blocks(m)) if (b.type === "tool_use") this.scheduling(b, now);
    if (type === "user" && this.undo.size) {
      for (const b of blocks(m)) {
        if (b.type !== "tool_result" || !this.undo.has(b.tool_use_id)) continue;
        if (b.is_error) this.undo.get(b.tool_use_id)!();
        this.undo.delete(b.tool_use_id);
      }
    }
    this.look();
    return line;
  }

  /** claude's own scheduling, taken as made, and taken back when the call fails. */
  private scheduling(b: any, now: number) {
    const id = typeof b.id === "string" ? b.id : undefined;
    if (b.name === "CronCreate") {
      this.crons++;
      if (id) this.undo.set(id, () => (this.crons = Math.max(0, this.crons - 1)));
    } else if (b.name === "CronDelete") {
      const had = this.crons;
      this.crons = Math.max(0, this.crons - 1);
      if (id) this.undo.set(id, () => (this.crons = had));
    } else if (b.name === "ScheduleWakeup") {
      const was = this.wakeUntil;
      const delay = Math.min(3600, Math.max(60, Number(b.input?.delaySeconds) || 0));
      this.wakeUntil = b.input?.stop === true ? 0 : now + delay * 1000 + WAKE_SLACK_MS;
      if (id) this.undo.set(id, () => (this.wakeUntil = was));
    }
  }

  private refuse(m: any) {
    if (m?.type === "user") {
      const text = this.plan.zh
        ? `cc-remote 正在切换到新安装的版本 ${this.switching}，这条消息没有发出。请重新发送，会接着原来的会话继续。`
        : `cc-remote was switching to the newly installed ${this.switching} as this message came, so it was not sent. Send it again: the session goes on where it left off.`;
      for (const line of syntheticTurn(text, m, this.plan.shape())) this.plan.toApp(line);
    } else if (m?.type === "control_request" && typeof m.request_id === "string") {
      this.plan.toApp(m.request?.subtype === "interrupt" ? controlSuccess(m.request_id) : controlError(m.request_id, `cc-remote is switching to ${this.switching}`));
    }
  }
}

/**
 * This binary's version when it is the managed install's file of that version, which the stable
 * path may since have moved on from; undefined for any other binary (a copy, `bun link`, a test).
 */
export function managedSelf(l: Layout, version: string, exec = process.execPath): string | undefined {
  try {
    const real = realpathSync(exec);
    if (l.windows) return readInstall(l).current === version && real === realpathSync(l.stable) ? version : undefined;
    return real === realpathSync(binary(l, version)) ? version : undefined;
  } catch {
    return undefined;
  }
}

/** Calls `changed` whenever the stable path may have been switched: a watch on its folder, not keeping the process alive. */
export function watchInstall(l: Layout): (changed: () => void) => () => void {
  return (changed) => {
    const name = basename(l.stable);
    try {
      const w = watch(dirname(l.stable), (_event, file) => {
        if (!file || file === name) changed();
      });
      w.on("error", () => {});
      w.unref?.();
      return () => w.close();
    } catch {
      return () => {};
    }
  };
}

/** The version the stable path names now, when it is a managed install. */
export function installedVersion(l: Layout): string | undefined {
  const state = installed(l);
  return state.kind === "managed" ? state.version : undefined;
}
