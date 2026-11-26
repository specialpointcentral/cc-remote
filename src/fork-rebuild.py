# Rebuilds a forked session's transcript on the host from its parent's, for fork-history.ts.
#
#   python3 -S -c <this> <parent.jsonl> <output> <token>   < plan
#
# The plan (UTF-8 JSON lines) is a header, {"v":1,"count":N,"size":S,"sha256":H,"mirror":M}, then one
# line per line of the transcript to make. M, when there, is how this machine's copy of the parent
# came from the host's: the transcript lines its cc-remote wrote back had the host folder turned into
# the local one, and the local tools' `mcp__cc__` names turned into the built-ins'. Each member taken
# from the host's parent goes through the same two replacements first, so those differences cost
# nothing. M is {"names":[...],"host":TEXT,"local":TEXT}, both texts as they stand inside JSON strings:
#
#   ["L", text]                    the line as it is;
#   ["F", uuid, digest, members]   the line made of the members of the parent's line with this
#                                  uuid: a member is a key, copied as the parent has it, or [text],
#                                  a member as it is. The line is "{" + members joined by "," + "}",
#                                  and the first 32 hex digits of its sha256 are `digest`.
#
# The output is written, flushed to disk and closed only when every line and the whole (its size
# and sha256) are exactly the plan's; then this prints `<token> {"ok":true,...}` and exits 0.
# Otherwise it writes nothing, prints `<token> {"ok":false,"why":...}` and exits 3. For lines that
# didn't come out right it names, for each, the parent line's members by key with the first 16 hex
# digits of their sha256 (null when the parent has no line with that uuid): digests, no content.
# Python 3.6 or later, standard library only.

import hashlib
import json
import os
import re
import sys

REPORT_LINES = 8000
WS = " \t\r\n"
DECODER = json.JSONDecoder()


def digest(text, n):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:n]


def members(line):
    """The top-level members of a JSON object's text, as (key, text) in order, or None."""
    try:
        i = 0
        while line[i] in WS:
            i += 1
        if line[i] != "{":
            return None
        i += 1
        out = []
        while line[i] in WS:
            i += 1
        if line[i] == "}":
            return out
        while True:
            while line[i] in WS:
                i += 1
            if line[i] != '"':
                return None
            start = i
            key, i = json.decoder.scanstring(line, i + 1)
            while line[i] in WS:
                i += 1
            if line[i] != ":":
                return None
            i += 1
            while line[i] in WS:
                i += 1
            _, i = DECODER.raw_decode(line, i)
            out.append((key, line[start:i]))
            while line[i] in WS:
                i += 1
            if line[i] == ",":
                i += 1
            elif line[i] == "}":
                return out
            else:
                return None
    except (IndexError, ValueError):
        return None


HOST_HEAD = r'(?:/[^"\\/\s]+)*/'
HOST_TAIL = r'(?=["/\\\s]|\Z)'


def mirror_transform(spec):
    """The host's member text as this machine's mirror has it: the replacements proxy.ts makes."""
    if not spec:
        return lambda text: text
    names = "|".join(re.escape(n) for n in spec["names"])
    prefixed = re.compile('"mcp__cc__(' + names + ')"') if names else None
    host = re.compile(HOST_HEAD + re.escape(spec["host"]) + HOST_TAIL)
    local = spec["local"]

    def transform(text):
        if prefixed:
            text = prefixed.sub(lambda m: '"' + m.group(1) + '"', text)
        if "/.cc-remote/ws/" in text:
            text = host.sub(lambda m: local, text)
        return text

    return transform


def main():
    parent_path, output, token = sys.argv[1], sys.argv[2], sys.argv[3]

    def answer(result, code):
        sys.stdout.write(token + " " + json.dumps(result, separators=(",", ":")) + "\n")
        sys.stdout.flush()
        sys.exit(code)

    try:
        rows = sys.stdin.buffer.read().decode("utf-8").split("\n")
        head = json.loads(rows[0])
        ops = [json.loads(r) for r in rows[1:] if r]
        if head.get("v") != 1 or len(ops) != head["count"]:
            raise ValueError("plan")
        transform = mirror_transform(head.get("mirror"))
    except (ValueError, KeyError, IndexError, TypeError, re.error):
        answer({"ok": False, "why": "bad-plan"}, 3)

    wanted = set(op[1] for op in ops if op[0] == "F")
    sources = {}
    try:
        with open(parent_path, "rb") as f:
            for raw in f:
                try:
                    line = raw.decode("utf-8").rstrip("\n")
                    record = json.loads(line)
                except ValueError:
                    continue  # A torn or foreign line: never a source.
                uuid = record.get("uuid") if isinstance(record, dict) else None
                if uuid in wanted:
                    sources.setdefault(uuid, []).append(line)
    except (IOError, OSError):
        answer({"ok": False, "why": "no-parent"}, 3)

    out = []
    wrong = []
    reused = 0
    for index, op in enumerate(ops):
        if op[0] == "L":
            out.append(op[1])
            continue
        _, uuid, want, plan = op
        built = None
        seen = None
        for candidate in sources.get(uuid, []):
            found = members(candidate)
            if found is None:
                continue
            found = [(k, transform(t)) for k, t in found]
            if seen is None:
                seen = found
            by_key = dict(found)
            parts = []
            for m in plan:
                if isinstance(m, list):
                    parts.append(m[0])
                elif m in by_key:
                    parts.append(by_key[m])
                else:
                    parts = None
                    break
            if parts is None:
                continue
            line = "{" + ",".join(parts) + "}"
            if digest(line, 32) == want:
                built = line
                break
        if built is None:
            wrong.append([index, None if seen is None else [[k, digest(t, 16)] for k, t in seen]])
            continue
        reused += 1
        out.append(built)

    if wrong:
        answer({"ok": False, "why": "mismatch", "lines": wrong[:REPORT_LINES], "more": max(0, len(wrong) - REPORT_LINES)}, 3)
    data = "\n".join(out).encode("utf-8")
    if len(data) != head["size"] or hashlib.sha256(data).hexdigest() != head["sha256"]:
        answer({"ok": False, "why": "digest"}, 3)

    fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        view = memoryview(data)
        while view:
            view = view[os.write(fd, view):]
        os.fsync(fd)
    finally:
        os.close(fd)
    answer({"ok": True, "reused": reused, "bytes": len(data)}, 0)


main()
