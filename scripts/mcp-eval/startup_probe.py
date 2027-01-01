"""Opt-in local macOS diagnostic. No provider, stored login or saved messages."""
import argparse
from contextlib import nullcontext
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import sys
import threading

import refresh_probe as refresh
from law_links import local_jail, prestarted
from members import command


class Stub(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["content-length"])))
        names = [t.get("function", {}).get("name", "") for t in data.get("tools", [])]
        offered = [n for n in names if n.startswith("transparenta_")]
        step = len(self.server.requests)
        self.server.requests.append(offered)
        call = None
        if self.server.refresh is not None:
            refresh.log(self.server.root, f"request-{step+1}")
            call = refresh.call_for(self.server.refresh, step, offered)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        first = call or {"role": "assistant", "content": "OK"}
        for delta, reason in [(first, None), ({}, "tool_calls" if call else "stop")]:
            event = dict(id="test", model="probe", object="chat.completion.chunk", created=1,
                         choices=[dict(index=0, delta=delta, finish_reason=reason)])
            self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")


def probe(mode, delay, order=None):
    cli = Path.home() / ".opencode/bin/opencode"
    with tempfile.TemporaryDirectory(prefix="mcp-probe-") as work, ThreadingHTTPServer(("127.0.0.1", 0), Stub) as stub:
        root = Path(work).resolve()
        stub.requests = []
        stub.refresh = order
        stub.root = root
        threading.Thread(target=stub.serve_forever, daemon=True).start()
        if order is None:
            server = command(root, "law-links")
            src = root / "members.mjs"
            src.write_text(f"await new Promise(r=>setTimeout(r,{int(delay)}));\n" + src.read_text())
        else:
            src = root / "refresh_probe.py"
            src.write_bytes(Path(refresh.__file__).read_bytes())
            server = [sys.executable, "-I", "-B", str(src), order]
        env = dict(PATH="/opt/homebrew/bin:/usr/bin:/bin", HOME=work, TMPDIR=work, LOCAL_TEST_STUB="dummy",
                   OPENCODE_DISABLE_AUTOUPDATE="1", OPENCODE_DISABLE_EXTERNAL_SKILLS="1",
                   OPENCODE_DISABLE_CLAUDE_CODE="1", NO_COLOR="1")
        for key in ["CONFIG", "DATA", "CACHE", "STATE"]:
            env[f"XDG_{key}_HOME"] = str(root/key.lower())
        jailed = local_jail(root, cli) + [str(cli)]
        if order is not None:
            version = subprocess.check_output(jailed + ["--version"], cwd=root, env=env,
                                              stderr=subprocess.DEVNULL, timeout=15, text=True).strip()
        argv = jailed + ["run", "--standalone",
                "--format", "json", "--archived", "--title", "Local probe", "-m", "localtest/probe", "Reply OK."]
        provider = dict(env=["LOCAL_TEST_STUB"], package="@opencode/ai/providers/openai-compatible",
                        settings=dict(baseURL=f"http://127.0.0.1:{stub.server_port}/v1"),
                        models=dict(probe=dict(modelID="probe")))
        with prestarted(root, server, probe_cli=cli) if mode == "warm" else nullcontext(server) as mcp:
            local = dict(type="local", codemode=False, command=mcp)
            if mode != "auto":
                local["protocol"] = "legacy"
            permissions = [dict(action="*", effect="deny", resource="*"),
                           dict(action="transparenta_*", effect="allow", resource="*")]
            config = dict(permissions=permissions, mcp=dict(servers=dict(transparenta=local)),
                          providers=dict(localtest=provider))
            (root/"opencode.json").write_text(json.dumps(config))
            proc = subprocess.Popen(argv, cwd=root, env=env, stdin=subprocess.DEVNULL,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            try:
                code = proc.wait(timeout=60)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                code = proc.wait()
            finally:
                stub.shutdown()
        if order is not None:
            path = root / "timeline"
            events = path.read_text().splitlines() if path.exists() else []
            if order in refresh.FILTERS:
                return dict(version=version, mode=order, exit=code, offered=stub.requests,
                            events=events, delivery=refresh.delivery(events))
            return dict(version=version, mode=order, exit=code, events=events,
                        offered=stub.requests, observed=refresh.observed(order, stub.requests, events))
        return dict(mode=mode, delayMs=delay, exit=code, listed=(root/"listed").exists(),
                    first=stub.requests[0] if stub.requests else None)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--delay", type=int, nargs="+")
    action.add_argument("--refresh", action="store_true", help="Inspect visibility after a list change")
    action.add_argument("--arguments", action="store_true", help="Compare emitted and delivered filters")
    parser.add_argument("--modes", nargs="+", choices=("auto", "legacy", "warm"))
    args = parser.parse_args()
    if args.arguments:
        if args.modes:
            parser.error("--arguments uses only the warm local fixture")
        intact = True
        for mode in refresh.FILTERS:
            result = probe("warm", 0, mode)
            print(json.dumps(result), flush=True)
            intact &= result["exit"] == 0 and result["delivery"] == "preserved"
        sys.exit(0 if intact else 1)
    if args.refresh:
        if args.modes:
            parser.error("--refresh uses only the warm local fixture")
        passed = True
        for order in refresh.MODES:
            result = probe("warm", 0, order)
            print(json.dumps(result), flush=True)
            # A stale second request in the reply-first control is diagnostic.
            stale = (order == "reply-first" and "notify" in result["events"]
                     and result["offered"] == [["transparenta_expand_tools"]] * 2)
            passed &= result["exit"] == 0 and (result["observed"] or stale)
        sys.exit(0 if passed else 1)
    for delay in args.delay:
        for mode in args.modes or ["auto", "legacy", "warm"]:
            print(json.dumps(probe(mode, delay)), flush=True)
