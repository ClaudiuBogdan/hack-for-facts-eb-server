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
import threading
import time

from law_links import local_jail, prestarted
from members import command


class Stub(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["content-length"])))
        names = [t.get("function", {}).get("name", "") for t in data.get("tools", [])]
        self.server.requests.append([n for n in names if n.startswith("transparenta_")])
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for delta, reason in [({"role": "assistant", "content": "OK"}, None), ({}, "stop")]:
            event = dict(id="test", model="probe", object="chat.completion.chunk", created=1,
                         choices=[dict(index=0, delta=delta, finish_reason=reason)])
            self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")


def probe(mode, delay):
    cli = Path.home() / ".opencode/bin/opencode"
    with tempfile.TemporaryDirectory(prefix="mcp-probe-") as work, ThreadingHTTPServer(("127.0.0.1", 0), Stub) as stub:
        root = Path(work).resolve()
        stub.requests = []
        threading.Thread(target=stub.serve_forever, daemon=True).start()
        server = command(root, "law-links")
        src = root / "members.mjs"
        src.write_text(f"await new Promise(r=>setTimeout(r,{int(delay)}));\n" + src.read_text())
        env = dict(PATH="/opt/homebrew/bin:/usr/bin:/bin", HOME=work, TMPDIR=work, LOCAL_TEST_STUB="dummy",
                   OPENCODE_DISABLE_AUTOUPDATE="1", OPENCODE_DISABLE_EXTERNAL_SKILLS="1",
                   OPENCODE_DISABLE_CLAUDE_CODE="1", NO_COLOR="1")
        for key in ["CONFIG", "DATA", "CACHE", "STATE"]:
            env[f"XDG_{key}_HOME"] = str(root/key.lower())
        argv = local_jail(root, cli) + [str(cli), "run", "--standalone",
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
        return dict(mode=mode, delayMs=delay, exit=code, listed=(root/"listed").exists(),
                    first=stub.requests[0] if stub.requests else None)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--delay", type=int, nargs="+", required=True)
    parser.add_argument("--modes", nargs="+", choices=("auto", "legacy", "warm"), default=["auto","legacy","warm"])
    args = parser.parse_args()
    for delay in args.delay:
        for mode in args.modes:
            print(json.dumps(probe(mode, delay)), flush=True)
