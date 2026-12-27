#!/usr/bin/env python3
"""Unit and isolated subprocess tests for the Herdr OpenCode launcher."""

from __future__ import annotations

import base64
import hashlib
import importlib.machinery
import importlib.util
import json
import os
import re
import select
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
LAUNCHER_PATH = ROOT / "bin" / "herdr-opencode"

_loader = importlib.machinery.SourceFileLoader("herdr_opencode_under_test", str(LAUNCHER_PATH))
_spec = importlib.util.spec_from_loader(_loader.name, _loader)
launcher = importlib.util.module_from_spec(_spec)
sys.modules[_loader.name] = launcher
_loader.exec_module(launcher)

TOKEN = "SYNTHETIC_OSC7577_TOKEN_NOT_REAL_42"
SECRET = "SYNTHETIC_USER_DATA_MUST_NOT_LEAK"
SID_A = "ses_a1b2c3d4e5f6sessionalpha01"
SID_B = "ses_b1c2d3e4f5a6sessionbravo01"
SID_MISSING = "ses_c1d2e3f4a5b6sessiongone001"
SID_OTHER = "ses_d1e2f3a4b5c6sessionother001"
TERMINAL_ID = "tSYNTH"

FAKE_OPENCODE = r'''#!__PYTHON__
import base64
import json
import os
import signal
import socket
import sys
import time


def read_config():
    path = os.environ.get("FAKE_OC_CONFIG")
    if not path:
        return {}
    try:
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    except Exception:
        return {}


def log(event, **fields):
    record = {"event": event, "pid": os.getpid(), "ppid": os.getppid()}
    record.update(fields)
    try:
        with open(os.environ["FAKE_OC_LOG"], "a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, separators=(",", ":"), sort_keys=True) + "\n")
    except Exception:
        pass


def env_flags():
    return {
        "token_present": any(key.lower() == "osc7577_token" for key in os.environ),
        "socket_present": any(key.lower() == "herdr_opencode_socket" for key in os.environ),
        "socket_value": os.environ.get("HERDR_OPENCODE_SOCKET"),
        "marker": os.environ.get("FAKE_OC_MARKER"),
    }


def run_api(args):
    cfg = read_config()
    sid = None
    for index, arg in enumerate(args):
        if arg == "--param" and index + 1 < len(args):
            pair = args[index + 1]
            if pair.startswith("sessionID="):
                sid = pair.split("=", 1)[1]
    log("api", argv=args, session_id=sid, cwd=os.getcwd(), **env_flags())
    response = None
    sequence = cfg.get("api_sequence")
    if isinstance(sequence, list) and sequence:
        count = 0
        counter = os.environ.get("FAKE_OC_COUNTER")
        if counter:
            try:
                with open(counter, encoding="utf-8") as handle:
                    count = int(handle.read().strip() or "0")
            except Exception:
                count = 0
            try:
                with open(counter, "w", encoding="utf-8") as handle:
                    handle.write(str(count + 1))
            except Exception:
                pass
        response = sequence[min(count, len(sequence) - 1)]
    else:
        responses = cfg.get("api_responses") or {}
        response = responses.get(sid, cfg.get("api_default")) if isinstance(responses, dict) else None
        if response is None:
            response = {
                "exit": 1,
                "stdout": "{\"_tag\":\"SessionNotFoundError\"}\n",
                "stderr": "HTTP 404 Not Found\n",
            }
    delay = response.get("delay")
    if isinstance(delay, (int, float)) and delay > 0:
        time.sleep(delay)
    stdout = response.get("stdout", "")
    stderr = response.get("stderr", "")
    if stdout:
        sys.stdout.write(stdout)
        sys.stdout.flush()
    if stderr:
        sys.stderr.write(stderr)
        sys.stderr.flush()
    log("api_result", session_id=sid, exit=response.get("exit", 0))
    sys.exit(int(response.get("exit", 0)))


def run_interactive(args):
    cfg = read_config()
    socket_path = os.environ.get("HERDR_OPENCODE_SOCKET")
    log("start", argv=args, cwd=os.getcwd(), **env_flags())
    ready = os.environ.get("FAKE_OC_READY")
    if ready:
        try:
            temporary = ready + ".tmp"
            with open(temporary, "w", encoding="utf-8") as handle:
                json.dump(
                    {
                        "pid": os.getpid(),
                        "ppid": os.getppid(),
                        "args": args,
                        "cwd": os.getcwd(),
                        "socket": socket_path,
                        **env_flags(),
                    },
                    handle,
                )
            os.replace(temporary, ready)
        except Exception:
            pass

    connections = []
    current = [None]
    on_signal = cfg.get("on_signal", "exit0")

    def handle_signal(signum, _frame):
        log("signal", signal=signum, **env_flags())
        if on_signal == "ignore":
            return
        for conn in list(connections):
            try:
                conn.close()
            except Exception:
                pass
        sys.exit(0)

    for signum in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(signum, handle_signal)

    control_path = os.environ.get("FAKE_OC_CONTROL")
    ack_path = os.environ.get("FAKE_OC_ACK")
    last_seq = -1
    while True:
        if not control_path or not ack_path:
            time.sleep(0.05)
            continue
        try:
            with open(control_path, encoding="utf-8") as handle:
                payload = json.load(handle)
        except Exception:
            time.sleep(0.01)
            continue
        seq = payload.get("seq")
        if not isinstance(seq, int) or seq <= last_seq:
            time.sleep(0.01)
            continue
        last_seq = seq
        for command in payload.get("commands") or []:
            op = command.get("op")
            if op == "connect":
                conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                conn.settimeout(2.0)
                try:
                    conn.connect(socket_path)
                    connections.append(conn)
                    current[0] = conn
                    log("connect", fd_index=len(connections) - 1)
                except Exception as error:
                    log("connect_error", error=type(error).__name__)
                    try:
                        conn.close()
                    except Exception:
                        pass
            elif op == "select":
                index = int(command["index"])
                if 0 <= index < len(connections):
                    current[0] = connections[index]
            elif op == "send":
                event = command["event"]
                data = (json.dumps(event, separators=(",", ":")) + "\n").encode("utf-8")
                try:
                    current[0].sendall(data)
                    log("sent", event=event)
                except Exception as error:
                    log("send_error", error=type(error).__name__)
            elif op == "raw":
                data = base64.b64decode(command["b64"].encode("ascii"))
                try:
                    current[0].sendall(data)
                    log("raw_sent", bytes=len(data))
                except Exception as error:
                    log("raw_error", error=type(error).__name__)
            elif op == "close":
                if current[0] is not None:
                    try:
                        current[0].close()
                    except Exception:
                        pass
                    current[0] = None
            elif op == "sleep":
                time.sleep(float(command.get("seconds", 0.1)))
            elif op == "marker":
                with open(command["path"], "w", encoding="utf-8") as handle:
                    handle.write(command.get("text", ""))
            elif op == "signal_default":
                signum = int(command["signal"])
                if signum not in (signal.SIGKILL, signal.SIGSTOP):
                    signal.signal(signum, signal.SIG_DFL)
                os.kill(os.getpid(), signum)
                time.sleep(0.2)
            elif op == "exit":
                code = int(command.get("code", 0))
                log("exit", code=code)
                for conn in list(connections):
                    try:
                        conn.close()
                    except Exception:
                        pass
                sys.exit(code)
        try:
            temporary = ack_path + ".tmp"
            with open(temporary, "w", encoding="utf-8") as handle:
                json.dump({"seq": seq}, handle)
            os.replace(temporary, ack_path)
        except Exception:
            pass
        time.sleep(0.01)


args = sys.argv[1:]
if args and args[0] == "api":
    run_api(args)
else:
    run_interactive(args)
'''

FAKE_HC = r'''#!__PYTHON__
import json
import os
import sys

record = {
    "event": "hc",
    "argv": sys.argv[1:],
    "cwd": os.getcwd(),
    "pid": os.getpid(),
    "token_present": any(key.lower() == "osc7577_token" for key in os.environ),
    "socket_present": any(key.lower() == "herdr_opencode_socket" for key in os.environ),
    "marker": os.environ.get("FAKE_OC_MARKER"),
}
path = os.environ.get("FAKE_HC_LOG")
if path:
    try:
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, separators=(",", ":"), sort_keys=True) + "\n")
    except Exception:
        pass
delay = os.environ.get("FAKE_HC_DELAY")
if delay:
    import time

    time.sleep(float(delay))
sys.exit(int(os.environ.get("FAKE_HC_EXIT", "0")))
'''


def _read_json(path: Path):
    try:
        with path.open(encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError, TypeError):
        return None


def _read_json_lines(path: Path) -> list[dict]:
    try:
        data = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return []
    events = []
    for line in data.splitlines():
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if isinstance(value, dict):
            events.append(value)
    return events


FRAME_RE = re.compile(rb"\x1b\]7577;([^\x1b]*):mac=([0-9a-f]{64})\x1b\\")


def parse_frames(testcase: unittest.TestCase, raw: bytes, token: str = TOKEN) -> list[dict]:
    frames = []
    for match in FRAME_RE.finditer(raw):
        body, mac = match.group(1), match.group(2)
        expected = hashlib.sha256(body + b":" + token.encode("utf-8")).hexdigest().encode("ascii")
        testcase.assertEqual(mac, expected)
        fields = {}
        for part in body.split(b":"):
            key, sep, value = part.partition(b"=")
            testcase.assertTrue(sep)
            fields[key] = value
        frame = {
            "pid": int(fields[b"pid"]),
            "time": int(fields[b"time"]),
            "raw": match.group(0),
        }
        if fields.get(b"clear") == b"1":
            frame["action"] = "clear"
        else:
            encoded = fields[b"argv"].split(b",")
            frame["argv"] = [base64.b64decode(part).decode("utf-8") for part in encoded]
            if b"cwd" in fields:
                frame["cwd"] = base64.b64decode(fields[b"cwd"]).decode("utf-8")
            frame["action"] = "set"
        frames.append(frame)
    return frames


class ManagedProcess:
    def __init__(self, proc: subprocess.Popen[bytes]):
        self.proc = proc
        self.streams: dict[int, list] = {}
        self.closed: set[int] = set()
        assert proc.stdout is not None and proc.stderr is not None
        self.out_fd = proc.stdout.fileno()
        self.err_fd = proc.stderr.fileno()
        for stream in (proc.stdout, proc.stderr):
            fd = stream.fileno()
            os.set_blocking(fd, False)
            self.streams[fd] = [stream, bytearray()]

    @property
    def pid(self) -> int:
        return self.proc.pid

    @property
    def returncode(self):
        return self.proc.poll()

    def pump(self) -> None:
        for fd, (stream, buffer) in list(self.streams.items()):
            if fd in self.closed:
                continue
            while True:
                try:
                    chunk = os.read(fd, 65536)
                except BlockingIOError:
                    break
                except OSError:
                    chunk = b""
                if not chunk:
                    self.closed.add(fd)
                    break
                buffer.extend(chunk)

    def _wait_readable(self, timeout: float) -> None:
        fds = [fd for fd in self.streams if fd not in self.closed]
        if not fds:
            time.sleep(min(max(timeout, 0.0), 0.01))
            return
        try:
            select.select(fds, [], [], timeout)
        except (OSError, ValueError):
            time.sleep(min(max(timeout, 0.0), 0.01))

    def wait(self, timeout: float = 5.0) -> int:
        deadline = time.monotonic() + timeout
        while True:
            self.pump()
            code = self.proc.poll()
            if code is not None:
                end = time.monotonic() + 0.5
                while time.monotonic() < end and len(self.closed) < len(self.streams):
                    self._wait_readable(0.02)
                    self.pump()
                return code
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AssertionError(f"launcher pid={self.pid} did not exit within {timeout}s")
            self._wait_readable(min(0.05, remaining))

    @property
    def stdout_bytes(self) -> bytes:
        self.pump()
        return bytes(self.streams[self.out_fd][1])

    @property
    def stderr_bytes(self) -> bytes:
        self.pump()
        return bytes(self.streams[self.err_fd][1])

    def close(self) -> None:
        for stream, _buffer in self.streams.values():
            try:
                stream.close()
            except Exception:
                pass
        if self.proc.poll() is None:
            try:
                os.killpg(self.proc.pid, signal.SIGKILL)
            except OSError:
                try:
                    self.proc.kill()
                except OSError:
                    pass
        try:
            self.proc.wait(timeout=2)
        except Exception:
            try:
                self.proc.kill()
            except Exception:
                pass
        try:
            os.killpg(self.proc.pid, signal.SIGKILL)
        except OSError:
            pass


class LauncherTestCase(unittest.TestCase):
    maxDiff = None

    def setUp(self) -> None:
        base = "/tmp/opencode" if os.path.isdir("/tmp/opencode") and os.access("/tmp/opencode", os.W_OK) else None
        self.tmp = Path(tempfile.mkdtemp(prefix="herdr-oc-test-", dir=base))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.fakebin = self.tmp / "fakebin"
        self.logs = self.tmp / "logs"
        self.home = self.tmp / "home"
        self.runtime = self.tmp / "run"
        self.tmpdir = self.tmp / "tmpdir"
        self.work = self.tmp / "work"
        for path in (self.fakebin, self.logs, self.home, self.runtime, self.tmpdir, self.work):
            path.mkdir(mode=0o700)
        os.chmod(self.runtime, 0o700)
        self.physical_work = Path(os.path.realpath(self.work))
        self.oc_log = self.logs / "opencode.jsonl"
        self.hc_log = self.logs / "hc.jsonl"
        self.ready_path = self.logs / "ready.json"
        self.control_path = self.logs / "control.json"
        self.ack_path = self.logs / "ack.json"
        self.counter_path = self.logs / "counter"
        self.config_path = self.logs / "config.json"
        self.empty_bin = self.tmp / "emptybin"
        self.empty_bin.mkdir(mode=0o700)
        self._write_script(self.fakebin / "opencode", FAKE_OPENCODE)
        self._write_script(self.fakebin / "hc", FAKE_HC)
        self.write_config()
        self.base_env = {
            "PATH": str(self.fakebin),
            "HOME": str(self.home),
            "TMPDIR": str(self.tmpdir),
            "XDG_RUNTIME_DIR": str(self.runtime),
            "FAKE_OC_LOG": str(self.oc_log),
            "FAKE_OC_CONFIG": str(self.config_path),
            "FAKE_OC_READY": str(self.ready_path),
            "FAKE_OC_CONTROL": str(self.control_path),
            "FAKE_OC_ACK": str(self.ack_path),
            "FAKE_OC_COUNTER": str(self.counter_path),
            "FAKE_OC_MARKER": "synthetic-marker",
            "FAKE_HC_LOG": str(self.hc_log),
            "HC_TERMINAL_ID": TERMINAL_ID,
            "OSC7577_TOKEN": TOKEN,
            "LANG": "C.UTF-8",
        }
        self.control_seq = 0

    def _write_script(self, path: Path, template: str) -> None:
        path.write_text(template.replace("__PYTHON__", sys.executable, 1), encoding="utf-8")
        path.chmod(0o755)

    def api_valid(self, session_id: str, agent=...) -> dict:
        payload = {
            "id": session_id,
            "title": "Fixture session",
            "location": {"directory": str(self.physical_work)},
            "secret": SECRET,
        }
        if agent is not ...:
            payload["agent"] = agent
        return {"exit": 0, "stdout": json.dumps({"data": payload}) + "\n", "stderr": ""}

    def api_missing(self) -> dict:
        return {
            "exit": 1,
            "stdout": json.dumps({"_tag": "SessionNotFoundError"}) + "\n",
            "stderr": "HTTP 404 Not Found\n",
        }

    def api_error(self, status: int = 503) -> dict:
        return {"exit": 1, "stdout": "", "stderr": f"HTTP {status} Service Unavailable\n"}

    def write_config(self, **overrides) -> None:
        config = {
            "api_responses": {
                SID_A: self.api_valid(SID_A, "fixture-alpha"),
                SID_B: self.api_valid(SID_B, "fixture-bravo"),
            },
            "api_default": self.api_missing(),
        }
        config.update(overrides)
        self.config_path.write_text(json.dumps(config), encoding="utf-8")

    def clear_logs(self) -> None:
        for path in (
            self.oc_log,
            self.hc_log,
            self.ready_path,
            self.control_path,
            self.ack_path,
            self.counter_path,
        ):
            try:
                path.unlink()
            except FileNotFoundError:
                pass
        self.control_seq = 0

    def env(self, **overrides) -> dict:
        env = dict(self.base_env)
        env.update(overrides)
        return env

    def start_launcher(self, args=(), env=None, cwd=None) -> ManagedProcess:
        proc = subprocess.Popen(
            [sys.executable, str(LAUNCHER_PATH), *args],
            cwd=str(cwd or self.work),
            env=dict(env if env is not None else self.base_env),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
        managed = ManagedProcess(proc)
        self.addCleanup(managed.close)
        return managed

    def wait_until(self, what: str, probe, timeout: float = 5.0):
        deadline = time.monotonic() + timeout
        last = None
        while time.monotonic() < deadline:
            try:
                value = probe()
            except Exception as error:  # probes race helper process writes
                value = None
                last = f"error:{type(error).__name__}:{error}"
            if value:
                return value
            if value is not None:
                last = value
            time.sleep(0.01)
        self.fail(f"timed out waiting for {what} (last={last!r})")

    def wait_ready(self, timeout: float = 5.0) -> dict:
        return self.wait_until("fake opencode ready", lambda: _read_json(self.ready_path), timeout)

    def oc_events(self, event: str | None = None) -> list[dict]:
        events = _read_json_lines(self.oc_log)
        return [entry for entry in events if event is None or entry.get("event") == event]

    def hc_events(self) -> list[dict]:
        return _read_json_lines(self.hc_log)

    def api_calls(self, session_id: str | None = None) -> list[dict]:
        calls = self.oc_events("api")
        if session_id is not None:
            calls = [call for call in calls if call.get("session_id") == session_id]
        return calls

    def api_results(self, session_id: str | None = None) -> list[dict]:
        results = self.oc_events("api_result")
        if session_id is not None:
            results = [item for item in results if item.get("session_id") == session_id]
        return results

    def wait_api_result(self, session_id: str, after: int = 0, timeout: float = 5.0) -> dict:
        return self.wait_until(
            f"API result for {session_id} after {after}",
            lambda: (self.api_results(session_id)[after:] or None),
            timeout,
        )[0]

    def hc_clear_argv(self) -> list[str]:
        return [
            "label",
            TERMINAL_ID,
            "herdr-resume.agent=",
            "herdr-resume.session=",
        ]

    def hc_set_argv(self, session_id: str, agent: str) -> list[str]:
        return [
            "label",
            TERMINAL_ID,
            f"herdr-resume.agent={agent}",
            f"herdr-resume.session={session_id}",
        ]

    def wait_hc(self, expected_argv: list[str], after: int = 0, timeout: float = 5.0) -> tuple[int, dict]:
        def probe():
            for index, event in enumerate(self.hc_events()):
                if index < after:
                    continue
                if event.get("argv") == expected_argv:
                    return index, event
            return None

        return self.wait_until(f"hc label event {expected_argv}", probe, timeout)

    def control(self, *commands, wait_ack: bool = True, timeout: float = 5.0) -> None:
        self.control_seq += 1
        seq = self.control_seq
        temporary = self.control_path.with_suffix(".tmp")
        temporary.write_text(
            json.dumps({"seq": seq, "commands": list(commands)}), encoding="utf-8"
        )
        os.replace(temporary, self.control_path)
        if wait_ack:
            self.wait_until(
                f"fake opencode ack {seq}",
                lambda: (
                    (lambda ack: ack if isinstance(ack, dict) and ack.get("seq") == seq else None)(
                        _read_json(self.ack_path)
                    )
                ),
                timeout,
            )

    def connect_child(self) -> None:
        self.control({"op": "connect"})

    def send_child_event(self, event: dict) -> None:
        self.control({"op": "send", "event": event})

    def frames(self, process: ManagedProcess, token: str = TOKEN) -> list[dict]:
        return parse_frames(self, process.stdout_bytes, token)

    def wait_frames(self, process: ManagedProcess, predicate, timeout: float = 5.0) -> list[dict]:
        def probe():
            frames = [frame for frame in self.frames(process) if predicate(frame)]
            return frames or None

        return self.wait_until("matching OSC 7577 frames", probe, timeout)

    def assert_no_token_leak(self, process: ManagedProcess, token: str = TOKEN) -> None:
        raw = process.stdout_bytes + process.stderr_bytes
        self.assertNotIn(token.encode("utf-8"), raw)
        for path in (self.oc_log, self.hc_log, self.ready_path):
            if path.exists():
                self.assertNotIn(token.encode("utf-8"), path.read_bytes())

    def assert_child_secret_not_leaked(self, process: ManagedProcess) -> None:
        self.assertNotIn(SECRET.encode("utf-8"), process.stdout_bytes + process.stderr_bytes)
        for path in (self.hc_log,):
            if path.exists():
                self.assertNotIn(SECRET.encode("utf-8"), path.read_bytes())
        ready = _read_json(self.ready_path) or {}
        self.assertNotIn(SECRET, json.dumps(ready))

    def exit_child(self, process: ManagedProcess, code: int = 0, timeout: float = 5.0) -> int:
        self.control({"op": "exit", "code": code}, wait_ack=False)
        return process.wait(timeout)

    def socket_path_gone(self, socket_path: str) -> None:
        path = Path(socket_path)
        self.assertFalse(path.exists(), f"socket path still exists: {path}")
        self.assertFalse(path.parent.exists(), f"socket directory still exists: {path.parent}")


class PureFunctionTests(unittest.TestCase):
    def test_parse_args_contract(self):
        self.assertIsNone(launcher.parse_args([]))
        for session_id in (
            SID_A,
            SID_B,
            "ses_x",
            "ses_" + "A" * 128,
            "ses_a-b_C9",
        ):
            self.assertEqual(launcher.parse_args(["--resume-session", session_id]), session_id)
        rejected = [
            ["--server"],
            ["--prompt", "hello"],
            ["--auto"],
            ["--help"],
            ["-h"],
            ["--resume-session"],
            ["--resume-session", ""],
            ["--resume-session", "not-a-session"],
            ["--resume-session", "ses_"],
            ["--resume-session", "ses_bad id"],
            ["--resume-session", "ses_bad\nid"],
            ["--resume-session", "ses_" + "x" * 129],
            ["--resume-session=" + SID_A],
            ["--resume-session", SID_A, "extra"],
            ["--resume-session", SID_A, "--server"],
            ["--session", SID_A],
            ["--", SID_A],
        ]
        for argv in rejected:
            with self.subTest(argv=argv):
                with self.assertRaises(launcher.UsageError):
                    launcher.parse_args(argv)

    def test_sanitize_environment_strips_token_and_socket_variants(self):
        raw = {
            "PATH": "/fake/bin",
            "OSC7577_TOKEN": "exact-token",
            "osc7577_token": "lower-token",
            "OSC7577_token": "mixed-token",
            "HERDR_OPENCODE_SOCKET": "/injected",
            "herdr_opencode_socket": "/injected-lower",
            "HC_TERMINAL_ID": "t7",
            "MARKER": "kept",
        }
        token, env = launcher.sanitize_environment(raw)
        self.assertEqual(token, "exact-token")
        self.assertEqual(env, {"PATH": "/fake/bin", "HC_TERMINAL_ID": "t7", "MARKER": "kept"})
        for key in env:
            self.assertNotIn(key.lower(), ("osc7577_token", "herdr_opencode_socket"))

        token, env = launcher.sanitize_environment({"osc7577_token": "lower", "HERDR_OPENCODE_SOCKET": "/x"})
        self.assertEqual(token, "lower")
        self.assertEqual(env, {})

        token, env = launcher.sanitize_environment(
            {"OSC7577_TOKEN": "", "osc7577_token": "fallback", "PATH": "/bin"}
        )
        self.assertEqual(token, "fallback")
        self.assertEqual(env, {"PATH": "/bin"})

        token, env = launcher.sanitize_environment({"PATH": "/bin", "OSC7577_TOKEN": ""})
        self.assertIsNone(token)
        self.assertEqual(env, {"PATH": "/bin"})

    def test_osc_frames_are_signed_and_encoded_safely(self):
        path = "/home/user/.local/share/herdr-opencode/bin/herdr-opencode"
        cwd = "/tmp/work dir/with spaces/and-ü"
        frame = launcher.osc_set_frame(TOKEN, path, cwd, SID_A, 74877, 1795543200)
        self.assertIsNotNone(frame)
        self.assertTrue(frame.startswith(b"\x1b]7577;"))
        self.assertTrue(frame.endswith(b"\x1b\\"))
        self.assertNotIn(TOKEN.encode(), frame)
        self.assertEqual(len(FRAME_RE.findall(frame)), 1)
        parsed = parse_frames(self, frame)[0]
        self.assertEqual(parsed["pid"], 74877)
        self.assertEqual(parsed["time"], 1795543200)
        self.assertEqual(parsed["action"], "set")
        self.assertEqual(parsed["argv"], [path, "--resume-session", SID_A])
        self.assertEqual(parsed["cwd"], cwd)

        clear = launcher.osc_clear_frame(TOKEN, 90412, 1795543200)
        body, mac = FRAME_RE.findall(clear)[0]
        self.assertEqual(body, b"pid=90412:time=1795543200:clear=1")
        self.assertEqual(
            mac,
            hashlib.sha256(
                b"pid=90412:time=1795543200:clear=1:" + TOKEN.encode("utf-8")
            ).hexdigest().encode("ascii"),
        )

        self.assertIsNone(launcher.osc_set_frame(TOKEN, path, cwd, "bad", 1, 2))
        self.assertIsNone(launcher.osc_set_frame(TOKEN, path, "relative", SID_A, 1, 2))
        self.assertIsNone(launcher.osc_set_frame(TOKEN, path, "/bad\ncwd", SID_A, 1, 2))
        self.assertIsNone(launcher.osc_set_frame(TOKEN, "/bad\x1bpath", cwd, SID_A, 1, 2))
        self.assertIsNone(launcher.osc_set_frame(TOKEN, "relative/launcher", cwd, SID_A, 1, 2))
        self.assertIsNone(launcher.osc_set_frame(TOKEN, "", cwd, SID_A, 1, 2))
        no_cwd = launcher.osc_set_frame(TOKEN, path, None, SID_A, 1, 2)
        self.assertNotIn(b":cwd=", no_cwd)
        self.assertEqual(parse_frames(self, no_cwd)[0]["argv"], [path, "--resume-session", SID_A])

    def test_event_parser_is_strict_and_bounded(self):
        self.assertEqual(
            launcher.parse_event_line(b'{"type":"session","id":"' + SID_A.encode() + b'"}'),
            ("session", SID_A),
        )
        self.assertEqual(launcher.parse_event_line(b'{"type":"home"}'), ("home", None))
        self.assertEqual(
            launcher.parse_event_line(b'  {"type" : "home"}\r'), ("home", None)
        )
        invalid = [
            b"",
            b" ",
            b"\n",
            b"not json",
            b"[]",
            b"null",
            b'"home"',
            b'{"type":"home","extra":1}',
            b'{"type":"home","type":"home"}',
            b'{"type":"session"}',
            b'{"type":"session","id":"bad"}',
            b'{"type":"session","id":"' + SID_A.encode() + b'","extra":1}',
            b'{"type":"session","id":1}',
            b'{"type":"session","id":null}',
            b'{"type":"session","id":"' + SID_A.encode() + b'","id":"' + SID_A.encode() + b'"}',
            b'{"type":"plugin","id":"' + SID_A.encode() + b'"}',
            b'{"type":"session","id":"' + b"x" * 700 + b'"}',
            b'{"type":"home"}\x00',
            b'{"type":"session","id":"ses_bad\\nid"}',
            b'{"type":"session","id":"' + b"ses_" + b"a" * 129 + b'"}',
            b"\xff{\"type\":\"home\"}",
        ]
        for line in invalid:
            with self.subTest(line=line[:80]):
                self.assertIsNone(launcher.parse_event_line(line))
        max_line = b'{"type":"session","id":"' + b"a" * 500 + b'"}'
        self.assertGreater(len(max_line), launcher.MAX_EVENT_LINE)
        self.assertIsNone(launcher.parse_event_line(max_line))

    def test_session_response_validation_and_agent_fallback(self):
        def response(payload):
            return json.dumps({"data": payload}).encode()

        self.assertEqual(
            launcher._parse_session_response(response({"id": SID_A, "agent": "fixture-alpha"}), SID_A),
            launcher.SessionInfo(SID_A, "fixture-alpha"),
        )
        for agent in (
            None,
            "",
            7,
            "bad\nagent",
            "bad\ud800agent",
            "x" * 129,
            {"id": "a"},
        ):
            with self.subTest(agent=agent):
                parsed = launcher._parse_session_response(response({"id": SID_A, "agent": agent}), SID_A)
                self.assertEqual(parsed, launcher.SessionInfo(SID_A, "opencode"))
        self.assertIsNone(launcher._parse_session_response(response({"id": SID_B, "agent": "x"}), SID_A))
        self.assertIsNone(launcher._parse_session_response(b"{}", SID_A))
        self.assertIsNone(launcher._parse_session_response(b"[]", SID_A))
        self.assertIsNone(launcher._parse_session_response(b"not json", SID_A))
        self.assertIsNone(launcher._parse_session_response(b'{"data":{"id":7}}', SID_A))
        self.assertIsNone(launcher._parse_session_response(b'{"data":{"id":null}}', SID_A))

    def test_label_store_builds_fixed_args_and_rejects_unsafe_terminal(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            fakebin = root / "bin"
            fakebin.mkdir()
            fakebin.joinpath("hc").write_text(FAKE_HC.replace("__PYTHON__", sys.executable, 1), encoding="utf-8")
            fakebin.joinpath("hc").chmod(0o755)
            log = root / "hc.jsonl"
            env = {"PATH": str(fakebin), "FAKE_HC_LOG": str(log)}
            store = launcher.LabelStore(env, "t7")
            store.set_session(SID_A, "fixture-alpha")
            store.set_session(SID_A, "bad\nagent")
            store.clear()
            store.set_session("not-a-session", "fixture-alpha")
            events = _read_json_lines(log)
            self.assertEqual(
                [event["argv"] for event in events],
                [
                    ["label", "t7", "herdr-resume.agent=fixture-alpha", f"herdr-resume.session={SID_A}"],
                    ["label", "t7", "herdr-resume.agent=opencode", f"herdr-resume.session={SID_A}"],
                    ["label", "t7", "herdr-resume.agent=", "herdr-resume.session="],
                ],
            )
            for event in events:
                self.assertFalse(event["token_present"])
                self.assertFalse(event["socket_present"])
            log.unlink()
            for terminal_id in (None, "", "-t7", "--help", "bad\nid", "t" * 257, "t\x7f"):
                with self.subTest(terminal_id=terminal_id):
                    launcher.LabelStore(env, terminal_id).set_session(SID_A, "fixture-alpha")
                    launcher.LabelStore(env, terminal_id).clear()
            self.assertFalse(log.exists() and log.read_text(encoding="utf-8").strip())

    def test_peer_credentials_and_foreground_authorization(self):
        if not hasattr(socket, "SO_PEERCRED"):
            self.skipTest("SO_PEERCRED unavailable")
        left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        self.addCleanup(left.close)
        self.addCleanup(right.close)
        dummy = launcher.Launcher(None, {}, None)
        self.addCleanup(dummy.selector.close)
        self.assertEqual(dummy._peer_credentials(left), (os.getpid(), os.geteuid()))

        class FakeChild:
            pid = 12345

            def __init__(self, code=None):
                self.code = code

            def poll(self):
                return self.code

        dummy.child = FakeChild()
        uid = os.geteuid()
        with mock.patch.object(launcher.os, "geteuid", return_value=uid), mock.patch.object(
            launcher.os, "getpgid", return_value=222
        ), mock.patch.object(launcher.os, "isatty", return_value=True), mock.patch.object(
            launcher.os, "tcgetpgrp", return_value=222
        ):
            self.assertTrue(dummy._peer_authorized(12345, uid))
            self.assertFalse(dummy._peer_authorized(999, uid))
            self.assertFalse(dummy._peer_authorized(12345, uid + 1))
            with mock.patch.object(launcher.os, "tcgetpgrp", return_value=333):
                self.assertFalse(dummy._peer_authorized(12345, uid))
            dummy.child = FakeChild(0)
            self.assertFalse(dummy._peer_authorized(12345, uid))
            dummy.child = FakeChild()
            with mock.patch.object(launcher.os, "isatty", return_value=False):
                self.assertTrue(dummy._peer_authorized(12345, uid))

    def test_create_private_socket_permissions_and_uniqueness(self):
        base = "/tmp/opencode" if os.path.isdir("/tmp/opencode") and os.access("/tmp/opencode", os.W_OK) else None
        with tempfile.TemporaryDirectory(dir=base) as directory:
            runtime = Path(directory) / "run"
            runtime.mkdir(mode=0o700)
            with mock.patch.dict(os.environ, {"XDG_RUNTIME_DIR": str(runtime)}, clear=False), mock.patch.object(
                launcher.tempfile, "tempdir", None
            ):
                first, first_path, first_dir = launcher.create_private_socket()
                second, second_path, second_dir = launcher.create_private_socket()
                try:
                    self.assertNotEqual(first_path, second_path)
                    for server, path, holder in (
                        (first, first_path, first_dir),
                        (second, second_path, second_dir),
                    ):
                        encoded = path.encode("utf-8")
                        self.assertTrue(os.path.isabs(path))
                        self.assertLessEqual(len(encoded), 107)
                        self.assertFalse(any(b < 0x20 or b == 0x7F for b in encoded))
                        self.assertTrue(path.startswith(str(runtime) + os.sep))
                        parent = Path(path).parent
                        self.assertEqual(parent, Path(holder))
                        self.assertEqual(stat.S_IMODE(parent.stat().st_mode), 0o700)
                        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
                        self.assertTrue(stat.S_ISSOCK(os.stat(path).st_mode))
                finally:
                    for server, path, holder in (
                        (first, first_path, first_dir),
                        (second, second_path, second_dir),
                    ):
                        server.close()
                        try:
                            os.unlink(path)
                        except FileNotFoundError:
                            pass
                        try:
                            os.rmdir(holder)
                        except FileNotFoundError:
                            pass


class LookupTests(LauncherTestCase):
    def lookup(self, session_id, **overrides):
        env = self.env(**overrides)
        return launcher.lookup_session(session_id, env, 2.0, lambda: False)

    def test_lookup_session_uses_bounded_api_and_exact_id(self):
        status, info = self.lookup(SID_A)
        self.assertEqual(status, "valid")
        self.assertEqual(info, launcher.SessionInfo(SID_A, "fixture-alpha"))
        calls = self.api_calls(SID_A)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["argv"], ["api", "session.get", "--param", f"sessionID={SID_A}"])
        self.assertFalse(calls[0]["token_present"])
        self.assertFalse(calls[0]["socket_present"])

        status, info = self.lookup(SID_MISSING)
        self.assertEqual((status, info), ("missing", None))
        self.assertEqual(len(self.api_calls(SID_MISSING)), 1)

        self.write_config(api_responses={SID_A: self.api_valid(SID_OTHER, "x")})
        self.clear_logs()
        self.assertEqual(self.lookup(SID_A), ("invalid", None))

        self.write_config(api_responses={SID_A: self.api_valid(SID_A, ...)})
        self.clear_logs()
        self.assertEqual(self.lookup(SID_A), ("valid", launcher.SessionInfo(SID_A, "opencode")))

        self.write_config(api_responses={SID_A: self.api_error(500)})
        self.clear_logs()
        self.assertEqual(self.lookup(SID_A), ("error", None))

        self.write_config(api_responses={SID_A: {"exit": 0, "stdout": "not json\n", "stderr": ""}})
        self.clear_logs()
        self.assertEqual(self.lookup(SID_A), ("invalid", None))

        self.write_config(api_responses={SID_A: {"exit": 0, "stdout": "x" * 70000, "stderr": ""}})
        self.clear_logs()
        self.assertEqual(self.lookup(SID_A), ("invalid", None))

    def test_lookup_session_is_bounded_on_timeout_and_abort(self):
        self.write_config(api_responses={SID_A: {"exit": 0, "delay": 5.0, "stdout": ""}})
        env = self.env()
        started = time.monotonic()
        status, info = launcher.lookup_session(SID_A, env, 0.2, lambda: False)
        elapsed = time.monotonic() - started
        self.assertEqual((status, info), ("error", None))
        self.assertLess(elapsed, 1.5)

        self.clear_logs()
        self.write_config(api_responses={SID_A: {"exit": 0, "delay": 5.0, "stdout": ""}})
        calls = []

        def abort():
            calls.append(time.monotonic())
            return len(calls) >= 3

        started = time.monotonic()
        status, info = launcher.lookup_session(SID_A, env, 5.0, abort)
        elapsed = time.monotonic() - started
        self.assertEqual((status, info), ("aborted", None))
        self.assertLess(elapsed, 1.5)
        self.assertGreaterEqual(len(calls), 3)

    def test_recovery_validation_retries_transient_errors_during_grace(self):
        self.write_config(
            api_sequence=[
                self.api_error(503),
                {"exit": 1, "stdout": "", "stderr": "HTTP 500 Internal Server Error\n"},
                self.api_valid(SID_A, "fixture-alpha"),
            ]
        )
        env = self.env()
        status, info = launcher.validate_recovery_session(
            SID_A,
            env,
            lambda: False,
            grace_seconds=2.0,
            attempt_timeout=0.5,
            retry_delay=0.02,
        )
        self.assertEqual((status, info), ("valid", launcher.SessionInfo(SID_A, "fixture-alpha")))
        self.assertEqual(len(self.api_calls(SID_A)), 3)

        self.clear_logs()
        self.write_config(api_sequence=[self.api_missing()])
        status, info = launcher.validate_recovery_session(
            SID_A,
            env,
            lambda: False,
            grace_seconds=1.0,
            attempt_timeout=0.5,
            retry_delay=0.02,
        )
        self.assertEqual((status, info), ("invalid", None))
        self.assertEqual(len(self.api_calls(SID_A)), 1)

        self.clear_logs()
        self.write_config(api_sequence=[self.api_error(503)])
        started = time.monotonic()
        status, info = launcher.validate_recovery_session(
            SID_A,
            env,
            lambda: False,
            grace_seconds=0.25,
            attempt_timeout=0.1,
            retry_delay=0.03,
        )
        elapsed = time.monotonic() - started
        self.assertEqual((status, info), ("invalid", None))
        self.assertLess(elapsed, 1.5)
        self.assertGreaterEqual(len(self.api_calls(SID_A)), 1)

        self.clear_logs()
        self.write_config(api_sequence=[self.api_error(503)])
        status, info = launcher.validate_recovery_session(
            SID_A,
            env,
            lambda: False,
            grace_seconds=0.0,
            attempt_timeout=0.3,
            retry_delay=0.02,
        )
        self.assertEqual((status, info), ("invalid", None))
        self.assertEqual(len(self.api_calls(SID_A)), 1)


class IntegrationTests(LauncherTestCase):
    def test_fresh_launch_clean_env_cwd_socket_and_clean_exit(self):
        env = self.env()
        env["osc7577_token"] = "LOWER_TOKEN_MUST_NOT_WIN_OR_LEAK"
        env["HERDR_OPENCODE_SOCKET"] = "/injected/upper"
        env["herdr_opencode_socket"] = "/injected/lower"
        process = self.start_launcher(env=env)
        ready = self.wait_ready()

        self.assertEqual(ready["ppid"], process.pid)
        self.assertEqual(os.getpgid(ready["pid"]), os.getpgid(process.pid))
        self.assertEqual(ready["args"], [])
        self.assertEqual(ready["cwd"], str(self.physical_work))
        self.assertFalse(ready["token_present"])
        self.assertTrue(ready["socket_present"])
        self.assertEqual(ready["marker"], "synthetic-marker")
        socket_path = ready["socket"]
        self.assertIsInstance(socket_path, str)
        self.assertNotEqual(socket_path, "/injected/upper")
        self.assertNotEqual(socket_path, "/injected/lower")
        self.assertTrue(os.path.isabs(socket_path))
        encoded = socket_path.encode("utf-8")
        self.assertLessEqual(len(encoded), 107)
        self.assertTrue(socket_path.startswith(str(self.runtime) + os.sep))
        self.assertEqual(stat.S_IMODE(os.stat(socket_path).st_mode), 0o600)
        self.assertTrue(stat.S_ISSOCK(os.stat(socket_path).st_mode))
        self.assertEqual(stat.S_IMODE(Path(socket_path).parent.stat().st_mode), 0o700)

        hc_index, hc_event = self.wait_hc(self.hc_clear_argv())
        self.assertFalse(hc_event["token_present"])
        self.assertFalse(hc_event["socket_present"])
        self.assertEqual(hc_event["cwd"], str(self.physical_work))
        self.assertEqual(hc_event["marker"], "synthetic-marker")

        clear_frames = self.wait_frames(process, lambda frame: frame["action"] == "clear")
        for frame in clear_frames:
            self.assertEqual(frame["pid"], process.pid)
            self.assertNotIn(SID_A.encode(), frame["raw"])
        self.assertEqual(self.api_calls(), [])

        self.assertEqual(self.exit_child(process, 0), 0)
        self.socket_path_gone(socket_path)
        frames = self.frames(process, TOKEN)
        self.assertTrue(frames)
        self.assertTrue(all(frame["action"] == "clear" for frame in frames))
        self.assertTrue(all(frame["pid"] == process.pid for frame in frames))
        self.assertEqual(
            [event["argv"] for event in self.hc_events()],
            [self.hc_clear_argv(), self.hc_clear_argv()],
        )
        self.assert_no_token_leak(process, TOKEN)
        self.assertNotIn("LOWER_TOKEN_MUST_NOT_WIN_OR_LEAK", process.stdout_bytes.decode(errors="replace"))
        self.assertEqual(process.stderr_bytes, b"")
        self.assertEqual(len(self.oc_events("start")), 1)

    def test_resume_valid_rearms_and_uses_api_agent(self):
        self.write_config(
            api_responses={SID_B: self.api_valid(SID_B, "fixture-bravo")}
        )
        process = self.start_launcher(["--resume-session", SID_B])
        ready = self.wait_ready()
        self.assertEqual(ready["args"], ["--session", SID_B])
        self.assertEqual(ready["cwd"], str(self.physical_work))
        self.assertFalse(ready["token_present"])
        socket_path = ready["socket"]

        api_call = self.wait_until("session.get call", lambda: (self.api_calls(SID_B) or None)[0])
        self.assertEqual(
            api_call["argv"], ["api", "session.get", "--param", f"sessionID={SID_B}"]
        )
        self.assertFalse(api_call["token_present"])
        self.assertFalse(api_call["socket_present"])
        self.assertEqual(api_call["cwd"], str(self.physical_work))

        hc_index, hc_event = self.wait_hc(self.hc_set_argv(SID_B, "fixture-bravo"))
        self.assertFalse(hc_event["token_present"])
        self.assertFalse(hc_event["socket_present"])
        self.assertEqual(hc_event["cwd"], str(self.physical_work))
        set_frames = self.wait_frames(process, lambda frame: frame["action"] == "set")
        frame = set_frames[0]
        self.assertEqual(frame["pid"], process.pid)
        self.assertEqual(
            frame["argv"],
            [os.path.realpath(str(LAUNCHER_PATH)), "--resume-session", SID_B],
        )
        self.assertEqual(frame["cwd"], str(self.physical_work))
        self.assertEqual(frame["time"] > 0, True)
        self.assertNotIn(b"clear=1", frame["raw"])
        self.assertNotIn(SECRET.encode(), frame["raw"])

        self.assertEqual(self.exit_child(process, 0), 0)
        self.socket_path_gone(socket_path)
        hc_events = self.hc_events()
        self.assertEqual(
            [event["argv"] for event in hc_events],
            [self.hc_set_argv(SID_B, "fixture-bravo"), self.hc_clear_argv()],
        )
        frames = self.frames(process)
        self.assertEqual([frame["action"] for frame in frames], ["set", "clear"])
        self.assert_no_token_leak(process)
        self.assert_child_secret_not_leaked(process)
        self.assertEqual(len(self.oc_events("start")), 1)

    def test_missing_resume_falls_back_home_without_creating_session(self):
        process = self.start_launcher(["--resume-session", SID_MISSING])
        ready = self.wait_ready()
        self.assertEqual(ready["args"], [])
        self.assertNotIn(SID_MISSING, json.dumps(ready))
        socket_path = ready["socket"]

        api_call = self.wait_until(
            "missing session.get call", lambda: (self.api_calls(SID_MISSING) or None)[0]
        )
        self.assertEqual(
            api_call["argv"], ["api", "session.get", "--param", f"sessionID={SID_MISSING}"]
        )
        self.assertFalse(api_call["token_present"])
        self.assertFalse(api_call["socket_present"])
        hc_index, hc_event = self.wait_hc(self.hc_clear_argv())
        self.assertFalse(hc_event["token_present"])
        self.assertFalse(hc_event["socket_present"])
        clear_frames = self.wait_frames(process, lambda frame: frame["action"] == "clear")
        self.assertTrue(all(frame["action"] == "clear" for frame in clear_frames))
        self.assertTrue(all(frame["pid"] == process.pid for frame in clear_frames))
        self.assertFalse(any(frame["action"] == "set" for frame in self.frames(process)))

        self.assertEqual(self.exit_child(process, 0), 0)
        self.socket_path_gone(socket_path)
        frames = self.frames(process)
        self.assertTrue(all(frame["action"] == "clear" for frame in frames))
        self.assertNotIn(SID_MISSING.encode(), process.stdout_bytes)
        for event in self.hc_events():
            self.assertNotIn(SID_MISSING, json.dumps(event["argv"]))
        api_args = [call["argv"] for call in self.api_calls()]
        self.assertTrue(all(call[:2] == ["api", "session.get"] for call in api_args))
        self.assert_no_token_leak(process)
        self.assert_child_secret_not_leaked(process)

    def test_recovery_id_mismatch_falls_back_and_absent_agent_label_fallback(self):
        self.write_config(
            api_responses={SID_A: self.api_valid(SID_OTHER, "wrong-agent")}
        )
        process = self.start_launcher(["--resume-session", SID_A])
        ready = self.wait_ready()
        self.assertEqual(ready["args"], [])
        self.wait_hc(self.hc_clear_argv())
        frames = self.wait_frames(process, lambda frame: True)
        self.assertTrue(all(frame["action"] == "clear" for frame in frames))
        self.assertEqual(self.exit_child(process, 0), 0)
        self.assert_no_token_leak(process)
        self.assert_child_secret_not_leaked(process)

        self.clear_logs()
        self.write_config(api_responses={SID_A: self.api_valid(SID_A, ...)})
        process = self.start_launcher(["--resume-session", SID_A])
        ready = self.wait_ready()
        self.assertEqual(ready["args"], ["--session", SID_A])
        self.wait_hc(self.hc_set_argv(SID_A, "opencode"))
        self.wait_frames(process, lambda frame: frame["action"] == "set")
        self.assertEqual(self.exit_child(process, 0), 0)
        self.assert_no_token_leak(process)

    def test_route_events_validate_switch_home_and_reject_external_peer(self):
        process = self.start_launcher()
        ready = self.wait_ready()
        socket_path = ready["socket"]
        initial_hc_index, _ = self.wait_hc(self.hc_clear_argv())
        self.wait_frames(process, lambda frame: frame["action"] == "clear")
        self.connect_child()

        self.send_child_event({"type": "session", "id": SID_MISSING})
        self.wait_api_result(SID_MISSING)
        time.sleep(0.15)
        self.assertEqual(len(self.hc_events()), initial_hc_index + 1)
        self.assertFalse(any(frame["action"] == "set" for frame in self.frames(process)))
        self.assertEqual(len(self.oc_events("start")), 1)
        self.assertIsNone(process.returncode)

        self.send_child_event({"type": "session", "id": SID_A})
        a_index, a_hc = self.wait_hc(self.hc_set_argv(SID_A, "fixture-alpha"), after=initial_hc_index + 1)
        self.assertFalse(a_hc["token_present"])
        self.assertFalse(a_hc["socket_present"])
        self.assertEqual(a_hc["cwd"], str(self.physical_work))
        a_frame = self.wait_frames(
            process,
            lambda frame: frame["action"] == "set"
            and frame["argv"][-1] == SID_A,
        )[0]
        self.assertEqual(a_frame["pid"], process.pid)
        self.assertEqual(
            a_frame["argv"],
            [os.path.realpath(str(LAUNCHER_PATH)), "--resume-session", SID_A],
        )
        self.assertEqual(a_frame["cwd"], str(self.physical_work))
        self.assertTrue(self.api_calls(SID_A))

        self.send_child_event({"type": "session", "id": SID_B})
        b_index, _ = self.wait_hc(self.hc_set_argv(SID_B, "fixture-bravo"), after=a_index + 1)
        b_frame = self.wait_frames(
            process,
            lambda frame: frame["action"] == "set"
            and frame["argv"][-1] == SID_B,
        )[0]
        self.assertEqual(b_frame["pid"], process.pid)
        self.assertGreater(b_frame["time"], 0)
        self.assertIsNone(process.returncode)
        self.assertEqual(len(self.oc_events("start")), 1)
        self.assertTrue(self.api_calls(SID_B))
        api_before = len(self.api_calls())
        frames_before_peer = self.frames(process)

        external = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        external.settimeout(2.0)
        try:
            external.connect(socket_path)
            external.sendall(
                (json.dumps({"type": "session", "id": SID_A}) + "\n").encode("utf-8")
            )
        finally:
            external.close()
        time.sleep(0.25)
        self.assertEqual(len(self.api_calls()), api_before)
        self.assertEqual(self.hc_events()[-1]["argv"], self.hc_set_argv(SID_B, "fixture-bravo"))
        self.assertEqual(len(self.hc_events()), b_index + 1)
        self.assertEqual(self.frames(process), frames_before_peer)
        self.assertIsNone(process.returncode)

        self.send_child_event({"type": "portable"})
        time.sleep(0.15)
        self.assertEqual(self.hc_events()[-1]["argv"], self.hc_set_argv(SID_B, "fixture-bravo"))
        self.connect_child()
        self.send_child_event({"type": "home"})
        home_index, home_hc = self.wait_hc(self.hc_clear_argv(), after=b_index + 1)
        self.assertFalse(home_hc["token_present"])
        self.assertFalse(home_hc["socket_present"])
        self.assertIsNone(process.returncode)
        home_frames = self.wait_frames(
            process,
            lambda frame: frame["action"] == "clear" and frame["pid"] == process.pid,
        )
        self.assertTrue(home_frames)
        home_frames = self.frames(process)
        set_positions = [
            index for index, frame in enumerate(home_frames) if frame["action"] == "set"
        ]
        clear_positions = [
            index for index, frame in enumerate(home_frames) if frame["action"] == "clear"
        ]
        self.assertGreater(max(set_positions), 1)
        self.assertGreater(max(clear_positions), max(set_positions))

        self.assertEqual(self.exit_child(process, 0), 0)
        self.socket_path_gone(socket_path)
        hc_args = [event["argv"] for event in self.hc_events()]
        self.assertEqual(
            hc_args,
            [
                self.hc_clear_argv(),
                self.hc_set_argv(SID_A, "fixture-alpha"),
                self.hc_clear_argv(),
                self.hc_set_argv(SID_B, "fixture-bravo"),
                self.hc_clear_argv(),
                self.hc_clear_argv(),
            ],
        )
        frames = self.frames(process)
        actions = [frame["action"] for frame in frames]
        self.assertEqual(actions[0], "clear")
        self.assertEqual(actions[-1], "clear")
        self.assertIn("set", actions)
        for frame in frames:
            self.assertEqual(frame["pid"], process.pid)
        self.assert_no_token_leak(process)
        self.assert_child_secret_not_leaked(process)
        self.assertEqual(len(self.oc_events("start")), 1)

    def test_route_reconnect_stale_malformed_and_oversized_input(self):
        process = self.start_launcher()
        ready = self.wait_ready()
        socket_path = ready["socket"]
        self.wait_hc(self.hc_clear_argv())
        self.wait_frames(process, lambda frame: frame["action"] == "clear")
        self.connect_child()
        self.send_child_event({"type": "session", "id": SID_A})
        a_index, _ = self.wait_hc(self.hc_set_argv(SID_A, "fixture-alpha"))
        a_calls = len(self.api_calls(SID_A))

        self.connect_child()
        self.send_child_event({"type": "session", "id": SID_B})
        b_index, _ = self.wait_hc(self.hc_set_argv(SID_B, "fixture-bravo"), after=a_index + 1)
        b_calls = len(self.api_calls(SID_B))
        self.wait_frames(process, lambda frame: frame["action"] == "set" and frame["argv"][-1] == SID_B)

        stale = (json.dumps({"type": "session", "id": SID_A}) + "\n").encode("utf-8")
        self.control({"op": "select", "index": 0})
        self.control({"op": "raw", "b64": base64.b64encode(stale).decode("ascii")})
        time.sleep(0.2)
        self.assertEqual(self.hc_events()[-1]["argv"], self.hc_set_argv(SID_B, "fixture-bravo"))
        self.assertEqual(len(self.api_calls(SID_A)), a_calls)

        malformed = b"not-json\n"
        self.control({"op": "select", "index": 1})
        self.control({"op": "raw", "b64": base64.b64encode(malformed).decode("ascii")})
        time.sleep(0.2)
        self.assertIsNone(process.returncode)
        self.assertEqual(self.hc_events()[-1]["argv"], self.hc_set_argv(SID_B, "fixture-bravo"))
        self.assertEqual(len(self.api_calls(SID_B)), b_calls)

        oversized = base64.b64encode(b"x" * 700).decode("ascii")
        self.connect_child()
        self.control({"op": "raw", "b64": oversized})
        time.sleep(0.2)
        self.assertIsNone(process.returncode)
        self.assertEqual(self.hc_events()[-1]["argv"], self.hc_set_argv(SID_B, "fixture-bravo"))
        self.assertEqual(len(self.api_calls(SID_B)), b_calls)

        self.connect_child()
        self.send_child_event({"type": "session", "id": SID_B})
        self.wait_until(
            "B revalidated after reconnect",
            lambda: len(self.api_calls(SID_B)) > b_calls or None,
        )
        self.wait_hc(self.hc_set_argv(SID_B, "fixture-bravo"), after=b_index + 1)
        self.wait_until(
            "second B OSC frame",
            lambda: [
                frame
                for frame in self.frames(process)
                if frame["action"] == "set" and frame["argv"][-1] == SID_B
            ][1:]
            or None,
        )
        self.assertEqual(len(self.oc_events("start")), 1)
        self.assertEqual(self.exit_child(process, 0), 0)
        self.socket_path_gone(socket_path)
        self.assert_no_token_leak(process)

    def test_host_signals_preserve_resume_state_and_die_by_signal(self):
        for signum in (signal.SIGTERM, signal.SIGHUP):
            with self.subTest(signal=signum):
                self.clear_logs()
                process = self.start_launcher()
                ready = self.wait_ready()
                socket_path = ready["socket"]
                self.wait_hc(self.hc_clear_argv())
                self.connect_child()
                self.send_child_event({"type": "session", "id": SID_A})
                set_index, _ = self.wait_hc(self.hc_set_argv(SID_A, "fixture-alpha"))
                self.wait_frames(
                    process,
                    lambda frame: frame["action"] == "set" and frame["argv"][-1] == SID_A,
                )
                os.kill(process.pid, signum)
                code = process.wait(3.0)
                self.assertEqual(code, -signum)
                self.wait_until(
                    "child observed host signal",
                    lambda: [
                        event for event in self.oc_events("signal") if event.get("signal") == signum
                    ]
                    or None,
                )
                frames = self.frames(process)
                self.assertEqual(frames[-1]["action"], "set")
                self.assertEqual(frames[-1]["argv"][-1], SID_A)
                hc_events = self.hc_events()
                self.assertEqual(hc_events[-1]["argv"], self.hc_set_argv(SID_A, "fixture-alpha"))
                self.assertGreaterEqual(len(self.hc_events()), set_index + 1)
                self.assertEqual(
                    sum(1 for event in hc_events if event["argv"] == self.hc_clear_argv()), 1
                )
                self.socket_path_gone(socket_path)
                self.assert_no_token_leak(process)

    def test_route_optimistic_missing_retried_and_clears_previous_route(self):
        self.write_config(
            api_sequence=[
                self.api_valid(SID_A, "fixture-alpha"),
                self.api_missing(),
                self.api_missing(),
                self.api_valid(SID_B, "fixture-bravo"),
            ]
        )
        process = self.start_launcher()
        ready = self.wait_ready()
        initial_hc, _ = self.wait_hc(self.hc_clear_argv())
        self.wait_frames(process, lambda frame: frame["action"] == "clear")
        self.connect_child()

        self.send_child_event({"type": "session", "id": SID_A})
        a_hc, _ = self.wait_hc(
            self.hc_set_argv(SID_A, "fixture-alpha"), after=initial_hc + 1
        )
        self.wait_frames(
            process,
            lambda frame: frame["action"] == "set" and frame["argv"][-1] == SID_A,
        )

        self.send_child_event({"type": "session", "id": SID_B})
        clear_hc, _ = self.wait_hc(self.hc_clear_argv(), after=a_hc + 1)
        self.assertEqual(clear_hc, a_hc + 1)
        b_hc, _ = self.wait_hc(
            self.hc_set_argv(SID_B, "fixture-bravo"), after=clear_hc + 1
        )
        self.wait_frames(
            process,
            lambda frame: frame["action"] == "set" and frame["argv"][-1] == SID_B,
        )

        frames = self.frames(process)
        set_a = next(
            index
            for index, frame in enumerate(frames)
            if frame["action"] == "set" and frame["argv"][-1] == SID_A
        )
        clear_between = next(
            index
            for index, frame in enumerate(frames)
            if index > set_a and frame["action"] == "clear"
        )
        set_b = next(
            index
            for index, frame in enumerate(frames)
            if frame["action"] == "set" and frame["argv"][-1] == SID_B
        )
        self.assertLess(set_a, clear_between)
        self.assertLess(clear_between, set_b)
        self.assertEqual(len(self.api_calls(SID_B)), 3)
        self.assertEqual(self.hc_events()[-1]["argv"], self.hc_set_argv(SID_B, "fixture-bravo"))
        self.assertEqual(len(self.oc_events("start")), 1)
        self.assertIsNone(process.returncode)

        self.assertEqual(self.exit_child(process, 0), 0)
        self.socket_path_gone(ready["socket"])
        self.assertEqual(
            [event["argv"] for event in self.hc_events()],
            [
                self.hc_clear_argv(),
                self.hc_set_argv(SID_A, "fixture-alpha"),
                self.hc_clear_argv(),
                self.hc_set_argv(SID_B, "fixture-bravo"),
                self.hc_clear_argv(),
            ],
        )
        self.assertEqual(self.frames(process)[-1]["action"], "clear")
        self.assert_no_token_leak(process)
        self.assert_child_secret_not_leaked(process)
        self.assertLess(b_hc, len(self.hc_events()))

    def test_route_missing_stays_cleared_while_retrying(self):
        self.write_config(
            api_sequence=[self.api_valid(SID_A, "fixture-alpha"), self.api_missing()]
        )
        process = self.start_launcher()
        ready = self.wait_ready()
        self.wait_hc(self.hc_clear_argv())
        self.connect_child()
        self.send_child_event({"type": "session", "id": SID_A})
        a_hc, _ = self.wait_hc(self.hc_set_argv(SID_A, "fixture-alpha"))
        self.wait_frames(
            process,
            lambda frame: frame["action"] == "set" and frame["argv"][-1] == SID_A,
        )

        self.send_child_event({"type": "session", "id": SID_B})
        clear_hc, _ = self.wait_hc(self.hc_clear_argv(), after=a_hc + 1)
        self.wait_until(
            "missing route retried",
            lambda: len(self.api_calls(SID_B)) >= 2 or None,
        )
        time.sleep(0.1)
        self.assertEqual(self.hc_events()[-1]["argv"], self.hc_clear_argv())
        self.assertEqual(len(self.hc_events()), clear_hc + 1)
        self.assertFalse(
            any(
                event["argv"][:2] == ["label", TERMINAL_ID]
                and event["argv"][2] == f"herdr-resume.session={SID_B}"
                for event in self.hc_events()
            )
        )
        self.assertFalse(
            any(
                frame["action"] == "set" and frame["argv"][-1] == SID_B
                for frame in self.frames(process)
            )
        )
        self.assertEqual(len(self.oc_events("start")), 1)
        self.assertIsNone(process.returncode)

        self.assertEqual(self.exit_child(process, 0), 0)
        self.socket_path_gone(ready["socket"])
        self.assert_no_token_leak(process)

    def test_route_pending_validation_cancelled_by_new_route_and_home(self):
        sid_c = "ses_e1f2a3b4c5d6sessioncharl01"
        missing = self.api_missing()
        slow_missing = {
            "exit": 1,
            "delay": 5.0,
            "stdout": missing["stdout"],
            "stderr": missing["stderr"],
        }
        self.write_config(
            api_sequence=[
                self.api_valid(SID_A, "fixture-alpha"),
                slow_missing,
                self.api_valid(sid_c, "fixture-charlie"),
            ]
        )
        process = self.start_launcher()
        ready = self.wait_ready()
        self.wait_hc(self.hc_clear_argv())
        self.connect_child()
        self.send_child_event({"type": "session", "id": SID_A})
        a_hc, _ = self.wait_hc(self.hc_set_argv(SID_A, "fixture-alpha"))
        self.wait_frames(
            process,
            lambda frame: frame["action"] == "set" and frame["argv"][-1] == SID_A,
        )

        self.send_child_event({"type": "session", "id": SID_B})
        b_call = self.wait_until(
            "B route validation started", lambda: self.api_calls(SID_B) or None
        )[0]
        clear_hc, _ = self.wait_hc(self.hc_clear_argv(), after=a_hc + 1)
        self.send_child_event({"type": "session", "id": sid_c})
        c_hc, _ = self.wait_hc(
            self.hc_set_argv(sid_c, "fixture-charlie"), after=clear_hc + 1
        )
        self.wait_frames(
            process,
            lambda frame: frame["action"] == "set" and frame["argv"][-1] == sid_c,
        )
        self.wait_until(
            "cancelled B helper gone",
            lambda: not Path(f"/proc/{b_call['pid']}").exists() or None,
            timeout=2.0,
        )
        self.assertEqual(len(self.api_calls(SID_B)), 1)
        self.assertEqual(self.api_calls(sid_c)[0]["argv"][-1], f"sessionID={sid_c}")
        self.assertFalse(
            any(
                event["argv"][:2] == ["label", TERMINAL_ID]
                and event["argv"][2] == f"herdr-resume.session={SID_B}"
                for event in self.hc_events()
            )
        )
        self.assertFalse(
            any(
                frame["action"] == "set" and frame["argv"][-1] == SID_B
                for frame in self.frames(process)
            )
        )
        self.assertEqual(self.hc_events()[-1]["argv"], self.hc_set_argv(sid_c, "fixture-charlie"))
        self.assertEqual(len(self.oc_events("start")), 1)
        self.assertIsNone(process.returncode)
        self.assertLess(c_hc, len(self.hc_events()))
        self.assertEqual(self.exit_child(process, 0), 0)
        self.socket_path_gone(ready["socket"])
        self.assert_no_token_leak(process)

        self.clear_logs()
        self.write_config(
            api_sequence=[self.api_valid(SID_A, "fixture-alpha"), slow_missing]
        )
        process = self.start_launcher()
        ready = self.wait_ready()
        self.wait_hc(self.hc_clear_argv())
        self.connect_child()
        self.send_child_event({"type": "session", "id": SID_A})
        a_hc, _ = self.wait_hc(self.hc_set_argv(SID_A, "fixture-alpha"))
        self.wait_frames(
            process,
            lambda frame: frame["action"] == "set" and frame["argv"][-1] == SID_A,
        )
        self.send_child_event({"type": "session", "id": SID_B})
        b_call = self.wait_until(
            "B route validation started again", lambda: self.api_calls(SID_B) or None
        )[0]
        clear_hc, _ = self.wait_hc(self.hc_clear_argv(), after=a_hc + 1)
        self.send_child_event({"type": "home"})
        home_hc, _ = self.wait_hc(self.hc_clear_argv(), after=clear_hc + 1)
        self.wait_until(
            "home-cancelled B helper gone",
            lambda: not Path(f"/proc/{b_call['pid']}").exists() or None,
            timeout=2.0,
        )
        time.sleep(0.3)
        self.assertEqual(len(self.api_calls(SID_B)), 1)
        self.assertEqual(self.hc_events()[-1]["argv"], self.hc_clear_argv())
        self.assertEqual(len(self.hc_events()), home_hc + 1)
        self.assertFalse(
            any(
                frame["action"] == "set" and frame["argv"][-1] == SID_B
                for frame in self.frames(process)
            )
        )
        self.assertIsNone(process.returncode)
        self.assertEqual(self.exit_child(process, 0), 0)
        self.socket_path_gone(ready["socket"])
        self.assert_no_token_leak(process)

    def test_stale_queued_route_events_do_not_arm_during_validation(self):
        slow_a = {
            "exit": 0,
            "delay": 5.0,
            "stdout": self.api_valid(SID_A, "fixture-alpha")["stdout"],
            "stderr": "",
        }
        self.write_config(
            api_responses={
                SID_A: slow_a,
                SID_B: self.api_valid(SID_B, "fixture-bravo"),
                SID_OTHER: self.api_valid(SID_OTHER, "fixture-other"),
            }
        )
        process = self.start_launcher()
        ready = self.wait_ready()
        self.wait_hc(self.hc_clear_argv())
        self.wait_frames(process, lambda frame: frame["action"] == "clear")
        self.connect_child()

        self.send_child_event({"type": "session", "id": SID_A})
        a_call = self.wait_until(
            "slow A validation started", lambda: self.api_calls(SID_A) or None
        )[0]
        self.send_child_event({"type": "session", "id": SID_B})
        b_index, _ = self.wait_hc(self.hc_set_argv(SID_B, "fixture-bravo"))
        self.wait_frames(
            process,
            lambda frame: frame["action"] == "set" and frame["argv"][-1] == SID_B,
        )
        self.wait_until(
            "cancelled A helper gone",
            lambda: not Path(f"/proc/{a_call['pid']}").exists() or None,
            timeout=2.0,
        )
        time.sleep(0.25)
        self.assertFalse(
            any(
                frame["action"] == "set" and frame["argv"][-1] == SID_A
                for frame in self.frames(process)
            )
        )
        self.assertFalse(
            any(
                event["argv"][:2] == ["label", TERMINAL_ID]
                and event["argv"][2] == f"herdr-resume.session={SID_A}"
                for event in self.hc_events()
            )
        )
        self.assertIsNone(process.returncode)

        combined = (
            json.dumps({"type": "session", "id": SID_A})
            + "\n"
            + json.dumps({"type": "session", "id": SID_OTHER})
            + "\n"
        ).encode("utf-8")
        self.control({"op": "raw", "b64": base64.b64encode(combined).decode("ascii")})
        other_index, _ = self.wait_hc(
            self.hc_set_argv(SID_OTHER, "fixture-other"), after=b_index + 1
        )
        self.wait_frames(
            process,
            lambda frame: frame["action"] == "set" and frame["argv"][-1] == SID_OTHER,
        )
        time.sleep(0.3)
        self.assertEqual(
            self.hc_events()[-1]["argv"], self.hc_set_argv(SID_OTHER, "fixture-other")
        )
        self.assertEqual(
            self.hc_events()[b_index]["argv"], self.hc_set_argv(SID_B, "fixture-bravo")
        )
        self.assertEqual(self.hc_events()[other_index]["argv"], self.hc_set_argv(SID_OTHER, "fixture-other"))
        self.assertFalse(
            any(
                frame["action"] == "set" and frame["argv"][-1] == SID_A
                for frame in self.frames(process)
            )
        )
        self.assertEqual(len(self.api_calls(SID_B)), 1)
        self.assertEqual(self.api_calls(SID_OTHER)[0]["argv"][-1], f"sessionID={SID_OTHER}")
        a_pids = [call["pid"] for call in self.api_calls(SID_A)]
        self.wait_until(
            "all cancelled A helpers gone",
            lambda: all(not Path(f"/proc/{pid}").exists() for pid in a_pids) or None,
            timeout=2.0,
        )
        self.assertEqual(len(self.oc_events("start")), 1)
        self.assertIsNone(process.returncode)

        self.assertEqual(self.exit_child(process, 0), 0)
        self.socket_path_gone(ready["socket"])
        self.assertEqual(self.hc_events()[-1]["argv"], self.hc_clear_argv())
        self.assert_no_token_leak(process)
        self.assert_child_secret_not_leaked(process)

    def test_child_signal_preserves_state_and_launcher_dies_same_signal(self):
        for signum in (signal.SIGHUP, signal.SIGTERM):
            with self.subTest(signal=signum):
                self.clear_logs()
                process = self.start_launcher()
                ready = self.wait_ready()
                socket_path = ready["socket"]
                self.wait_hc(self.hc_clear_argv())
                self.connect_child()
                self.send_child_event({"type": "session", "id": SID_A})
                self.wait_hc(self.hc_set_argv(SID_A, "fixture-alpha"))
                self.wait_frames(
                    process,
                    lambda frame: frame["action"] == "set" and frame["argv"][-1] == SID_A,
                )
                self.control(
                    {"op": "signal_default", "signal": int(signum)}, wait_ack=False
                )
                self.assertEqual(process.wait(3.0), -int(signum))
                frames = self.frames(process)
                self.assertEqual(frames[-1]["action"], "set")
                self.assertEqual(frames[-1]["argv"][-1], SID_A)
                self.assertEqual(
                    self.hc_events()[-1]["argv"], self.hc_set_argv(SID_A, "fixture-alpha")
                )
                self.assertEqual(
                    sum(1 for event in self.hc_events() if event["argv"] == self.hc_clear_argv()),
                    1,
                )
                self.socket_path_gone(socket_path)
                self.assert_no_token_leak(process)

    def test_child_nonrecoverable_signal_clears_state_and_mirrors_signal(self):
        for signum in (signal.SIGINT, signal.SIGKILL):
            with self.subTest(signal=signum):
                self.clear_logs()
                process = self.start_launcher()
                ready = self.wait_ready()
                socket_path = ready["socket"]
                self.wait_hc(self.hc_clear_argv())
                self.connect_child()
                self.send_child_event({"type": "session", "id": SID_A})
                a_index, _ = self.wait_hc(self.hc_set_argv(SID_A, "fixture-alpha"))
                self.wait_frames(
                    process,
                    lambda frame: frame["action"] == "set" and frame["argv"][-1] == SID_A,
                )
                self.control(
                    {"op": "signal_default", "signal": int(signum)}, wait_ack=False
                )
                code = process.wait(3.0)
                self.assertEqual(
                    code,
                    -int(signum),
                    process.stderr_bytes.decode("utf-8", "replace"),
                )
                self.socket_path_gone(socket_path)
                clear_index, _ = self.wait_hc(self.hc_clear_argv(), after=a_index + 1)
                self.assertEqual(clear_index, len(self.hc_events()) - 1)
                frames = self.frames(process)
                self.assertEqual(frames[-1]["action"], "clear")
                set_positions = [
                    index
                    for index, frame in enumerate(frames)
                    if frame["action"] == "set" and frame["argv"][-1] == SID_A
                ]
                clear_positions = [
                    index
                    for index, frame in enumerate(frames)
                    if frame["action"] == "clear"
                ]
                self.assertTrue(set_positions)
                self.assertGreater(max(clear_positions), max(set_positions))
                for frame in frames:
                    self.assertEqual(frame["pid"], process.pid)
                self.assert_no_token_leak(process)
                self.assert_child_secret_not_leaked(process)

    def test_sigint_to_launcher_is_ignored_then_nonzero_exit_clears(self):
        process = self.start_launcher()
        ready = self.wait_ready()
        socket_path = ready["socket"]
        self.wait_hc(self.hc_clear_argv())
        self.connect_child()
        self.send_child_event({"type": "session", "id": SID_A})
        a_index, _ = self.wait_hc(self.hc_set_argv(SID_A, "fixture-alpha"))
        self.wait_frames(
            process,
            lambda frame: frame["action"] == "set" and frame["argv"][-1] == SID_A,
        )
        os.kill(process.pid, signal.SIGINT)
        time.sleep(0.25)
        self.assertIsNone(process.returncode)
        self.assertEqual(self.hc_events()[-1]["argv"], self.hc_set_argv(SID_A, "fixture-alpha"))
        self.assertEqual(self.frames(process)[-1]["action"], "set")

        self.assertEqual(self.exit_child(process, 7), 7)
        self.socket_path_gone(socket_path)
        clear_index, _ = self.wait_hc(self.hc_clear_argv(), after=a_index + 1)
        self.assertEqual(clear_index, len(self.hc_events()) - 1)
        self.assertEqual(self.frames(process)[-1]["action"], "clear")
        self.assert_no_token_leak(process)

    def test_host_signal_during_validation_aborts_without_touching_state(self):
        self.write_config(
            api_responses={
                SID_A: {"exit": 0, "delay": 5.0, "stdout": self.api_valid(SID_A, "fixture-alpha")["stdout"]}
            }
        )
        process = self.start_launcher(["--resume-session", SID_A])
        api_call = self.wait_until(
            "slow validation start", lambda: (self.api_calls(SID_A) or None)[0]
        )
        os.kill(process.pid, signal.SIGHUP)
        self.assertEqual(process.wait(3.0), -signal.SIGHUP)
        self.assertFalse(any(event.get("event") == "start" for event in self.oc_events()))
        self.assertEqual(self.hc_events(), [])
        self.assertEqual(process.stdout_bytes, b"")
        self.assertEqual(list(self.runtime.iterdir()), [])
        helper_pid = api_call["pid"]
        self.wait_until(
            "validation helper gone",
            lambda: not Path(f"/proc/{helper_pid}").exists() or None,
            timeout=2.0,
        )

    def test_route_validation_retries_missing_and_is_bounded_cancellable(self):
        env = self.env()
        self.write_config(
            api_sequence=[
                self.api_missing(),
                self.api_error(503),
                self.api_valid(SID_A, "fixture-alpha"),
            ]
        )
        status, info = launcher.validate_route_session(
            SID_A,
            env,
            lambda: False,
            grace_seconds=2.0,
            attempt_timeout=0.5,
            retry_delay=0.02,
        )
        self.assertEqual((status, info), ("valid", launcher.SessionInfo(SID_A, "fixture-alpha")))
        self.assertEqual(len(self.api_calls(SID_A)), 3)

        self.clear_logs()
        self.write_config(
            api_responses={SID_A: self.api_valid(SID_OTHER, "fixture-other")}
        )
        status, info = launcher.validate_route_session(
            SID_A,
            env,
            lambda: False,
            grace_seconds=1.0,
            attempt_timeout=0.3,
            retry_delay=0.02,
        )
        self.assertEqual((status, info), ("invalid", None))
        self.assertEqual(len(self.api_calls(SID_A)), 1)

        self.clear_logs()
        self.write_config(api_sequence=[self.api_missing()])
        started = time.monotonic()
        status, info = launcher.validate_route_session(
            SID_A,
            env,
            lambda: False,
            grace_seconds=0.25,
            attempt_timeout=0.1,
            retry_delay=0.03,
        )
        elapsed = time.monotonic() - started
        self.assertEqual((status, info), ("invalid", None))
        self.assertLess(elapsed, 1.5)
        self.assertGreaterEqual(len(self.api_calls(SID_A)), 1)

        self.clear_logs()
        self.write_config(
            api_sequence=[
                {
                    "exit": 1,
                    "delay": 5.0,
                    "stdout": self.api_missing()["stdout"],
                    "stderr": self.api_missing()["stderr"],
                }
            ]
        )
        started = time.monotonic()

        def abort():
            return time.monotonic() - started >= 0.2

        status, info = launcher.validate_route_session(
            SID_A,
            env,
            abort,
            grace_seconds=5.0,
            attempt_timeout=5.0,
            retry_delay=0.05,
        )
        elapsed = time.monotonic() - started
        self.assertEqual((status, info), ("aborted", None))
        self.assertLess(elapsed, 1.5)
        helper_pid = self.wait_until(
            "route validation helper logged",
            lambda: (self.api_calls(SID_A) or None),
        )[0]["pid"]
        self.wait_until(
            "cancelled route helper gone",
            lambda: not Path(f"/proc/{helper_pid}").exists() or None,
            timeout=2.0,
        )

    def test_start_failure_clears_state_and_reports_error(self):
        env = self.env(PATH=str(self.empty_bin))
        process = self.start_launcher(env=env)
        code = process.wait(3.0)
        self.assertEqual(code, 127)
        self.assertIn(b"herdr-opencode: cannot start opencode", process.stderr_bytes)
        frames = self.frames(process)
        self.assertEqual([frame["action"] for frame in frames], ["clear"])
        self.assertEqual(frames[0]["pid"], process.pid)
        self.assertEqual(list(self.runtime.iterdir()), [])
        self.assertEqual(self.hc_events(), [])
        self.assert_no_token_leak(process)

    def test_invalid_cli_arguments_are_rejected_without_spawning(self):
        for argv in (
            ["--server"],
            ["--prompt", "hello"],
            ["--auto"],
            ["--help"],
            ["--resume-session"],
            ["--resume-session", "not-a-session"],
            ["--resume-session", SID_A, "extra"],
            ["--resume-session=" + SID_A],
            ["--", SID_A],
        ):
            with self.subTest(argv=argv):
                result = subprocess.run(
                    [sys.executable, str(LAUNCHER_PATH), *argv],
                    cwd=str(self.work),
                    env=self.base_env,
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    timeout=5,
                )
                self.assertEqual(result.returncode, 2)
                self.assertEqual(result.stdout, b"")
                self.assertEqual(result.stderr, b"herdr-opencode: invalid arguments\n")
                self.assertFalse(self.oc_log.exists())
                self.assertFalse(self.hc_log.exists())
                self.assertEqual(list(self.runtime.iterdir()), [])

    def test_persistent_stream_keeps_route_and_child_restart_unchanged(self):
        process = self.start_launcher()
        ready = self.wait_ready()
        socket_path = ready["socket"]
        self.wait_hc(self.hc_clear_argv())
        self.connect_child()
        self.send_child_event({"type": "session", "id": SID_A})
        self.wait_hc(self.hc_set_argv(SID_A, "fixture-alpha"))
        self.send_child_event({"type": "session", "id": SID_B})
        self.wait_hc(self.hc_set_argv(SID_B, "fixture-bravo"))
        self.send_child_event({"type": "session", "id": SID_B})
        self.wait_until(
            "duplicate B frame re-emitted",
            lambda: [
                frame
                for frame in self.frames(process)
                if frame["action"] == "set" and frame["argv"][-1] == SID_B
            ][1:]
            or None,
        )
        self.assertEqual(len(self.oc_events("start")), 1)
        self.assertEqual(self.exit_child(process, 0), 0)
        self.socket_path_gone(socket_path)
        self.assert_no_token_leak(process)


if __name__ == "__main__":
    unittest.main()
