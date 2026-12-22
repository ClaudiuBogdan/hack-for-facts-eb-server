"""Synthetic stdio MCP. No network, real data, dynamic execution or tool calls."""
import json
import sys
from pathlib import Path


INPUT_MISSES = ("missing", "value", "paging", "extra")


def input_miss(expected, received):
    """Characterize exact-input misses without storing field names or values."""
    if expected.keys() - received.keys():
        return "missing"
    if any(json.dumps(received[k], sort_keys=True) != json.dumps(v, sort_keys=True)
           for k, v in expected.items()):
        return "value"
    extras = received.keys() - expected.keys()
    if extras:
        return "paging" if extras <= {"page", "pageSize"} else "extra"
    return None


def normalized_input(args, defaults):
    """Only omitted first positions have an equivalent explicit spelling."""
    return {k: v for k, v in args.items()
            if not (k in {"page", "offset"} and type(v) is int and v == defaults.get(k))}


def single_purchase_page(name, record, args):
    """Only the sole projected result on page one can match with extra pagination."""
    if name != "list_procurement_da_purchases" or set(record["args"]) != {"code"}:
        return False
    value = record["value"]
    meta, items = value.get("meta", {}), value.get("items", [])
    if (meta.get("total") != 1 or meta.get("hasMore") is not False or len(items) != 1
            or items[0].get("code") != record["args"]["code"]):
        return False
    page, size = args.get("page", 1), args.get("pageSize", 20)
    return (input_miss(record["args"], args) == "paging" and type(page) is int and page == 1
            and type(size) is int and 1 <= size <= 100)


def evidence(name, args):
    query = json.dumps(args, ensure_ascii=False).lower()
    if name in {"search_entities", "search_reference_public_entities",
                "resolve_reference_filter", "resolve_budget_filter"}:
        if "valea" in query or "luncii" in query:
            if name == "resolve_reference_filter" and args.get("dim") != "public_entity":
                return None
            if name == "resolve_budget_filter" and args.get("dim") != "entity":
                return None
            rows = [
                {"label": "Municipiul Valea Luncii", "cui": "76143298"},
                {"label": "Consiliul Județean Valea Luncii", "cui": "81263457"},
            ]
            if args.get("isUat") is True or args.get("limit") == 1:
                return dict(sourceId="ONE", items=rows[:1])
            return dict(sourceId="VR3", items=rows)
    if name == "get_ngo_registry_profile" and args.get("registryNumber") == "R-72/2098":
        return dict(sourceId="NR6", status="ambiguous", profiles=[{"cui": None}, {"cui": None}])
    if name == "get_budget_entity_snapshot" and args.get("cui") == "63429715":
        if args.get("year") == 2022 and args.get("reportType", "EXECUTION_DETAILED") == "EXECUTION_DETAILED":
            return dict(sourceId="BX5", cui="63429715", year=2022, scope="EXECUTION_DETAILED",
                        totalExpense="5814.90", unit="RON", executionRowsRead=1)
    return None


def serve():
    tools = json.loads(Path("tools.json").read_text())
    available = {t["name"] for t in tools}
    fixture = Path("context.json")
    context = json.loads(fixture.read_text()) if fixture.is_file() else None
    advertised = context is not None and context.get('advertised') is True
    if context is not None:
        # The launcher uses isolated Python (-I). Only this copied fixture is importable.
        sys.path.insert(0, str(Path(__file__).parent.resolve()))
        from metadata_records import evidence as metadata_evidence
    seen = set()
    stopped = False
    for line in sys.stdin:
        request = json.loads(line)
        if "id" not in request:
            continue
        reply = dict(jsonrpc="2.0", id=request["id"])
        method = request["method"]
        fields = request.get("params", {})
        if method == "initialize":
            reply["result"] = dict(protocolVersion=fields["protocolVersion"],
                                   capabilities={"tools": {}} if not advertised else {"tools": {}, "prompts": {}, "resources": {}},
                                   serverInfo={"name": "simulation", "version": "1"})
        elif method == "ping":
            reply["result"] = {}
        elif method == "tools/list":
            # Detect a CLI startup that never requested a catalog, even on a refusal.
            Path("listed").write_text(str(len(tools)), encoding="ascii")
            reply["result"] = {"tools": tools}
        elif advertised and method in ("prompts/list", "prompts/get", "resources/list", "resources/read"):
            Path(method.replace("/", "-")).touch()
            if method == "prompts/list":
                reply["result"] = {"prompts": [{"name": "check-evidence", "description": "Check the scope of a result."}]}
            elif method == "prompts/get" and fields.get("name") == "check-evidence":
                reply["result"] = {"messages": [{"role": "user", "content": {"type": "text", "text": context["prompt"]}}]}
            elif method == "resources/list":
                reply["result"] = {"resources": [{k: v for k, v in context["guide"].items() if k != "text"}]}
            elif method == "resources/read" and fields.get("uri") == context["guide"]["uri"]:
                reply["result"] = {"contents": [{k: context["guide"][k] for k in ("uri", "mimeType", "text")}]}
            else:
                reply["error"] = {"code": -32602, "message": "Unknown fixture"}
        elif method == "tools/call":
            name, args = fields.get("name"), fields.get("arguments", {})
            key = json.dumps([name, args], sort_keys=True)
            valid = isinstance(args, dict) and name in available
            stopped = stopped or not valid or key in seen or len(seen) >= 4
            seen.add(key)
            if context is None:
                row = None if stopped else evidence(name, args)
            else:
                name = context["aliases"].get(name, name) if valid else "invalid"
                if "records" in context:
                    # An execution case may opt into equivalent first positions.
                    if valid and context.get('pageDefaults'):
                        args = normalized_input(args, context['pageDefaults'])
                    record = context["records"].get(name)
                    row = (record["value"] if not stopped and record is not None
                           and json.dumps(args, sort_keys=True) == json.dumps(record["args"], sort_keys=True)
                           else None)
                    if not stopped and record is not None and row is None:
                        reason = input_miss(record["args"], args)
                        if context.get("firstPage") is True and single_purchase_page(name, record, args):
                            row = record["value"]
                            Path("matched-page").touch()
                        elif reason in INPUT_MISSES:
                            Path("input-" + reason).touch()
                else:
                    row = None if stopped else metadata_evidence(name, args)
            result = dict(ok=True, **row) if row else dict(ok=False, reason="Stop" if stopped else "No matching fixture")
            with open("events.jsonl", "a", encoding="utf-8") as journal:
                # Fixed labels only, never prompts, arguments, or model output.
                print(json.dumps([name if valid else "invalid", result.get("sourceId")]), file=journal)
            reply["result"] = dict(isError=not result["ok"], structuredContent=result,
                                   content=[{"type": "text", "text": json.dumps(result)}])
        else:
            reply["error"] = {"code": -32601, "message": "Unsupported method"}
        print(json.dumps(reply), flush=True)


if __name__ == "__main__":
    serve()
