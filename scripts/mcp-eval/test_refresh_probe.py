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

    def test_second_request_loses_only_the_buyer(self):
        names = ["transparenta_read_fixture"]
        batch = probe.call_for("batch", 0, names)
        args = json.loads(batch["tool_calls"][0]["function"]["arguments"])
        self.assertIn("batch", probe.FILTERS)
        self.assertIn("batch-valid", probe.FILTERS)
        self.assertIn("batch-wide", probe.FILTERS)
        first, second = args["requests"]
        self.assertEqual((first["id"], second["id"]), ("a", "b"))
        self.assertEqual(first["filters"], {"buyerCode": "860101", "supplierCode": "870202"})
        self.assertEqual(second["filters"], {"buyerCui": "860102", "supplierCode": "870202"})
        self.assertEqual(probe.compare_input("batch", args), "preserved")
        del second["filters"]["buyerCui"]
        self.assertEqual(probe.compare_input("batch", args), "stripped")
        self.assertEqual(probe.compare_input("batch-valid", args), "changed")
        second["filters"]["buyerCode"] = "860102"
        self.assertEqual(probe.compare_input("batch", args), "changed")
        self.assertEqual(probe.compare_input("batch-valid", args), "preserved")
        args["requests"].reverse()
        self.assertEqual(probe.compare_input("batch-valid", args), "changed")

    def test_compare_input_by_json_shape(self):
        names = ["transparenta_read_fixture"]
        for mode in probe.FILTERS:
            call = probe.call_for(mode, 0, names)
            args = json.loads(call["tool_calls"][0]["function"]["arguments"])
            self.assertEqual(probe.compare_input(mode, args), "preserved")
            self.assertIsNone(probe.call_for(mode, 1, names))
            self.assertIsNone(probe.call_for(mode, 0, []))
            self.assertEqual(probe.compare_input(mode, None), "changed")
            # False, 0 and omitted have different meanings.
            self.assertEqual(probe.compare_input(mode, dict(args, includeText=0)), "changed")
            self.assertEqual(probe.compare_input(mode, dict(args, includeText=True)), "changed")
            self.assertEqual(probe.compare_input(mode, dict(args, scope={"year": 2023})), "changed")
        clean = probe.filter_args("valid")
        self.assertEqual(probe.compare_input("top", clean), "stripped")
        self.assertEqual(probe.compare_input("nested", clean), "stripped")
        del clean["fiscalYear"]
        self.assertEqual(probe.compare_input("nested", clean), "changed")
        self.assertEqual(probe.delivery([]), "unobserved")
        self.assertEqual(probe.delivery(["input:preserved", "input:stripped"]), "multiple")

    @unittest.skipIf(sys.platform == "win32", "POSIX pipe test")
    def test_filter_probe_separates_rejection_from_stripping(self):
        for mode, args, expected, failed in [
            ("valid", probe.filter_args("valid"), "preserved", False),
            ("batch-valid", probe.filter_args("batch-valid"), "preserved", False),
            ("batch-wide", probe.filter_args("batch-wide"), "preserved", False),
            ("batch", probe.filter_args("batch"), "preserved", True),
            ("batch", probe.filter_args("batch-wide"), "stripped", False),
            ("batch", probe.filter_args("valid"), "changed", True),
            ("nested", probe.filter_args("nested"), "preserved", True),
            ("top", probe.filter_args("top"), "preserved", True),
            ("top", probe.filter_args("valid"), "stripped", False),
            ("top", {"scope": {"other": 123}}, "changed", True),
        ]:
            with self.server(mode) as (send, read, timeline):
                send({"id": 1, "method": "tools/list"})
                schema = read()["result"]["tools"][0]["inputSchema"]
                self.assertFalse(schema["additionalProperties"])
                self.assertFalse(schema["properties"]["scope"]["additionalProperties"])
                if mode.startswith("batch"):
                    self.assertFalse(schema["properties"]["requests"]["items"]["additionalProperties"])
                    filters = schema["properties"]["requests"]["items"]["properties"]["filters"]
                    self.assertFalse(filters["additionalProperties"])
                    self.assertIn("buyerCode", filters["properties"])
                    self.assertNotIn("buyerCui", filters["properties"])
                send({"id": 2, "method": "tools/call",
                      "params": {"name": probe.READ, "arguments": args}})
                reply = read()["result"]
                self.assertEqual(reply["isError"], failed)
                self.assertEqual(reply["content"][0]["text"], expected)
                events = timeline.read_text().splitlines()
                self.assertEqual(events, ["new-list", "input:" + expected])
                self.assertEqual(probe.delivery(events), expected)


    @contextmanager
    def server(self, mode="list-first"):
        with tempfile.TemporaryDirectory() as work:
            args = [sys.executable, "-I", "-B", str(Path(probe.__file__).resolve()), mode, "--warm"]
            with subprocess.Popen(args, cwd=work, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  bufsize=0) as proc:
                def read():
                    self.assertTrue(select.select([proc.stdout], [], [], 4)[0])
                    return json.loads(proc.stdout.readline())

                def send(*msgs):
                    proc.stdin.write(b"".join(json.dumps(m).encode() + b"\n" for m in msgs))

                try:
                    yield send, read, Path(work) / "timeline"
                finally:
                    proc.kill()
                    proc.wait(timeout=5)

    @unittest.skipIf(sys.platform == "win32", "POSIX pipe test")
    def test_new_list_precedes_expansion_reply(self):
        with self.server() as (send, read, _):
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
        with self.server() as (send, read, _):
            send({"id": 1, "method": "tools/list"},
                 {"id": 2, "method": "tools/call", "params": {"name": "expand_tools"}})
            self.assertEqual(read()["id"], 1)
            self.assertEqual(read()["method"], "notifications/tools/list_changed")
            self.assertTrue(read()["result"]["isError"])
