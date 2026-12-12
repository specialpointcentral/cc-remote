"""A claude that speaks stream-json as the real one does for an SDK, for test/fakehost.ts.

It answers `initialize`, `get_settings` and the setters, and runs each user message once,
answering `ran: <text>`. $FAKE_CLAUDE_STREAM gets a line for its start, each request, the MCP
servers each initialize names, and each message it runs, so a test can count what reached the host. With --replay-user-messages it
echoes each message it takes; with CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1 it says when it runs.
"""
import json
import os
import sys
import uuid

LOG = os.environ["FAKE_CLAUDE_STREAM"]
args = sys.argv[1:]


def value(flag):
    for i, a in enumerate(args):
        if a == flag and i + 1 < len(args):
            return args[i + 1]
        if a.startswith(flag + "="):
            return a[len(flag) + 1:]
    return None


session = value("--session-id") or value("--resume") or ""
replay = "--replay-user-messages" in args
states = os.environ.get("CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS") == "1"
usage = {"input_tokens": 1, "output_tokens": 1, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0}


def note(*words):
    with open(LOG, "a") as f:
        f.write(" ".join(words) + "\n")


def out(message):
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


def state(name):
    if states:
        out({"type": "system", "subtype": "session_state_changed", "state": name, "uuid": str(uuid.uuid4()), "session_id": session})


def text_of(message):
    content = message.get("message", {}).get("content")
    if isinstance(content, str):
        return content
    return "".join(b.get("text", "") for b in content or [] if isinstance(b, dict))


if value("--input-format") != "stream-json":
    # A one-off, such as Orca's chat title: the prompt is plain text on stdin.
    prompt = sys.stdin.read()
    note("oneoff", str(len(prompt)))
    sys.stdout.write("A title\n")
    sys.exit(0)

note("start", str(os.getpid()))
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        m = json.loads(line)
    except ValueError:
        note("unparsed", line[:40])
        continue
    kind = m.get("type")
    if kind == "control_request":
        request = m.get("request", {})
        subtype = request.get("subtype")
        note("request", subtype)
        if subtype == "initialize":
            response = {
                "commands": [{"name": "host-skill", "description": "a skill the host has", "argumentHint": ""}],
                "agents": [], "output_style": "default", "available_output_styles": ["default"],
                "models": [{"value": "default", "displayName": "Default", "description": "the host's model"}],
                "account": {"email": "someone@example.com", "subscriptionType": "max"},
                "cwd": os.getcwd(),
            }
            if request.get("hooks"):
                response["hooks_applied"] = True
            # As claude 2.1.326 and later: servers sent in the request are read only at launch.
            if "mcpServers" in request:
                response["mcp_servers_applied"] = "--await-initialize" in args
            note("servers", "mcp=" + ",".join(sorted(request.get("mcpServers") or {})), "sdk=" + ",".join(sorted(request.get("sdkMcpServers") or [])))
            out({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"], "response": response,
                                                          "pending_permission_requests": [], "pending_user_dialog_requests": []}})
        elif subtype == "get_settings":
            out({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"],
                                                          "response": {"effective": {"model": "host-model"}, "applied": {"ultracodeAvailable": False}}}})
        elif subtype == "interrupt":
            out({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"], "response": {}}})
        else:
            out({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"], "response": {}}})
    elif kind == "user":
        text = text_of(m)
        note("user", text)
        state("running")
        if replay:
            echo = dict(m)
            echo.update({"isReplay": True, "session_id": session, "uuid": m.get("uuid") or str(uuid.uuid4())})
            out(echo)
        out({"type": "system", "subtype": "init", "session_id": session, "model": "host-model", "tools": [], "mcp_servers": [],
             "permissionMode": "default", "cwd": os.getcwd(), "uuid": str(uuid.uuid4())})
        answer = "ran: " + text
        out({"type": "assistant", "message": {"id": "msg_" + uuid.uuid4().hex[:24], "type": "message", "role": "assistant", "model": "host-model",
                                              "content": [{"type": "text", "text": answer}], "stop_reason": "end_turn", "stop_sequence": None, "usage": usage},
             "parent_tool_use_id": None, "session_id": session, "uuid": str(uuid.uuid4())})
        out({"type": "result", "subtype": "success", "is_error": False, "duration_ms": 1, "duration_api_ms": 1, "num_turns": 1, "result": answer,
             "stop_reason": "end_turn", "session_id": session, "total_cost_usd": 0, "usage": usage, "modelUsage": {}, "permission_denials": [],
             "uuid": str(uuid.uuid4())})
        state("idle")
    else:
        note("other", str(kind))
note("exit")
