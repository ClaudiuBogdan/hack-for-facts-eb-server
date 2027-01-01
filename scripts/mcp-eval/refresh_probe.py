"""Two synthetic operations for the optional, loopback-only OpenCode check."""
import json
import os
from pathlib import Path
import select
import sys
import time

EXPAND = "expand_tools"
READ = "read_fixture"
MODES = ("initial", "reply-first", "list-first")
# Known invalid probe -> legitimate broader input after losing one key.
STRIPPED = {"top": "valid", "nested": "valid", "batch": "batch-wide"}
FILTERS = ("valid", "top", "nested", "batch-valid", "batch-wide", "batch")
FILTER_SCHEMA = {
    "type": "object", "additionalProperties": False,
    "properties": {
        "scope": {"type": "object", "additionalProperties": False,
                  "properties": {"year": {"type": "integer"}}, "required": ["year"]},
        "includeText": {"type": "boolean"},
        "fiscalYear": {"anyOf": [{"type": "integer"}, {"type": "null"}]},
        "requests": {
            "type": "array", "items": {
                "type": "object", "additionalProperties": False, "required": ["id", "filters"],
                "properties": {"id": {"type": "string"}, "filters": {
                    "type": "object", "additionalProperties": False,
                    "properties": {"buyerCode": {"type": "string"}, "supplierCode": {"type": "string"}},
                    "required": ["supplierCode"],
                }},
            },
        },
    },
    "required": ["scope"],
}


def filter_args(mode):
    args = {"scope": {"year": 2024}, "includeText": False, "fiscalYear": None}
    if mode == "top":
        args["excludeTransfers"] = True
    elif mode == "nested":
        args["scope"]["buyerCui"] = "860101"
    elif mode in ("batch-valid", "batch-wide", "batch"):
        second = {"supplierCode": "870202"}
        if mode != "batch-wide":
            second["buyerCui" if mode == "batch" else "buyerCode"] = "860102"
        args["requests"] = [
            {"id": "a", "filters": {"buyerCode": "860101", "supplierCode": "870202"}},
            {"id": "b", "filters": second},
        ]
    return args


def compare_input(mode, args):
    # JSON separates booleans from integers even when Python equality does not.
    value = json.dumps(args, sort_keys=True)
    if value == json.dumps(filter_args(mode), sort_keys=True):
        return "preserved"
    if mode in STRIPPED and value == json.dumps(filter_args(STRIPPED[mode]), sort_keys=True):
        return "stripped"
    return "changed"


def delivery(events):
    results = [s.partition(":")[2] for s in events if s.startswith("input:")]
    if len(results) != 1:
        return "multiple" if results else "unobserved"
    return results[0]


def log(root, event):
    with (root / "timeline").open("a") as stream:
        stream.write(event + "\n")


def call_for(mode, step, names):
    expand = mode in ("list-first", "reply-first")
    op = EXPAND if expand and step == 0 else READ
    args = filter_args(mode) if mode in FILTERS else {}
    if step > int(expand) or "transparenta_" + op not in names:
        return None
    return {"role": "assistant", "tool_calls": [
        {"index": 0, "id": f"probe{step}", "type": "function",
         "function": {"name": "transparenta_" + op, "arguments": json.dumps(args)}}]}


def observed(mode, requests, events):
    """The refreshed list must reach the next completion, then the read must run."""
    index = int(mode != "initial")
    if len(requests) <= index or requests[index] != ["transparenta_" + READ]:
        return False
    if "read" not in events or "timeout" in events:
        return False
    if mode == "initial":
        return True
    if not requests or requests[0] != ["transparenta_" + EXPAND]:
        return False
    if mode == "list-first":
        stream = iter(events)
        return all(key in stream for key in ["notify", "new-list", "reply", "request-2", "read"])
    return "new-list" in events


def serve(mode, timeout=1.5):
    """Single switch. Wait only for a list received after the notification."""
    root = Path.cwd()
    active = READ if mode == "initial" or mode in FILTERS else EXPAND
    schema = FILTER_SCHEMA if mode in FILTERS else {"type": "object", "properties": {}}
    pending = None
    buffer = b""

    def send(**fields):
        print(json.dumps({"jsonrpc": "2.0", **fields}), flush=True)

    def reply(i, text, failed=False):
        send(id=i, result={"isError": failed, "content": [{"type": "text", "text": text}]})

    (root / "ready").touch()
    while True:
        wait = None if pending is None else pending[1] - time.monotonic()
        if wait is not None and wait <= 0:
            log(root, "timeout")
            reply(pending[0], "Refresh unconfirmed", True)
            pending = None
            continue
        if not select.select([sys.stdin], [], [], wait)[0]:
            continue
        data = os.read(0, 65536)
        if not data:
            return
        lines = (buffer + data).split(b"\n")
        buffer = lines.pop()
        # A list already in this batch was sent before our notification.
        eligible = pending is not None
        for line in lines:
            msg = json.loads(line)
            if "id" not in msg:
                continue
            i = msg["id"]
            method = msg["method"]
            args = msg.get("params", {})
            if method == "initialize":
                send(id=i, result={"protocolVersion": args["protocolVersion"],
                                   "capabilities": {"tools": {"listChanged": True}},
                                   "serverInfo": {"name": "synthetic", "version": "1"}})
            elif method == "tools/list":
                (root / "listed").touch()
                marker = "new-list" if active == READ else "old-list"
                log(root, "queued-list" if pending is not None and not eligible else marker)
                send(id=i, result={"tools": [{"name": active, "description": "Synthetic probe",
                                              "inputSchema": schema}]})
                if eligible and pending is not None:
                    log(root, "reply")
                    reply(pending[0], "Ready")
                    pending = None
            elif method == "tools/call" and args.get("name") == active and pending is None:
                if mode in FILTERS:
                    state = compare_input(mode, args.get("arguments"))
                    log(root, "input:" + state)
                    # An unknown key may vanish before dispatch. The resulting
                    # request then matches its corresponding valid control.
                    reply(i, state, failed=state == "changed" or (mode in STRIPPED and state == "preserved"))
                    continue
                if active == READ:
                    log(root, "read")
                    reply(i, "OK")
                    continue
                active = READ
                if mode == "reply-first":
                    log(root, "reply")
                    reply(i, "Ready")
                else:
                    pending = (i, time.monotonic() + timeout)
                log(root, "notify")
                send(method="notifications/tools/list_changed")
            else:
                send(id=i, error={"code": -32601, "message": "Unavailable"})


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] not in MODES + FILTERS or sys.argv[2] != "--warm":
        sys.exit("Run the startup probe with --refresh or --arguments")
    serve(sys.argv[1])
