"""Synthetic stdio MCP. No network, real data, dynamic execution or tool calls."""
import json
import sys
from pathlib import Path


INPUT_MISSES = ("missing", "value", "paging", "extra")
LEGAL_MISSES = INPUT_MISSES + ("noClauses", "emptyClause", "fewerFields", "moreFields", "otherFields", "period",
                               "filterShape", "filterField", "filterOperator", "groupValue",
                               "unmodeled", "issueScope", "identifier", "grouping", "issuer",
                               "actType", "filter", "query", "ballots", "voteRoles")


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


def effective_args(name, args):
    """Expand only documented defaults. Preserve unknown fields and explicit scope."""
    result = dict(args)
    if name == "get_budget_timeseries":
        result.setdefault("metric", "EXPENSE")
        result.setdefault("frequency", "YEAR")
        result.setdefault("reportType", "EXECUTION_DETAILED")
        result.setdefault("normalization", "TOTAL")
    elif name == "get_budget_approved_totals" and isinstance(args.get("input"), dict):
        inner = dict(args["input"])
        for field in ("totals", "creditTypes", "editionIds", "funds", "measureYears",
                      "measures", "authorityCodes"):
            if field != "totals" and inner.get(field) is None:
                inner.pop(field, None)
            elif field in inner and not isinstance(inner[field], list):
                inner[field] = [inner[field]]
        if inner.get("unit") is None:
            inner["unit"] = "THOUSAND_LEI"
        result["input"] = inner
    elif name == "get_ins_series":
        if isinstance(args.get("datasetCode"), str):
            result["datasetCode"] = args["datasetCode"].strip()
        result.setdefault("limit", 200)
        result.setdefault("offset", 0)
        if "sourcePins" not in args:
            result.setdefault("classificationValueCodes", ["TOTAL"])
    elif name == "list_procurement_contract_awards":
        result.setdefault("page", 1)
        result.setdefault("pageSize", 20)
        result.setdefault("sort", "awardDayDesc")
    elif name == "resolve_primarii_filters":
        result.setdefault("limit", 10)
    elif name == "resolve_judicial_decision_filters" and args.get("limit") is None:
        result["limit"] = 10
    if name == "resolve_primarii_filters" and args.get("dim") == "status" and isinstance(args.get("q"), str):
        result["q"] = args["q"].strip().lower()
    if name == "resolve_judicial_decision_filters" and args.get("dim") in (
            "subjectKind", "validationStatus") and isinstance(args.get("q"), str):
        result["q"] = args["q"].strip().lower()
    return result


def equivalent(name, expected, received, complete=False):
    left, right = effective_args(name, expected), effective_args(name, received)
    # Only for a complete, unpaged synthetic result with no requested size.
    if complete:
        bounds = {"get_ins_series": ("limit", 1000),
                        "list_procurement_contract_awards": ("pageSize", 50),
                        "resolve_primarii_filters": ("limit", 50),
                        "resolve_judicial_decision_filters": ("limit", 50)}.get(name)
        if bounds is None:
            return False
        key, maximum = bounds
        size = right.get(key)
        if key not in expected and type(size) is int and complete <= size <= maximum:
            right[key] = left[key]
    return input_miss(left, right) is None


def recovery_hint(schema, args):
    """Use public schema only. A fixture miss does not establish an invalid query."""
    fields = schema.get("properties", {})
    missing = [k for k in schema.get("required", []) if k not in args]
    if missing:
        return "Missing required fields: " + ", ".join(missing)
    if args.keys() - fields.keys():
        return "Available fields: " + ", ".join(fields)
    for key, prop in fields.items():
        if key in args and "enum" in prop and args[key] not in prop["enum"]:
            return key + " accepts " + ", ".join(map(str, prop["enum"]))
    return "No matching fixture. Check scope, filters and omitted defaults."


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


def workflow_miss(name, record, args):
    """Match only the scope of a complete synthetic result. Never ignore unknown filters."""
    query = effective_args(name, args)
    if name == "rank_budget_entities":
        for key, default in dict(metric="EXPENSE", normalization="TOTAL", reportType="EXECUTION_DETAILED",
                                 frequency="YEAR", ascending=False).items():
            query.setdefault(key, default)
    if name == "get_budget_entity_snapshot":
        query.setdefault("reportType", "EXECUTION_DETAILED")
    if name == "search_entities":
        query.setdefault("offset", 0)
    if name == "list_procurement_contract_awards":
        size = query.get("pageSize")
        if type(size) is int and len(record["value"]["items"]) <= size <= 50:
            query["pageSize"] = 20
    if name == "search_reference_public_entities" and query.get("sort") == "name":
        del query["sort"]
    limits = {"search_entities": 50, "resolve_budget_filter": 25,
              "rank_budget_entities": 100, "search_reference_public_entities": 100}
    if name in limits and "limit" in query:
        size = query["limit"]
        if type(size) is int and len(record["value"]["items"]) <= size <= limits[name]:
            del query["limit"]
    return input_miss(record["args"], query)


def serve():
    tools = json.loads(Path("tools.json").read_text())
    available = {t["name"] for t in tools}
    fixture = Path("context.json")
    context = json.loads(fixture.read_text()) if fixture.is_file() else None
    advertised = context is not None and context.get('advertised') is True
    response = context is not None and "response" in context
    if context is not None:
        # The launcher uses isolated Python (-I). Load only the copied fixture.
        sys.path.insert(0, str(Path(__file__).parent.resolve()))
        if "legislation" in context:
            from legislation_records import count_route, legal_result, miss_kind
        elif response:
            from response_records import replay
        else:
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
            legal_label = None
            if context is None:
                row = None if stopped else evidence(name, args)
            else:
                name = context["aliases"].get(name, name) if valid else "invalid"
                if "legislation" in context:
                    if valid and not stopped and name == "count_legal_acts" and not Path("first-count").exists():
                        Path("first-count").write_text(count_route(args), encoding="ascii")
                    legal_label, row = (None, None) if stopped else legal_result(context["legislation"], name, args)
                    if valid and not stopped and row is None:
                        schema = next(t["inputSchema"] for t in tools if t["name"] == fields["name"])
                        reason = miss_kind(context["legislation"], name, args, schema)
                        if reason in LEGAL_MISSES:
                            Path("input-" + reason).touch()
                elif response:
                    row = None if stopped else replay(context["response"], name, effective_args(name, args),
                                                      context.get("explain", False))
                elif "records" in context:
                    original = args
                    # An execution case may opt into equivalent first positions.
                    if valid and context.get('pageDefaults'):
                        args = normalized_input(args, context['pageDefaults'])
                    record = context["records"].get(name)
                    row = (record["value"] if not stopped and record is not None
                           and json.dumps(args, sort_keys=True) == json.dumps(record["args"], sort_keys=True)
                           else None)
                    if not stopped and record is not None and context.get("workflow"):
                        miss = workflow_miss(name, record, original)
                        alternative = context.get("alternatives", {}).get(name)
                        if alternative and workflow_miss(name, alternative, original) is None:
                            row = alternative["value"]
                        else:
                            row = record["value"] if miss is None else None
                    if not stopped and record is not None and context.get("semantic"):
                        if row is None and equivalent(name, record["args"], original):
                            row = record["value"]
                        if row is None and any(equivalent(name, args_variant, original)
                                               for args_variant in context.get("plans", [])):
                            row = record["value"]
                            Path("plan-match").touch()
                        if row and input_miss(record["args"], original) is not None:
                            Path("equivalent").touch()
                        if row is None and context.get("completeRows") and equivalent(
                                name, record["args"], original, context["completeRows"] + int(context.get("requiresComplete", False))):
                            row = record["value"]
                            Path("sufficient").touch()
                    if not stopped and record is not None and row is None:
                        reason = miss if context.get("workflow") else input_miss(record["args"], args)
                        if context.get("firstPage") is True and single_purchase_page(name, record, args):
                            row = record["value"]
                            Path("matched-page").touch()
                        elif reason in INPUT_MISSES:
                            Path("input-" + reason).touch()
                else:
                    row = None if stopped else metadata_evidence(name, args)
            result = {"ok": True, **row} if row else dict(ok=False, reason="Stop" if stopped else "No matching fixture")
            if valid and not row and not stopped and context and context.get("hints"):
                schema = next(t["inputSchema"] for t in tools if t["name"] == name)
                result["reason"] = recovery_hint(schema, fields.get("arguments", {}))
            payload = (json.dumps(result, ensure_ascii=False, separators=(",", ":")) if response
                       else json.dumps(result))
            label = legal_label or result.get("sourceId")
            if response and row:
                label = [len(payload.encode()), [item["period"] for item in row["items"]]
                         if name == "get_ins_series" else []]
            with open("events.jsonl", "a", encoding="utf-8") as journal:
                # Fixed labels only, never prompts, arguments, or model output.
                print(json.dumps([name if valid else "invalid", label]), file=journal)
            reply["result"] = dict(isError=not result["ok"], structuredContent=result,
                                   content=[{"type": "text", "text": payload}])
        else:
            reply["error"] = {"code": -32601, "message": "Unsupported method"}
        print(json.dumps(reply), flush=True)


if __name__ == "__main__":
    serve()
