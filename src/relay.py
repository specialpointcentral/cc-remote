#!/usr/bin/env python3
# cc-remote's relay: keeps a session's claude running on this host across dropped ssh connections.
#
# Python 3.6 or later, standard library only. cc-remote copies this file to
# ~/.cc-remote/bin/relay-<hash>.py and runs it with `python3 -S`:
#
#   relay run <id> [--session <session id>] [--grace <s>] [--idle <s>] [--lang en|zh] -- <command...>
#       Starts a daemon that runs the command (claude) with pipes, in a process group of its own,
#       and listens on ~/.cc-remote/run/<id>/s; then becomes a bridge between this process's
#       stdin/stdout (the ssh channel) and that socket. --lang is the language of what the daemon
#       itself says in claude's place (see below).
#   relay attach <id>
#       A bridge to the daemon of an earlier `run`, for a reconnect. Exits with GONE when there
#       is no such daemon.
#   relay reap <session id>
#       Stops the daemons recorded for that session, claude and all, and waits for them: a new
#       claude for the same session must not write its transcript beside an old one.
#   relay monitor <token> [<command>]
#       What a Monitor command of claude's runs instead (cc-remote's PreToolUse hook rewrites it):
#       asks the daemon of $CC_REMOTE_RUN to have cc-remote run the command it approved under
#       <token> on its own machine, then copies the command's stdout and stderr to its own, and
#       exits with its status. <command> is only there for whoever reads the command line.
#
# The bridge only copies bytes. The daemon and cc-remote speak in frames: a header of type (1
# byte), value (8 bytes) and payload length (4 bytes), big-endian, then the payload. Byte offsets
# are the sequence numbers: the daemon keeps claude's output until cc-remote acknowledges it and
# replays the rest after a reconnect; cc-remote does the same with claude's input. See relay.ts.
#
# A monitor's output flows the other way, from cc-remote through the daemon to the monitor
# process, and the same way: cc-remote keeps it until the daemon acknowledges it, and the daemon
# acknowledges only what the monitor process keeps up with. claude runs with CC_REMOTE_RUN,
# CC_REMOTE_PYTHON and CC_REMOTE_RELAY set, which a monitor command finds the daemon by.
#
# On a host that vm-on-demand stops when idle ($VM_ON_DEMAND_RUN_DIR, by default /run/vm-on-demand,
# has a leases/ folder; elsewhere none of this happens), the daemon holds an activity lease while
# claude works, as vm-on-demand's activity-lease spec says: it takes one before it passes claude a
# user message, and keeps it until claude's results have answered them, until claude ends a turn
# it began itself (as when a background task ends), and while claude has background tasks that
# are work (subagents and shells running past the result of the turn that started them), or until
# claude exits. A dropped connection keeps it, since the daemon and claude go on. While the host is
# shutting down, or when the lease can't be had, claude doesn't get a user message: the daemon ends
# the turn in claude's output instead, with a note in --lang. Work claude starts itself goes on
# without a lease then: it isn't the daemon's to refuse.
#
# Kept stable across versions, since a newer cc-remote may reap the daemon of an older one: the
# run folder's layout (`s`, `pid`, `session`, `host`) and the daemon stopping everything on SIGTERM.
import errno
import fcntl
import json
import os
import pwd
import queue
import select
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import traceback

HEADER = struct.Struct(">BQI")

# Daemon to cc-remote.
OUT, ERR, IN_ACK, PONG, HELLO, EXIT, RESULT, FATAL = 1, 2, 3, 4, 5, 6, 7, 8
WATCH, WATCH_ACK, WATCH_CLOSED = 9, 10, 11
# cc-remote to daemon.
IN, OUT_ACK, PING, CHELLO, CLOSE_IN, TERM, BYE, EXEC = 16, 17, 18, 19, 20, 21, 22, 23
WATCH_OUT, WATCH_ERR, WATCH_END = 24, 25, 26
# A monitor process to the daemon; the daemon answers it with WATCH_OUT, WATCH_ERR and WATCH_END.
WATCH_OPEN = 32
OFFSET = struct.Struct(">Q")
END = struct.Struct(">Qi")

PROTOCOL = 1
# What attach exits with, and prints on stderr, when there is no daemon to attach to.
GONE = 3
GONE_TOKEN = "cc-remote-relay-v1-gone"

CHUNK = 64 << 10
# Unacknowledged output kept for a reconnect; past this, claude's output waits.
OUT_CAP = 64 << 20
# stderr kept while no one is attached; the oldest goes first.
ERR_CAP = 1 << 20
MAX_FRAME = 64 << 20
# Output queued on a connection before more is framed.
SEND_AHEAD = 256 << 10
KILL_AFTER = 5.0
# A connection that hasn't said hello by then is dropped.
HELLO_WAIT = 15.0
EXEC_TIMEOUT = 120
# Results of finished host commands kept for a resent request, the small ones only.
RESULTS_KEPT = 32
RESULT_KEPT_MAX = 64 << 10
# Where this script is, for the monitor commands claude runs: claude's daemon changes directory.
SCRIPT = os.path.abspath(__file__)

# How long a lease may wait for host.lock, which the idle shutdown holds only while it decides.
LEASE_WAIT = 10.0
# The longest note a lease may give, as the activity-lease spec has it.
NOTE_MAX = 200
# A result that leaves user messages unanswered, then silence this long: claude folded them into
# the turn it ended, and no more results are coming. CC_REMOTE_RELAY_FOLD_SECONDS is for tests.
FOLD_WAIT = 60.0
# claude's notices that don't show it at a turn: the one it writes when idle, and those about its
# background tasks, which come whenever a task starts, reports or ends.
IDLE_NOTICES = ("session_state_changed", "background_tasks_changed", "task_started", "task_progress", "task_updated", "task_notification")

# What the daemon says in claude's place when the host won't take a lease: while it shuts down,
# and when the lease fails (%s, why).
REFUSED = {
    "en": ("The host is shutting down after being idle, so this message was not run. Send it again in a minute: cc-remote will start the host again.",
           "cc-remote could not register this turn with the host's idle shutdown service (%s), so this message was not run. Send it again."),
    "zh": ("主机空闲后正在停机，这条消息没有执行。请稍等一分钟后重新发送，cc-remote 会再次开机。",
           "cc-remote 无法向主机的空闲停机服务登记这一回合（%s），这条消息没有执行。请重新发送。"),
}


def run_root():
    return os.path.join(os.path.expanduser("~"), ".cc-remote", "run")


def valid_id(value):
    return 0 < len(value) <= 64 and all(c.isalnum() or c in "-_" for c in value)


def ours(path):
    """Whether a run folder belongs to this machine: a home shared between machines has others'."""
    owner = read_text(os.path.join(path, "host"))
    return not owner or owner == socket.gethostname()


def write_all(fd, data):
    view = memoryview(data)
    while view:
        n = os.write(fd, view)
        view = view[n:]


def frame(kind, value, payload=b""):
    return HEADER.pack(kind, value, len(payload)) + payload


def remove_tree(path):
    try:
        names = os.listdir(path)
    except OSError:
        return
    for name in names:
        try:
            os.unlink(os.path.join(path, name))
        except OSError:
            pass
    try:
        os.rmdir(path)
    except OSError:
        pass


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except OSError as e:
        return e.errno == errno.EPERM


def read_text(path):
    try:
        with open(path) as f:
            return f.read().strip()
    except (OSError, ValueError):
        return ""


def write_text(path, text):
    temp = path + ".tmp"
    with open(temp, "w") as f:
        f.write(text + "\n")
    os.rename(temp, path)


def connect(path):
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.connect(path)
    except OSError:
        sock.close()
        raise
    return sock


def split_lines(held, data):
    """The whole lines of `held` (a bytearray with a line's start) and `data`, each with its newline; `held` keeps the rest."""
    lines = []
    start = 0
    end = data.find(b"\n")
    while end >= 0:
        lines.append(bytes(held) + data[start:end + 1])
        del held[:]
        start = end + 1
        end = data.find(b"\n", start)
    held += data[start:]
    return lines


def task_name(task):
    """A background task as a lease's note names it: its description on one line, short, else its type."""
    name = task.get("description")
    if not isinstance(name, str) or not name.strip():
        name = task.get("task_type") if isinstance(task.get("task_type"), str) else "task"
    name = " ".join(name.split())
    return name if len(name) <= 60 else name[:59] + "\u2026"


def parse(line):
    """A line of stream-json as an object, or None."""
    try:
        value = json.loads(line)
    except (ValueError, RecursionError):
        return None
    return value if isinstance(value, dict) else None


def uuid4():
    # Not the uuid module: on older Pythons importing it may look for libuuid with ctypes.
    b = bytearray(os.urandom(16))
    b[6] = b[6] & 0x0f | 0x40
    b[8] = b[8] & 0x3f | 0x80
    h = bytes(b).hex()
    return "%s-%s-%s-%s-%s" % (h[:8], h[8:12], h[12:16], h[16:20], h[20:])


class Refused(Exception):
    """The host takes no lease: `reason` says why, or is None while the host shuts down."""

    def __init__(self, reason=None):
        Exception.__init__(self, reason)
        self.reason = reason


def acquire_lease(run_dir, ident, note):
    """
    A new lease, as vm-on-demand's activity-lease spec has it: the fd that holds the flock on it,
    its metadata and how many bytes of the file that took, or None on a host without leases/.
    Raises Refused. The fd is not inheritable (os.open's default), so no child keeps the host up
    after the daemon lets go.
    """
    leases = os.path.join(run_dir, "leases")
    if not os.path.isdir(leases):
        return None
    try:
        lock = os.open(os.path.join(run_dir, "host.lock"), os.O_RDONLY)
    except OSError as e:
        raise Refused("cannot open host.lock: %s" % e.strerror)
    try:
        # Shared, so no stop intent can be written until the lease is in place.
        deadline = time.monotonic() + LEASE_WAIT
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
                break
            except OSError as e:
                if e.errno not in (errno.EWOULDBLOCK, errno.EAGAIN):
                    raise Refused("cannot lock host.lock: %s" % e.strerror)
                if time.monotonic() > deadline:
                    raise Refused("host.lock stayed locked for %d seconds" % LEASE_WAIT)
                time.sleep(0.05)
        if os.path.exists(os.path.join(run_dir, "stopping")):
            raise Refused()
        base = "relay.%d-%s" % (os.getpid(), os.urandom(6).hex())
        temp = os.path.join(leases, "." + base + ".tmp")
        try:
            fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
        except OSError as e:
            raise Refused("cannot create a lease: %s" % e.strerror)
        try:
            os.fchmod(fd, 0o644)
            # Locked before it has its name, so the service never sees it free.
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                user = pwd.getpwuid(os.getuid()).pw_name
            except KeyError:
                user = ""
            meta = {"v": 1, "kind": "relay", "id": ident, "pid": os.getpid(), "uid": os.getuid(), "user": user, "started_at": time.time(), "note": note}
            data = (json.dumps(meta) + "\n").encode()
            write_all(fd, data)
            os.rename(temp, os.path.join(leases, base + ".lease"))
        except OSError as e:
            os.close(fd)
            try:
                os.unlink(temp)
            except OSError:
                pass
            raise Refused("cannot write a lease: %s" % e.strerror)
        return fd, meta, len(data)
    finally:
        os.close(lock)


def rewrite_lease(fd, meta, size):
    """
    A held lease's metadata again, for the idle service's status, in place: the lock is on this
    file, so it is never replaced. Padded with spaces (JSON allows them) to what the file held, so
    that a reader never finds the old metadata's tail after the new. Returns the file's size.
    """
    data = (json.dumps(meta) + "\n").encode()
    data += b" " * max(0, size - len(data))
    view = memoryview(data)
    offset = 0
    while offset < len(data):
        offset += os.pwrite(fd, view[offset:], offset)
    return len(data)


def bridge(sock):
    """Copies the ssh channel (stdin, stdout) to and from the daemon until either side ends."""

    def up():
        try:
            while True:
                data = os.read(0, CHUNK)
                if not data:
                    break
                sock.sendall(data)
        except OSError:
            pass
        os._exit(0)

    thread = threading.Thread(target=up)
    thread.daemon = True
    thread.start()
    try:
        while True:
            data = sock.recv(CHUNK)
            if not data:
                break
            write_all(1, data)
    except OSError:
        pass
    os._exit(0)


def close_inherited(keep):
    """Every fd but `keep`: sshd waits for the channel's pipes to close, whoever holds them."""
    null = os.open(os.devnull, os.O_RDWR)
    for fd in (0, 1, 2):
        if fd != null:
            os.dup2(null, fd)
    if null > 2:
        os.close(null)
    fds = None
    for listing in ("/proc/self/fd", "/dev/fd"):
        try:
            fds = [int(n) for n in os.listdir(listing)]
            break
        except (OSError, ValueError):
            pass
    if fds is None:
        try:
            limit = min(os.sysconf("SC_OPEN_MAX"), 65536)
        except (ValueError, OSError):
            limit = 1024
        fds = range(3, limit)
    for fd in fds:
        if fd > 2 and fd not in keep:
            try:
                os.close(fd)
            except OSError:
                pass


class Conn(object):
    def __init__(self, sock, now):
        self.sock = sock
        self.rbuf = bytearray()
        self.wbuf = bytearray()
        self.ready = False
        self.opened = now
        self.last = now
        self.sent = 0
        self.exit_sent = False
        self.watch = None  # the Watch, on a monitor process's connection

    def fileno(self):
        return self.sock.fileno()

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


class Watch(object):
    """A monitor process's command, which cc-remote runs: its output so far, and what was acknowledged."""

    def __init__(self, ident, conn, token):
        self.ident = ident
        self.conn = conn
        self.token = token
        self.received = 0  # bytes of the command's stdout passed on to the monitor process
        self.acked = -1  # what cc-remote was last told it may drop; -1 until it's told on this connection
        self.ended = False


class Daemon(object):
    def __init__(self, folder, lsock, command, cwd, session, grace, idle, lang="en"):
        self.folder = folder
        self.lsock = lsock
        self.command = command
        self.cwd = cwd
        self.session = session
        self.grace = grace
        self.idle = idle
        self.lang = lang
        # The activity lease (see the top), on a host with leases/: `managed` once it was seen.
        self.run_dir = os.environ.get("VM_ON_DEMAND_RUN_DIR") or "/run/vm-on-demand"
        self.managed = os.path.isdir(os.path.join(self.run_dir, "leases"))
        self.lease = None  # the fd that holds it
        self.lease_meta = None
        self.lease_size = 0
        self.turns = 0  # user messages passed to claude under the lease and not yet answered by a result
        self.own_turn = False  # claude is at a turn it began itself, with no user message waiting
        self.background = {}  # claude's background tasks that are work, as it last listed them: task_id to description
        self.fold_at = None
        try:
            self.fold_wait = float(os.environ.get("CC_REMOTE_RELAY_FOLD_SECONDS", FOLD_WAIT))
        except ValueError:
            self.fold_wait = FOLD_WAIT
        self.in_line = bytearray()  # the start of a line of claude's input, held until it ends
        self.out_line = bytearray()  # the same of claude's output, read for its results
        self.out_newline = True  # whether claude's output so far ends a line
        self.seen_session = ""
        self.refused = []  # (user message, what to say) for turns to end in claude's output
        now = time.monotonic()
        self.conn = None
        self.waiting = []  # connections that haven't said hello yet
        self.detached_at = now
        # claude's output: out_buf holds the bytes from out_base on, unacknowledged.
        self.out_buf = bytearray()
        self.out_base = 0
        self.out_eof = False
        self.err_pending = bytearray()
        self.err_offset = 0
        self.err_eof = False
        # claude's input: in_recv bytes accepted so far, in_pending of them not yet written.
        self.in_recv = 0
        self.in_pending = bytearray()
        self.close_at = None
        self.ack_due = False
        self.proc = None
        self.in_fd = self.out_fd = self.err_fd = None
        self.exited_at = None
        self.status = None  # (code, signal name) once claude is gone and its output read
        self.kill_at = None
        self.terminating = False
        self.stopping = False  # SIGTERM: stop claude, then go without keeping anything
        self.bye = False
        self.results = queue.Queue()
        self.running = set()
        self.done = {}
        self.done_order = []
        self.undelivered = []
        self.watches = {}
        self.next_watch = 1
        self.wake_r, self.wake_w = os.pipe()
        os.set_blocking(self.wake_r, False)
        os.set_blocking(self.wake_w, False)

    @property
    def out_total(self):
        return self.out_base + len(self.out_buf)

    # Setup.

    def start(self):
        try:
            self.proc = self.spawn(self.command)
        except OSError as e:
            # Reported as claude's own failure would be: on stderr, then an exit.
            message = "cc-remote relay: cannot run %s: %s\n" % (self.command[0], e.strerror)
            self.proc = self.spawn([sys.executable, "-S", "-c", "import sys; sys.stderr.write(sys.argv[1]); sys.exit(127)", message])
        self.in_fd = self.proc.stdin.fileno()
        self.out_fd = self.proc.stdout.fileno()
        self.err_fd = self.proc.stderr.fileno()
        for fd in (self.in_fd, self.out_fd, self.err_fd):
            os.set_blocking(fd, False)
        self.lsock.setblocking(False)
        write_text(os.path.join(self.folder, "host"), socket.gethostname())
        write_text(os.path.join(self.folder, "pid"), str(os.getpid()))
        if self.session:
            write_text(os.path.join(self.folder, "session"), self.session)
        for sig in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, self.on_signal)
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        signal.set_wakeup_fd(self.wake_w)
        sweep(self.folder)

    def spawn(self, command):
        env = dict(os.environ)
        env.update(CC_REMOTE_RUN=self.folder, CC_REMOTE_PYTHON=sys.executable or "python3", CC_REMOTE_RELAY=SCRIPT)
        return subprocess.Popen(
            command, cwd=self.cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            start_new_session=True, close_fds=True, env=env)

    def on_signal(self, signum, frame_):
        self.stopping = True

    # claude.

    def terminate(self, now):
        if self.terminating:
            return
        self.terminating = True
        self.signal_group(signal.SIGTERM)
        self.kill_at = now + KILL_AFTER

    def signal_group(self, sig):
        if self.proc is None:
            return
        try:
            os.killpg(self.proc.pid, sig)
        except OSError:
            pass

    def close_input(self):
        if self.in_fd is not None:
            try:
                self.proc.stdin.close()
            except OSError:
                pass
            self.in_fd = None
        self.in_pending = bytearray()
        self.in_line = bytearray()

    def take_input(self, data):
        """Input for claude: on a host with leases, a line at a time, since a user message needs a lease first."""
        if not self.in_line and not os.path.isdir(os.path.join(self.run_dir, "leases")):
            self.in_pending += data
            return
        self.managed = True
        for line in split_lines(self.in_line, data):
            self.pass_line(line)

    def pass_line(self, line):
        """A whole line for claude; a user message only under a lease, which the turns before it may hold already."""
        message = parse(line) if b'"user"' in line else None
        if message is not None and message.get("type") == "user":
            if self.lease is None:
                try:
                    self.take("cc-remote turn")
                except Refused as e:
                    stopping, failed = REFUSED.get(self.lang, REFUSED["en"])
                    self.refused.append((message, stopping if e.reason is None else failed % e.reason))
                    self.end_refused()
                    return
            if self.lease is not None:
                self.turns += 1
                self.fold_at = None
                self.describe()
        self.in_pending += line

    def lease_id(self):
        return "session:" + self.session if self.session else "run:" + os.path.basename(self.folder)

    def take(self, note):
        """Takes a lease saying `note`, on a host with leases/. Raises Refused."""
        got = acquire_lease(self.run_dir, self.lease_id(), note)
        if got is not None:
            self.lease, self.lease_meta, self.lease_size = got

    def describe(self):
        """
        Has the held lease's note say what it is held for now: a user's turn or one claude began,
        and the background tasks by their descriptions. Only for showing: a failed write changes nothing.
        """
        if self.lease is None:
            return
        parts = []
        if self.turns:
            parts.append("turn")
        elif self.own_turn:
            parts.append("turn by claude")
        if self.background:
            parts.append("background: " + ", ".join(self.background.values()))
        if not parts:
            return
        note = "cc-remote " + "; ".join(parts)
        if len(note) > NOTE_MAX:
            note = note[:NOTE_MAX - 1] + "\u2026"
        if note == self.lease_meta.get("note"):
            return
        self.lease_meta["note"] = note
        try:
            self.lease_size = rewrite_lease(self.lease, self.lease_meta, self.lease_size)
        except OSError:
            pass

    def keep(self, note):
        """
        A lease for work claude does without a user message waiting, unless one is held. While the
        host shuts down, or the lease fails, the work goes on without one: it isn't ours to refuse.
        """
        if self.lease is None:
            try:
                self.take(note)
            except Refused:
                pass

    def settle(self):
        """Lets the lease go once nothing claude does needs it."""
        if self.turns == 0 and not self.own_turn and not self.background:
            self.release()

    def release(self):
        """Lets the lease go: the idle shutdown sees it free, and removes it itself."""
        self.fold_at = None
        if self.lease is not None:
            try:
                os.close(self.lease)
            except OSError:
                pass
            self.lease = None
            self.lease_meta = None
            self.lease_size = 0

    def end_refused(self):
        """Ends the turns claude didn't get, in its output where a line of its own ends."""
        while self.refused and self.out_newline:
            message, text = self.refused.pop(0)
            self.out_buf += self.refusal(message, text)

    def refusal(self, message, text):
        """A turn's end as claude writes one, saying `text`: what the SDK and cc-remote take for an answer."""
        sid = self.seen_session or self.session or message.get("session_id") or ""
        if not isinstance(sid, str):
            sid = ""
        usage = {"input_tokens": 0, "output_tokens": 0, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0}
        state = "CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1" in self.command or os.environ.get("CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS") == "1"
        lines = []
        if state:
            lines.append({"type": "system", "subtype": "session_state_changed", "state": "running", "uuid": uuid4(), "session_id": sid})
        if "--replay-user-messages" in self.command:
            uuid = message.get("uuid")
            lines.append(dict(message, isReplay=True, session_id=sid, uuid=uuid if isinstance(uuid, str) and uuid else uuid4()))
        lines.append({
            "type": "assistant",
            "message": {"id": "msg_ccr_" + os.urandom(12).hex(), "type": "message", "role": "assistant", "model": "<synthetic>",
                        "content": [{"type": "text", "text": text}], "stop_reason": "end_turn", "stop_sequence": None, "usage": usage},
            "parent_tool_use_id": None, "session_id": sid, "uuid": uuid4()})
        lines.append({
            "type": "result", "subtype": "success", "is_error": False, "duration_ms": 0, "duration_api_ms": 0, "num_turns": 0,
            "result": text, "stop_reason": "end_turn", "session_id": sid, "total_cost_usd": 0, "usage": usage, "modelUsage": {},
            "permission_denials": [], "uuid": uuid4()})
        if state:
            lines.append({"type": "system", "subtype": "session_state_changed", "state": "idle", "uuid": uuid4(), "session_id": sid})
        return b"".join(json.dumps(line, separators=(",", ":")).encode() + b"\n" for line in lines)

    def read_output(self, now):
        try:
            data = os.read(self.out_fd, CHUNK)
        except OSError as e:
            if e.errno in (errno.EAGAIN, errno.EINTR):
                return
            data = b""
        if data:
            self.out_buf += data
            self.out_newline = data.endswith(b"\n")
            if self.managed:
                for line in split_lines(self.out_line, data):
                    self.saw_output(parse(line), now)
                if len(self.out_line) > OUT_CAP:
                    # Too long to be a result; what follows the cut won't parse.
                    self.out_line = bytearray()
                self.end_refused()
        else:
            self.end_output()

    def saw_output(self, message, now):
        """
        A line of claude's output: results end turns, its list of background tasks says what runs
        past them, and its own output shows a turn going on, one it began itself when no user
        message waits (claude takes up a background task's end so).
        """
        kind = message.get("type") if message is not None else None
        subtype = message.get("subtype") if kind == "system" else None
        if message is not None and isinstance(message.get("session_id"), str) and message["session_id"]:
            self.seen_session = message["session_id"]
        if kind == "result":
            # A turn claude began itself ends before the user messages that came during it.
            if self.own_turn:
                self.own_turn = False
            else:
                self.turns = max(0, self.turns - 1)
            if self.turns > 0:
                self.fold_at = now + self.fold_wait
            self.settle()
            self.describe()
        elif subtype == "background_tasks_changed":
            # All of them each time, so a missed one can't leave a task behind. Ambient ones, such as
            # watchers, are not work.
            tasks = message.get("tasks")
            if isinstance(tasks, list):
                self.background = {}
                for i, t in enumerate(tasks):
                    if isinstance(t, dict) and not t.get("ambient"):
                        key = t.get("task_id") if isinstance(t.get("task_id"), str) else "#%d" % i
                        self.background[key] = task_name(t)
                if self.background:
                    self.keep("cc-remote background tasks")
                    self.describe()
                else:
                    self.settle()
                    self.describe()
        elif kind != "keep_alive" and subtype not in IDLE_NOTICES and (message is None or message.get("parent_tool_use_id") is None):
            # claude is still at a turn, so nothing was folded. Its idle and background notices, and
            # its subagents' output, don't say so.
            self.fold_at = None
            if kind in ("assistant", "stream_event") and self.turns == 0 and not self.own_turn:
                self.own_turn = True
                self.keep("cc-remote turn by claude")
                self.describe()

    def end_output(self):
        if self.out_fd is not None:
            try:
                self.proc.stdout.close()
            except OSError:
                pass
            self.out_fd = None
            self.out_eof = True

    def read_errors(self):
        try:
            data = os.read(self.err_fd, CHUNK)
        except OSError as e:
            if e.errno in (errno.EAGAIN, errno.EINTR):
                return
            data = b""
        if not data:
            self.end_errors()
            return
        if self.conn is not None and self.conn.ready:
            self.conn.wbuf += frame(ERR, self.err_offset, data)
        else:
            self.err_pending += data
            if len(self.err_pending) > ERR_CAP:
                del self.err_pending[:len(self.err_pending) - ERR_CAP]
        self.err_offset += len(data)

    def end_errors(self):
        if self.err_fd is not None:
            try:
                self.proc.stderr.close()
            except OSError:
                pass
            self.err_fd = None
            self.err_eof = True

    def write_input(self):
        try:
            n = os.write(self.in_fd, self.in_pending)
        except OSError as e:
            if e.errno in (errno.EAGAIN, errno.EINTR):
                return
            # claude is gone; its exit shows up shortly.
            self.close_input()
            return
        del self.in_pending[:n]
        self.maybe_close_input()

    def maybe_close_input(self):
        if self.close_at is not None and self.in_recv >= self.close_at and self.in_line:
            # The input ends inside a line: claude gets that line as it is.
            line, self.in_line = bytes(self.in_line), bytearray()
            self.pass_line(line)
        if self.close_at is not None and self.in_recv >= self.close_at and not self.in_pending:
            self.close_input()

    def reap(self, now):
        if self.exited_at is None and self.proc.poll() is not None:
            self.exited_at = now
            self.close_input()
            # Its turns and its background tasks end with it.
            self.turns = 0
            self.own_turn = False
            self.background = {}
            self.refused = []
            self.release()
        if self.exited_at is not None and now - self.exited_at > 2.0:
            # A child of claude's that kept its output open doesn't hold the exit back.
            self.end_output()
            self.end_errors()
        if self.status is None and self.exited_at is not None and self.out_eof and self.err_eof:
            code = self.proc.returncode
            if code < 0:
                try:
                    name = signal.Signals(-code).name
                except ValueError:
                    name = "SIGKILL"
                self.status = (0, name)
            else:
                self.status = (code, "")

    # Connections.

    def accept(self, now):
        while True:
            try:
                sock, _ = self.lsock.accept()
            except OSError:
                return
            sock.setblocking(False)
            self.waiting.append(Conn(sock, now))

    def drop(self, conn, now):
        conn.close()
        if conn is self.conn:
            self.conn = None
            self.detached_at = now
        elif conn in self.waiting:
            self.waiting.remove(conn)
        elif conn.watch is not None:
            self.close_watch(conn.watch)

    def receive(self, conn, now):
        try:
            data = conn.sock.recv(1 << 20)
        except OSError as e:
            if e.errno in (errno.EAGAIN, errno.EINTR):
                return
            data = b""
        if not data:
            self.drop(conn, now)
            return
        if conn.watch is not None:
            return
        conn.last = now
        conn.rbuf += data
        while len(conn.rbuf) >= HEADER.size:
            kind, value, length = HEADER.unpack_from(conn.rbuf)
            if length > MAX_FRAME:
                self.drop(conn, now)
                return
            if len(conn.rbuf) < HEADER.size + length:
                break
            payload = bytes(conn.rbuf[HEADER.size:HEADER.size + length])
            del conn.rbuf[:HEADER.size + length]
            if not self.handle(conn, kind, value, payload, now):
                return

    def fatal(self, conn, message, now):
        try:
            conn.sock.setblocking(True)
            conn.sock.settimeout(2)
            conn.sock.sendall(bytes(conn.wbuf) + frame(FATAL, 0, message.encode()))
        except OSError:
            pass
        self.drop(conn, now)

    def handle(self, conn, kind, value, payload, now):
        """One frame; False when the connection was dropped, or is no longer cc-remote's."""
        if not conn.ready:
            if kind == WATCH_OPEN and valid_id(payload.decode("ascii", "replace")):
                self.open_watch(conn, payload)
                return False
            if kind != CHELLO:
                self.drop(conn, now)
                return False
            if not self.out_base <= value <= self.out_total:
                self.fatal(conn, "relay: cannot resume claude's output at byte %d (have %d to %d)" % (value, self.out_base, self.out_total), now)
                return False
            if self.conn is not None:
                self.conn.close()
            self.waiting.remove(conn)
            self.conn = conn
            conn.ready = True
            conn.sent = value
            # The monitors still running; cc-remote stops any other it runs for this daemon.
            hello = json.dumps({"v": PROTOCOL, "pid": os.getpid(), "watches": sorted(self.watches)}).encode()
            conn.wbuf += frame(HELLO, self.in_recv, hello)
            for watch in self.watches.values():
                conn.wbuf += frame(WATCH, watch.ident, watch.token)
                watch.acked = -1
            if self.err_pending:
                conn.wbuf += frame(ERR, self.err_offset - len(self.err_pending), bytes(self.err_pending))
                self.err_pending = bytearray()
            for result in self.undelivered:
                conn.wbuf += result
            self.undelivered = []
            return True
        if kind == IN:
            if value > self.in_recv:
                self.fatal(conn, "relay: claude's input skips from byte %d to %d" % (self.in_recv, value), now)
                return False
            fresh = payload[self.in_recv - value:]
            if fresh and self.in_fd is not None and self.close_at is None:
                self.take_input(fresh)
            # Acknowledged whole, a refused message too: cc-remote must not send it again.
            self.in_recv += len(fresh)
            self.ack_due = True
        elif kind == OUT_ACK:
            if self.out_base < value <= self.out_total:
                del self.out_buf[:value - self.out_base]
                self.out_base = value
        elif kind == PING:
            conn.wbuf += frame(PONG, value)
        elif kind == CLOSE_IN:
            self.close_at = value
            self.maybe_close_input()
        elif kind == TERM:
            self.terminate(now)
        elif kind == BYE:
            self.bye = True
        elif kind == EXEC:
            self.exec(conn, value, payload)
        elif kind in (WATCH_OUT, WATCH_ERR, WATCH_END):
            self.watch_frame(kind, value, payload)
        return True

    def send(self, conn, now):
        while len(conn.wbuf) < SEND_AHEAD and conn.sent < self.out_total:
            start = conn.sent - self.out_base
            chunk = bytes(self.out_buf[start:start + CHUNK])
            conn.wbuf += frame(OUT, conn.sent, chunk)
            conn.sent += len(chunk)
        if self.status is not None and not conn.exit_sent and conn.sent == self.out_total and not self.stopping:
            code, name = self.status
            conn.wbuf += frame(EXIT, code, name.encode())
            conn.exit_sent = True
        if not conn.wbuf:
            return
        try:
            n = conn.sock.send(conn.wbuf)
        except OSError as e:
            if e.errno in (errno.EAGAIN, errno.EINTR):
                return
            self.drop(conn, now)
            return
        del conn.wbuf[:n]

    def wants_send(self, conn):
        return bool(conn.wbuf) or conn.sent < self.out_total or (self.status is not None and not conn.exit_sent)

    # Monitor commands, which cc-remote runs on its own machine for the monitor processes here.

    def open_watch(self, conn, token):
        self.waiting.remove(conn)
        watch = Watch(self.next_watch, conn, token)
        self.next_watch += 1
        self.watches[watch.ident] = watch
        conn.watch = watch
        if self.conn is not None and self.conn.ready:
            self.conn.wbuf += frame(WATCH, watch.ident, token)

    def watching(self, conn):
        """Whether a connection is a running monitor's."""
        return conn.watch is not None and self.watches.get(conn.watch.ident) is conn.watch

    def close_watch(self, watch):
        """The monitor process is gone, or has its end: cc-remote stops the command, if it still runs."""
        if self.watches.pop(watch.ident, None) is None:
            return
        watch.conn.close()
        if self.conn is not None and self.conn.ready:
            self.conn.wbuf += frame(WATCH_CLOSED, watch.ident)

    def watch_frame(self, kind, ident, payload):
        watch = self.watches.get(ident)
        if watch is None or watch.ended:
            return
        if kind == WATCH_ERR:
            watch.conn.wbuf += frame(WATCH_ERR, 0, payload)
            return
        if len(payload) < OFFSET.size:
            return
        (offset,) = OFFSET.unpack_from(payload)
        if kind == WATCH_END:
            if len(payload) >= END.size and offset == watch.received:
                watch.conn.wbuf += frame(WATCH_END, END.unpack_from(payload)[1] & 0xff)
                watch.ended = True
            return
        data = payload[OFFSET.size:]
        if offset > watch.received or offset + len(data) <= watch.received:
            return
        watch.conn.wbuf += frame(WATCH_OUT, 0, data[watch.received - offset:])
        watch.received = offset + len(data)

    def send_watch(self, conn, now):
        try:
            n = conn.sock.send(conn.wbuf)
        except OSError as e:
            if e.errno in (errno.EAGAIN, errno.EINTR):
                return
            self.drop(conn, now)
            return
        del conn.wbuf[:n]
        if not conn.wbuf and conn.watch.ended:
            self.close_watch(conn.watch)

    def ack_watches(self):
        """Lets cc-remote drop what the monitor processes keep up with, and send them more."""
        for watch in self.watches.values():
            if watch.received != watch.acked and len(watch.conn.wbuf) < SEND_AHEAD:
                self.conn.wbuf += frame(WATCH_ACK, watch.ident, OFFSET.pack(watch.received))
                watch.acked = watch.received

    # Commands cc-remote runs on the host over this connection, such as reading a plan file.

    def exec(self, conn, ident, payload):
        if ident in self.running:
            return
        if ident in self.done:
            conn.wbuf += self.done[ident]
            return
        if len(payload) < 4:
            return
        (size,) = struct.unpack_from(">I", payload)
        script = payload[4:4 + size].decode("utf-8", "replace")
        data = payload[4 + size:]
        self.running.add(ident)
        thread = threading.Thread(target=self.exec_thread, args=(ident, script, data))
        thread.daemon = True
        thread.start()

    def exec_thread(self, ident, script, data):
        try:
            proc = subprocess.Popen(["/bin/sh", "-c", script], cwd=self.cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            try:
                out, err = proc.communicate(data, timeout=EXEC_TIMEOUT)
                code = proc.returncode
            except subprocess.TimeoutExpired:
                proc.kill()
                out, err = proc.communicate()
                code = 124
        except Exception as e:  # noqa: BLE001 - reported to cc-remote
            out, err, code = b"", str(e).encode(), 127
        if code < 0:
            code = 128 - code
        self.results.put((ident, frame(RESULT, ident, struct.pack(">iI", code, len(out)) + out + err[:4096])))
        try:
            os.write(self.wake_w, b"r")
        except OSError:
            pass

    def collect_results(self):
        while True:
            try:
                ident, result = self.results.get_nowait()
            except queue.Empty:
                return
            self.running.discard(ident)
            if len(result) <= RESULT_KEPT_MAX:
                self.done[ident] = result
                self.done_order.append(ident)
                while len(self.done_order) > RESULTS_KEPT:
                    self.done.pop(self.done_order.pop(0), None)
            if self.conn is not None and self.conn.ready:
                self.conn.wbuf += result
            else:
                self.undelivered.append(result)

    # The loop.

    def loop(self):
        while True:
            now = time.monotonic()
            self.reap(now)
            if self.fold_at is not None and now >= self.fold_at:
                self.turns = 0
                self.fold_at = None
                self.settle()
            if self.stopping:
                self.terminate(now)
            if self.terminating and self.kill_at is not None and now >= self.kill_at:
                self.signal_group(signal.SIGKILL)
                self.kill_at = None
            attached = self.conn is not None and self.conn.ready
            if not attached and now - self.detached_at > self.grace:
                self.terminate(now)
            # Done once claude has finished and its output reached cc-remote (a bye), or no one
            # will come for it: cc-remote asked for the end and left, or the grace ran out.
            if self.status is not None and (self.bye or self.stopping or (not attached and (self.terminating or now - self.detached_at > self.grace))):
                return
            for conn in list(self.waiting):
                if now - conn.opened > HELLO_WAIT:
                    self.drop(conn, now)
            if attached and now - self.conn.last > self.idle:
                self.drop(self.conn, now)
                attached = False
            if attached and self.ack_due:
                self.conn.wbuf += frame(IN_ACK, self.in_recv)
                self.ack_due = False
            if attached:
                self.ack_watches()

            readers = [self.lsock, self.wake_r] + self.waiting
            writers = []
            for watch in self.watches.values():
                readers.append(watch.conn)
                if watch.conn.wbuf:
                    writers.append(watch.conn)
            if self.out_fd is not None and len(self.out_buf) < OUT_CAP:
                readers.append(self.out_fd)
            if self.err_fd is not None:
                readers.append(self.err_fd)
            if self.conn is not None:
                readers.append(self.conn)
                if self.conn.ready and self.wants_send(self.conn):
                    writers.append(self.conn)
            if self.in_fd is not None and self.in_pending:
                writers.append(self.in_fd)
            timeout = 1.0
            if self.exited_at is not None and self.status is None:
                timeout = 0.1
            if self.fold_at is not None:
                timeout = max(0.0, min(timeout, self.fold_at - now))
            try:
                readable, writable, _ = select.select(readers, writers, [], timeout)
            except InterruptedError:
                continue
            now = time.monotonic()
            for item in readable:
                if item is self.lsock:
                    self.accept(now)
                elif item == self.wake_r:
                    try:
                        os.read(self.wake_r, 4096)
                    except OSError:
                        pass
                    self.collect_results()
                elif item == self.out_fd:
                    self.read_output(now)
                elif item == self.err_fd:
                    self.read_errors()
                elif isinstance(item, Conn) and (item is self.conn or item in self.waiting or self.watching(item)):
                    self.receive(item, now)
            for item in writable:
                if item == self.in_fd and self.in_fd is not None:
                    self.write_input()
                elif item is self.conn and self.conn is not None:
                    self.send(item, now)
                elif isinstance(item, Conn) and self.watching(item):
                    self.send_watch(item, now)

    def finish(self):
        """Leaves nothing behind: claude's group, the connections, the run folder, the lease."""
        if self.status is None or self.terminating:
            self.signal_group(signal.SIGKILL)
        self.release()
        if self.conn is not None:
            try:
                self.conn.sock.setblocking(True)
                self.conn.sock.settimeout(2)
                if self.conn.ready and self.conn.wbuf:
                    self.conn.sock.sendall(bytes(self.conn.wbuf))
            except OSError:
                pass
            self.conn.close()
        for conn in self.waiting:
            conn.close()
        for watch in list(self.watches.values()):
            watch.conn.close()
        try:
            self.lsock.close()
        except OSError:
            pass
        os.chdir("/")
        remove_tree(self.folder)


def sweep(own):
    """Removes the run folders of daemons that died without cleaning up, as at a reboot."""
    root = os.path.dirname(own)
    try:
        names = os.listdir(root)
    except OSError:
        return
    now = time.time()
    for name in names:
        path = os.path.join(root, name)
        if path == own or not valid_id(name) or not ours(path):
            continue
        try:
            if now - os.stat(path).st_mtime < 60:
                continue
        except OSError:
            continue
        pid = read_text(os.path.join(path, "pid"))
        if pid.isdigit() and alive(int(pid)):
            continue
        remove_tree(path)


def log_crash(folder):
    try:
        path = os.path.join(os.path.dirname(folder), "relay-errors.log")
        if os.path.exists(path) and os.path.getsize(path) > (1 << 20):
            os.unlink(path)
        with open(path, "a") as f:
            f.write("%s %s\n%s\n" % (time.strftime("%Y-%m-%dT%H:%M:%S"), folder, traceback.format_exc()))
    except OSError:
        pass


def daemon(folder, lsock, command, cwd, session, grace, idle, lang):
    close_inherited({lsock.fileno()})
    d = Daemon(folder, lsock, command, cwd, session, grace, idle, lang)
    try:
        d.start()
        d.loop()
    except Exception:  # noqa: BLE001 - nothing else would ever see it
        log_crash(folder)
        d.terminating = True
    finally:
        d.finish()
    os._exit(0)


def parse_run(argv):
    if "--" not in argv:
        raise SystemExit("relay: run needs -- before the command")
    split = argv.index("--")
    head, command = argv[:split], argv[split + 1:]
    if not head or not command:
        raise SystemExit("relay: usage: run <id> [options] -- <command...>")
    opts = {"session": "", "grace": 1800.0, "idle": 60.0, "lang": "en"}
    ident = head[0]
    rest = head[1:]
    while rest:
        flag = rest.pop(0)
        if flag not in ("--session", "--grace", "--idle", "--lang") or not rest:
            raise SystemExit("relay: unknown option %s" % flag)
        value = rest.pop(0)
        opts[flag[2:]] = value if flag in ("--session", "--lang") else float(value)
    if not valid_id(ident):
        raise SystemExit("relay: bad id %r" % ident)
    return ident, opts, command


def run(argv):
    ident, opts, command = parse_run(argv)
    cwd = os.getcwd()
    root = run_root()
    if not os.path.isdir(root):
        os.makedirs(root, 0o700)
    os.chmod(root, 0o700)
    folder = os.path.join(root, ident)
    os.mkdir(folder, 0o700)
    # A relative path, so a long $HOME can't overrun the 108 bytes a socket path may have.
    os.chdir(folder)
    lsock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    lsock.bind("s")
    lsock.listen(8)
    pid = os.fork()
    if pid == 0:
        try:
            os.setsid()
            if os.fork() != 0:
                os._exit(0)
            daemon(folder, lsock, command, cwd, opts["session"], opts["grace"], opts["idle"], opts["lang"])
        finally:
            os._exit(1)
    os.waitpid(pid, 0)
    lsock.close()
    # Listening already, so this connects before the daemon gets to accept.
    bridge(connect("s"))


def gone(why):
    sys.stderr.write("%s %s\n" % (GONE_TOKEN, why))
    sys.stderr.flush()
    os._exit(GONE)


def attach(argv):
    if len(argv) != 1 or not valid_id(argv[0]):
        raise SystemExit("relay: usage: attach <id>")
    folder = os.path.join(run_root(), argv[0])
    try:
        os.chdir(folder)
        sock = connect("s")
    except OSError as e:
        gone("no relay for this session here (%s)" % e.strerror)
    bridge(sock)


def reap(argv):
    if len(argv) != 1:
        raise SystemExit("relay: usage: reap <session id>")
    session = argv[0]
    root = run_root()
    try:
        names = os.listdir(root)
    except OSError:
        return
    waiting = []
    for name in names:
        path = os.path.join(root, name)
        if not valid_id(name) or read_text(os.path.join(path, "session")) != session or not ours(path):
            continue
        pid = read_text(os.path.join(path, "pid"))
        # A daemon answers on its socket; connecting and leaving without a hello disturbs nothing.
        # Relative, as in run and attach: a long $HOME must not make a live daemon look dead.
        try:
            os.chdir(path)
            connect("s").close()
        except OSError:
            remove_tree(path)
            continue
        if pid.isdigit():
            try:
                os.kill(int(pid), signal.SIGTERM)
                waiting.append((int(pid), path))
            except OSError:
                remove_tree(path)
    deadline = time.monotonic() + KILL_AFTER + 3
    for pid, path in waiting:
        while alive(pid) and os.path.exists(path) and time.monotonic() < deadline:
            time.sleep(0.05)
        if not os.path.exists(path):
            continue
        if time.monotonic() >= deadline:
            sys.stderr.write("cc-remote relay: an earlier claude for session %s did not stop in time\n" % session)


def monitor(argv):
    if not argv or not valid_id(argv[0]):
        raise SystemExit("relay: usage: monitor <token> [<command>]")
    folder = os.environ.get("CC_REMOTE_RUN", "")
    try:
        if not folder:
            raise OSError(errno.ENOENT, "CC_REMOTE_RUN is not set")
        os.chdir(folder)
        sock = connect("s")
        sock.sendall(frame(WATCH_OPEN, 0, argv[0].encode()))
    except OSError as e:
        sys.stderr.write("cc-remote: this session's relay is not reachable here (%s)\n" % (e.strerror or e))
        sys.exit(1)
    buf = bytearray()
    try:
        while True:
            data = sock.recv(CHUNK)
            if not data:
                break
            buf += data
            while len(buf) >= HEADER.size:
                kind, value, length = HEADER.unpack_from(buf)
                if len(buf) < HEADER.size + length:
                    break
                payload = bytes(buf[HEADER.size:HEADER.size + length])
                del buf[:HEADER.size + length]
                if kind == WATCH_OUT:
                    write_all(1, payload)
                elif kind == WATCH_ERR:
                    write_all(2, payload)
                elif kind == WATCH_END:
                    os._exit(value)
    except OSError:
        os._exit(1)
    sys.stderr.write("cc-remote: the session's relay ended before the command did\n")
    os._exit(1)


def main():
    if sys.version_info < (3, 6):
        sys.stderr.write("cc-remote relay needs Python 3.6 or later\n")
        sys.exit(2)
    if len(sys.argv) < 2:
        raise SystemExit("relay: usage: run|attach|reap|monitor ...")
    command, argv = sys.argv[1], sys.argv[2:]
    if command == "run":
        run(argv)
    elif command == "attach":
        attach(argv)
    elif command == "reap":
        reap(argv)
    elif command == "monitor":
        monitor(argv)
    else:
        raise SystemExit("relay: unknown command %s" % command)


if __name__ == "__main__":
    main()
