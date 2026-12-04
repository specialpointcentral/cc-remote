import { randomBytes, randomUUID } from "node:crypto";

/**
 * A turn that ends without claude, as claude would end it: for a message that never reached the
 * host, such as one sent while the host is still starting. The SDK sees a normal end of turn with
 * this text as the answer, and the session goes on; nothing was run, so the message can simply be
 * sent again. relay.py makes the same frames when the host refuses a turn while it shuts down.
 */
export type TurnShape = {
  sessionId: string;
  /** claude was started with --replay-user-messages: it echoes each user message it takes. */
  replay: boolean;
  /** CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1: it says when it goes from running to idle and back. */
  states: boolean;
};

/** The shape for these claude arguments and environment. */
export const turnShape = (args: string[], env: Record<string, string | undefined>, sessionId?: string): TurnShape => ({
  sessionId: sessionId ?? "",
  replay: args.includes("--replay-user-messages"),
  states: env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS === "1",
});

const NO_USAGE = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

/** The lines claude would write for a turn on `user` (the SDK's user message) that answers `text`. */
export function syntheticTurn(text: string, user: Record<string, unknown> | undefined, shape: TurnShape, startedAt = Date.now()): string[] {
  const session_id = shape.sessionId || (typeof user?.session_id === "string" ? user.session_id : "");
  const state = (s: "running" | "idle") => ({ type: "system", subtype: "session_state_changed", state: s, uuid: randomUUID(), session_id });
  const out: object[] = [];
  if (shape.states) out.push(state("running"));
  if (shape.replay && user) out.push({ ...user, session_id, uuid: typeof user.uuid === "string" ? user.uuid : randomUUID(), isReplay: true });
  out.push({
    type: "assistant",
    message: {
      id: `msg_ccr_${randomBytes(12).toString("hex")}`, type: "message", role: "assistant", model: "<synthetic>",
      content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage: NO_USAGE,
    },
    parent_tool_use_id: null, session_id, uuid: randomUUID(),
  });
  out.push({
    type: "result", subtype: "success", is_error: false, duration_ms: Math.max(0, Date.now() - startedAt), duration_api_ms: 0, num_turns: 0,
    result: text, stop_reason: "end_turn", session_id, total_cost_usd: 0, usage: NO_USAGE, modelUsage: {}, permission_denials: [], uuid: randomUUID(),
  });
  if (shape.states) out.push(state("idle"));
  return out.map((m) => JSON.stringify(m));
}

/** claude's answer to a control request that could not be served: an error with this message. */
export const controlError = (requestId: string, error: string) =>
  JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: requestId, error } });

/** claude's answer to a control request that it took: success, with `response` when it says something. */
export const controlSuccess = (requestId: string, response: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: requestId, response, ...extra } });
