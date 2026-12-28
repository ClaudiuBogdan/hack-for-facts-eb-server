"""Offline protocol controls. No model or OpenCode installation required."""
from contextlib import contextmanager
import json
from pathlib import Path
import select
import subprocess
import sys
import tempfile
import unittest

import refresh_probe as probe


class RefreshTests(unittest.TestCase):
    def test_list_alone_does_not_prove_delivery(self):
        old, new = ["transparenta_expand_tools"], ["transparenta_read_fixture"]
        steps = ["notify", "new-list", "reply", "request-2", "read"]
        self.assertTrue(probe.observed("initial", [new], ["read"]))
        self.assertTrue(probe.observed("list-first", [old, new], steps))
        self.assertFalse(probe.observed("list-first", [old, old, new], steps))
        self.assertFalse(probe.observed("list-first", [old, new], steps[:-1]))
        self.assertFalse(probe.observed("list-first", [old, new], steps + ["timeout"]))
        self.assertFalse(probe.observed("list-first", [old, new], ["new-list", "notify"] + steps[2:]))
        self.assertIsNone(probe.call_for("list-first", 1, old))
        self.assertIsNotNone(probe.call_for("list-first", 1, new))

    @contextmanager
    def server(self):
        with tempfile.TemporaryDirectory() as work:
            args = [sys.executable, "-I", "-B", str(Path(probe.__file__).resolve()), "list-first", "--warm"]
            with subprocess.Popen(args, cwd=work, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  bufsize=0) as proc:
                def read():
                    self.assertTrue(select.select([proc.stdout], [], [], 4)[0])
                    return json.loads(proc.stdout.readline())

                def send(*msgs):
                    proc.stdin.write(b"".join(json.dumps(m).encode() + b"\n" for m in msgs))

                try:
                    yield send, read
                finally:
                    proc.kill()
                    proc.wait(timeout=5)

    @unittest.skipIf(sys.platform == "win32", "POSIX pipe test")
    def test_new_list_precedes_expansion_reply(self):
        with self.server() as (send, read):
            send({"id": 1, "method": "tools/list"})
            self.assertEqual(read()["result"]["tools"][0]["name"], "expand_tools")
            send({"id": 2, "method": "tools/call", "params": {"name": "expand_tools"}})
            self.assertEqual(read()["method"], "notifications/tools/list_changed")
            send({"id": 3, "method": "tools/list"})
            self.assertEqual(read()["result"]["tools"][0]["name"], "read_fixture")
            reply = read()
            self.assertEqual(reply["id"], 2)
            self.assertFalse(reply["result"]["isError"])

    @unittest.skipIf(sys.platform == "win32", "POSIX pipe test")
    def test_missing_refresh_times_out_even_with_an_earlier_list(self):
        with self.server() as (send, read):
            send({"id": 1, "method": "tools/list"},
                 {"id": 2, "method": "tools/call", "params": {"name": "expand_tools"}})
            self.assertEqual(read()["id"], 1)
            self.assertEqual(read()["method"], "notifications/tools/list_changed")
            self.assertTrue(read()["result"]["isError"])
