import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { PassThrough, Writable } from "node:stream";
import { cachedHandshake, type Handshake, initializeAnswer, rememberHandshake } from "./handshake";
import type { HostProcess } from "./host-process";
import { detectLang } from "./setup/ui/i18n";
import { controlError, controlSuccess, syntheticTurn, type TurnShape } from "./turn";
import { markDown, markUp, runWake, unreachable, type WakeHook } from "./wake";

/**
 * Requests an SDK makes as a session opens that claude only acknowledges. Taken here, and passed
 * on in order once claude is up, before the message that brought it up.
 */
const SETTERS = new Set(["set_model", "set_permission_mode", "set_max_thinking_tokens", "apply_flag_settings", "set_prompt_suggestions_paused"]);
/** Requests whose answers can wait for claude, such as claude-agent-acp's background context check. */
const DEFERRED = new Set(["get_context_usage"]);

/**
 * A line on its way to claude while it isn't up: `keep` goes to claude whenever it starts; `turn`
 * (a user message) and `ask` (a request only claude can answer) are owed an answer if it doesn't.
 * Only those that `wake` may run the wake hook: a user's message, or a request cc-remote doesn't
 * know, which may be one the client waits on before it lets the user type.
 */
type Pending =
  | { kind: "keep"; line: string }
  | { kind: "turn"; line: string; user: Record<string, unknown> }
  | { kind: "ask"; line: string; id: string; wake: boolean };

export type LazyPlan = {
  host: string;
  /** The session's local folder, which the handshake cache goes by. */
  cwd: string;
  /** Starts claude on the host (launch()): once per attempt. */
  start(): HostProcess;
  hook: WakeHook;
  shape: TurnShape;
  /** Connect as the session opens, as without a hook: there is no handshake to answer from yet. */
  eager: boolean;
  signal?: AbortSignal;
};

const parse = (line: string): any => {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
};

const lastLine = (text: string) => text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("cc-remote:")).pop() ?? "";

/**
 * A stream session's claude on a host with a wake hook (wake.ts), which may be stopped. It offers
 * what the proxy uses of a ChildProcess, as HostProcess does, and starts claude on the host only
 * when something needs it:
 *
 * - the SDK's handshake (`initialize`, `get_settings`) is answered from what the host last said
 *   (handshake.ts), and setters such as `set_model` are acknowledged and kept for claude, so
 *   opening a chat runs nothing on the host;
 * - the first user message, or a request cc-remote doesn't know, starts claude; everything kept
 *   goes first, in order, with the real handshake, whose answer replaces the remembered one;
 * - when the host can't be reached, the wake hook runs once for the messages waiting. Ready: the
 *   start runs again and they go then, never having reached the host before. Starting, or an
 *   error: each waiting message gets an ordinary end of turn that says so (turn.ts), the session
 *   stays open, and the next message tries again;
 * - once claude is up, the relay reconnects after a drop as always. A message sent meanwhile,
 *   when the host can't be reached, runs the hook once (attachFailed): the host may have stopped
 *   while idle. If claude turns out gone, the message ends its turn saying it wasn't run.
 *
 * With `eager` it connects at once and only remembers the handshake, for the next session.
 */
export class LazyHost extends EventEmitter {
  readonly stdin: Writable;
  readonly stdout = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  /** How many times the wake hook ran, and starts were tried, for tests and diagnostics. */
  wakes = 0;
  starts = 0;
  private child?: HostProcess;
  private state: "idle" | "connecting" | "waking" | "live" | "done" = "idle";
  private pending: Pending[] = [];
  /** Requests answered here: claude's answers to them go no further (a handshake's is remembered). */
  private answered = new Map<string, Handshake | "ack">();
  /** Handshake requests claude answers itself, whose answers are remembered on their way. */
  private watched = new Map<string, Handshake>();
  private inputEnded = false;
  /** The wake hook said the host is ready, for the messages waiting now. */
  private woke = false;
  private wakeAbort?: AbortController;
  private waitingSince = 0;
  /** Once claude is up: the messages sent since it last wrote anything, which it may never have got. */
  private unanswered: Record<string, unknown>[] = [];
  /** While the relay reconnects: the wake hook ran for a message waiting (once), and said the host is ready. */
  private dropWoken = false;
  private restarted = false;
  private killSignal: NodeJS.Signals = "SIGTERM";
  private readonly zh = detectLang(process.env) === "zh";

  constructor(private readonly plan: LazyPlan) {
    super();
    const decoder = new StringDecoder("utf8");
    let rest = "";
    const lines = (text: string) => {
      rest += text;
      for (let nl = rest.indexOf("\n"); nl >= 0; nl = rest.indexOf("\n")) {
        const line = rest.slice(0, nl);
        rest = rest.slice(nl + 1);
        this.take(line);
      }
    };
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, done) => {
        lines(decoder.write(chunk));
        done();
      },
      final: (done) => {
        lines(decoder.end());
        if (rest) this.take(rest);
        rest = "";
        this.inputEnded = true;
        this.inputEnd();
        done();
      },
    });
    this.stdin.on("error", () => {});
    if (plan.signal?.aborted) queueMicrotask(() => this.kill("SIGTERM"));
    else plan.signal?.addEventListener("abort", () => this.kill("SIGTERM"), { once: true });
    if (plan.eager) queueMicrotask(() => this.connect("the session, as no handshake is remembered yet"));
  }

  private say(en: string, zh: string) {
    return this.zh ? zh : en;
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.state === "done") return false;
    this.killed = true;
    this.killSignal = signal;
    // A start under way ends with an exit of its own, which ends this.
    if (this.child) {
      this.wakeAbort?.abort();
      return this.child.kill(signal);
    }
    if (this.state === "waking") {
      this.wakeAbort?.abort();
      return true;
    }
    this.finish(null, signal);
    return true;
  }

  /** A line from the SDK. */
  private take(line: string) {
    if (this.state === "done") return;
    if (this.state === "live") {
      this.watch(line);
      if (line.includes('"user"')) {
        const m = parse(line);
        if (m?.type === "user") this.unanswered.push(m);
      }
      return void this.child!.stdin.write(`${line}\n`);
    }
    const m = line.includes('"control_request"') || line.includes('"user"') ? parse(line) : undefined;
    if (m?.type === "control_request" && typeof m.request_id === "string") {
      const id: string = m.request_id;
      const subtype: string = m.request?.subtype;
      if (subtype === "initialize" || subtype === "get_settings") {
        const cached = this.plan.eager ? undefined : cachedHandshake(this.plan.host, this.plan.cwd, subtype);
        if (cached) {
          this.answered.set(id, subtype);
          this.out(subtype === "initialize"
            ? controlSuccess(id, initializeAnswer(cached, m.request), { pending_permission_requests: [], pending_user_dialog_requests: [] })
            : controlSuccess(id, cached));
          return this.hold({ kind: "keep", line });
        }
        // Only claude can answer it; that alone doesn't start a stopped host.
        this.watched.set(id, subtype);
        this.hold({ kind: "ask", line, id, wake: false });
        return this.connect(`its ${subtype} request, with none remembered`);
      }
      if (SETTERS.has(subtype)) {
        this.answered.set(id, "ack");
        this.out(controlSuccess(id));
        return this.hold({ kind: "keep", line });
      }
      if (DEFERRED.has(subtype)) return this.hold({ kind: "keep", line });
      if (subtype === "interrupt") return this.interrupt(id);
      // One cc-remote doesn't know: better a host started for it than a session that hangs.
      this.hold({ kind: "ask", line, id, wake: true });
      return this.connect(`a ${subtype} request`);
    }
    if (m?.type === "user") {
      this.hold({ kind: "turn", line, user: m });
      return this.connect("a message");
    }
    this.hold({ kind: "keep", line });
  }

  /** Under `eager`, the handshake requests whose answers to remember. */
  private watch(line: string) {
    if (!line.includes('"control_request"') || !(line.includes('"initialize"') || line.includes('"get_settings"'))) return;
    const m = parse(line);
    const subtype = m?.request?.subtype;
    if (m?.type === "control_request" && typeof m.request_id === "string" && (subtype === "initialize" || subtype === "get_settings")) this.watched.set(m.request_id, subtype);
  }

  private hold(p: Pending) {
    this.pending.push(p);
    if (this.state === "connecting") this.child!.stdin.write(`${p.line}\n`);
  }

  private out(line: string) {
    if (this.state !== "done") this.stdout.write(`${line}\n`);
  }

  private connect(why: string) {
    if (this.state !== "idle") return;
    if (!this.plan.eager || this.starts) process.stderr.write(`cc-remote: starting claude on ${this.plan.host} for ${why}\n`);
    this.state = "connecting";
    this.starts++;
    this.waitingSince ||= Date.now();
    const child = (this.child = this.plan.start());
    const decoder = new StringDecoder("utf8");
    let rest = "";
    child.stdout.on("data", (chunk: Buffer) => {
      // claude wrote: whatever was sent before has reached it.
      if (this.state === "live") this.unanswered = [];
      rest += decoder.write(chunk);
      for (let nl = rest.indexOf("\n"); nl >= 0; nl = rest.indexOf("\n")) {
        const line = rest.slice(0, nl);
        rest = rest.slice(nl + 1);
        this.fromHost(line);
      }
    });
    // A start that failed ends its stdout too; only claude's own end is the session's.
    child.stdout.on("end", () => {
      if (!child.up) return;
      rest += decoder.end();
      if (rest) this.stdout.write(rest);
      this.stdout.end();
    });
    child.once("ready", () => {
      if (this.child !== child) return;
      this.state = "live";
      this.pending = [];
      this.woke = false;
      this.waitingSince = 0;
      markUp(this.plan.host);
    });
    child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => this.ended(child, code, signal));
    child.onAttachFailed = (code, why) => this.attachFailed(code, why);
    child.on("reconnected", () => {
      this.dropWoken = false;
      this.restarted = false;
    });
    child.on("error", (e) => {
      if (this.child === child) this.emit("error", e);
    });
    for (const p of this.pending) child.stdin.write(`${p.line}\n`);
    if (this.inputEnded) child.stdin.end();
  }

  /** A line from claude. */
  private fromHost(line: string) {
    if ((this.answered.size || this.watched.size) && line.includes('"control_response"')) {
      const m = parse(line);
      const id = m?.response?.request_id;
      const kind = m?.type === "control_response" && typeof id === "string" ? (this.answered.get(id) ?? this.watched.get(id)) : undefined;
      if (kind) {
        if (kind !== "ack" && m.response.subtype === "success") rememberHandshake(this.plan.host, this.plan.cwd, kind, m.response.response);
        if (kind === "ack" && m.response.subtype === "error") process.stderr.write(`cc-remote: claude on ${this.plan.host} turned down a ${id} made before it started: ${m.response.error}\n`);
        this.watched.delete(id);
        if (this.answered.delete(id)) return;
      }
    }
    this.out(line);
  }

  private ended(child: HostProcess, code: number | null, signal: NodeJS.Signals | null) {
    if (this.child !== child) return;
    this.child = undefined;
    // The relay lost claude while messages waited on it: each gets an end of turn that says so.
    if (child.up && child.lost && this.unanswered.length && !this.killed) {
      const text = this.restarted
        ? this.say(`${this.plan.host} had stopped while idle, and was started again for this message; claude there ended with it, so the message was not run. Send it again: the session goes on where it left off.`,
          `${this.plan.host} 空闲时已经停机，刚才为这条消息重新开机；原来的 claude 随停机结束了，这条消息没有执行。请重新发送，会接着原来的会话继续。`)
        : this.say(`The connection to ${this.plan.host} was lost and could not be restored, so this message was not run. Send it again: the session goes on where it left off.`,
          `与 ${this.plan.host} 的连接断开后没能恢复，这条消息没有执行。请重新发送，会接着原来的会话继续。`);
      for (const user of this.unanswered) for (const line of syntheticTurn(text, user, this.plan.shape, Date.now())) this.out(line);
      this.unanswered = [];
    }
    // claude ran: its end is the session's, as always. So is a stop the SDK asked for.
    if (child.up || this.killed) return this.finish(code, signal, !child.up);
    const why = lastLine(child.failure) || `ssh exited with ${code}`;
    const network = code === 255 && unreachable(child.failure);
    if (network) markDown(this.plan.host);
    // Connecting as the session opened: as before there was a wake hook, the session ends.
    if (this.plan.eager || !network) return this.finish(code, signal);
    if (!this.woke && this.pending.some((p) => p.kind === "turn" || (p.kind === "ask" && p.wake))) return void this.wake(why);
    this.state = "idle";
    this.giveUp(this.woke
      ? this.say(`${this.plan.host} was started, but cc-remote still can't connect to it (${why}). This message was not sent; send it again.`,
        `${this.plan.host} 已经开机，但 cc-remote 仍然连不上它（${why}）。这条消息没有发送，请重新发送。`)
      : this.say(`cc-remote can't reach ${this.plan.host} (${why}). This message was not sent.`, `cc-remote 连不上 ${this.plan.host}（${why}）。这条消息没有发送。`));
  }

  private async wake(why: string) {
    this.state = "waking";
    this.wakes++;
    process.stderr.write(`cc-remote: ${this.plan.host} can't be reached (${why}); running its wake hook\n`);
    const abort = (this.wakeAbort = new AbortController());
    const outcome = await runWake(this.plan.host, this.plan.hook, abort.signal);
    this.wakeAbort = undefined;
    if (this.killed) return this.finish(null, this.killSignal);
    // Cancelled meanwhile: interrupt() has answered for it.
    if (this.state !== "waking") return;
    this.state = "idle";
    if (outcome.kind === "ready") {
      this.woke = true;
      markUp(this.plan.host);
      return this.connect(`what waited for ${this.plan.host} to start`);
    }
    const reason = outcome.reason ? ` (${outcome.reason})` : "";
    this.giveUp(outcome.kind === "retry"
      ? this.say(`${this.plan.host} is starting up, so this message was not sent yet${reason}. Send it again in a minute.`,
        `${this.plan.host} 正在启动，这条消息还没有发送${reason.replace(/^ \((.*)\)$/, "（$1）")}。请稍等一分钟后重新发送。`)
      : this.say(`Could not start ${this.plan.host}${reason}. This message was not sent.`, `无法启动 ${this.plan.host}${reason.replace(/^ \((.*)\)$/, "（$1）")}。这条消息没有发送。`));
  }

  /**
   * The relay's reconnect found the host unreachable. Its heartbeat alone never wakes it; with a
   * message waiting, the host may have stopped while idle, so the hook runs, once per drop. Ready:
   * the next attempt goes at once, and finds claude there (the link only dropped), or gone (the
   * host had stopped), and ended() says so for the message. Otherwise reconnecting goes on.
   */
  private async attachFailed(code: number | null, why: string): Promise<boolean> {
    if (code !== 255 || !unreachable(why)) return false;
    markDown(this.plan.host);
    if (this.dropWoken || !this.unanswered.length || this.killed) return false;
    this.dropWoken = true;
    this.wakes++;
    process.stderr.write(`cc-remote: ${this.plan.host} can't be reached (${why}) and a message is waiting; running its wake hook\n`);
    const abort = (this.wakeAbort = new AbortController());
    const outcome = await runWake(this.plan.host, this.plan.hook, abort.signal);
    this.wakeAbort = undefined;
    if (outcome.kind !== "ready" || this.killed) {
      if (!this.killed) process.stderr.write(`cc-remote: ${this.plan.host} is not ready${outcome.reason ? ` (${outcome.reason})` : ""}; still reconnecting\n`);
      return false;
    }
    markUp(this.plan.host);
    this.restarted = true;
    return true;
  }

  /** The SDK cancels the turn that is waiting for the host: it ends at once, nothing having run. */
  private interrupt(id: string) {
    this.out(controlSuccess(id));
    if (this.state === "idle") return;
    const child = this.child;
    this.child = undefined;
    // Under the relay, a claude that comes up after this is stopped before it reads anything.
    child?.kill("SIGTERM");
    this.wakeAbort?.abort();
    this.state = "idle";
    this.giveUp(this.say(`Cancelled before ${this.plan.host} was ready; the message was not sent.`, `在 ${this.plan.host} 就绪之前已取消，这条消息没有发送。`));
  }

  /** The waiting messages and requests get their answers; what claude only needs to know stays for the next start. */
  private giveUp(text: string) {
    this.woke = false;
    const owed = this.pending.filter((p) => p.kind !== "keep");
    this.pending = this.pending.filter((p) => p.kind === "keep");
    for (const p of owed) {
      if (p.kind === "turn") for (const line of syntheticTurn(text, p.user, this.plan.shape, this.waitingSince)) this.out(line);
      else {
        this.watched.delete(p.id);
        this.out(controlError(p.id, text));
      }
    }
    this.waitingSince = 0;
    if (this.inputEnded) this.finish(0, null);
  }

  private inputEnd() {
    if (this.state === "live" || this.state === "connecting") return void this.child!.stdin.end();
    // Nothing sent needs the host: a chat closed before its first message.
    if (this.state === "idle") this.finish(0, null);
  }

  private finish(code: number | null, signal: NodeJS.Signals | null, endOutput = true) {
    if (this.state === "done") return;
    this.state = "done";
    this.exitCode = code;
    this.signalCode = signal;
    if (endOutput) this.stdout.end();
    this.emit("exit", code, signal);
  }
}
