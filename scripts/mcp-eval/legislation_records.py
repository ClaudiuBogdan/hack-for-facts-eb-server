"""Bounded synthetic replay. Unrepresented arguments are misses, never evidence of absence."""
from datetime import date
import re
import unicodedata


def normalize(value):
    return " ".join("".join(c for c in unicodedata.normalize("NFD", value.casefold())
                            if not unicodedata.combining(c)).split())


def matches(expected, actual):
    if type(expected) is dict and set(expected) == {"pattern"}:
        return isinstance(actual, str) and re.fullmatch(expected["pattern"], normalize(actual)) is not None
    if type(actual) is not type(expected):
        return False
    if isinstance(expected, dict):
        return expected.keys() == actual.keys() and all(matches(v, actual[k]) for k, v in expected.items())
    if isinstance(expected, list):
        return len(expected) == len(actual) and all(matches(a, b) for a, b in zip(expected, actual))
    return actual == expected


def browse(year, args):
    """Filter the complete fake year before taking the first page. No page-gate simulation."""
    if args.keys() - {"year", "dateFrom", "dateTo", "partCode", "page", "pageSize"}:
        return None, None
    size = args.get("pageSize", 20)
    if (not matches(year["year"], args.get("year")) or not matches(1, args.get("page", 1))
            or type(size) is not int or not 1 <= size <= 50):
        return None, None
    parts = args.get("partCode", [])
    if not isinstance(parts, list) or not all(isinstance(p, str) for p in parts):
        return None, None
    lo, hi = args.get("dateFrom", "0001-01-01"), args.get("dateTo", "9999-12-31")
    try:
        if any(date.fromisoformat(d).isoformat() != d for d in (lo, hi)) or lo > hi:
            return None, None
    except (ValueError, TypeError):
        return None, None
    rows = [i for i in year["issues"] if lo <= i["issueDate"] <= hi and (not parts or i["partCode"] in parts)]
    items = rows[:size]
    hit = any(i["moIssueId"] == year["target"] for i in items)
    label = "issues" if hit else "otherIssue" if items else "emptyWindow"
    return label, dict(items=items, item=dict(items=items, total=len(rows), coverage=year["coverage"]))


def shape_miss(args, properties):
    """Diagnose structural mistakes from the exposed schema, never from a guessed target."""
    choices = (properties.get("groupBy") or {}).get("enum")
    if choices and "groupBy" in args and args["groupBy"] not in choices:
        return "groupValue"
    fields = (properties.get("filter") or {}).get("properties")
    if not fields or "filter" not in args:
        return None
    if not isinstance(args["filter"], dict):
        return "filterShape"
    for field, operators in args["filter"].items():
        if field not in fields:
            return "filterField"
        if not isinstance(operators, dict):
            return "filterShape"
        choices = fields[field].get("properties", {})
        for op, value in operators.items():
            if op not in choices:
                return "filterOperator"
            kind = choices[op].get("type")
            if ((kind == "array" and not isinstance(value, list)) or
                    (kind == "integer" and type(value) is not int)):
                return "filterShape"
    return None


def normalized_args(name, args):
    """Use the same equivalent forms for replay and diagnostics."""
    query = dict(args)
    if name == "get_parliament_law_lineage":
        if query.get("includeBallots") is False:
            del query["includeBallots"]
        if query.get("roles") in ([], ["final_adoption", "final_rejection"], ["final_rejection", "final_adoption"]):
            del query["roles"]
    if name in ("search_legal_acts", "count_legal_acts") and isinstance(query.get("filter"), dict):
        filters = dict(query["filter"])
        lower, upper = filters.get("yearFrom"), filters.get("yearTo")
        if isinstance(lower, dict) and set(lower) == {"gte"} and type(lower["gte"]) is int:
            if "year" not in filters and matches({"lte": lower["gte"]}, upper):
                del filters["yearFrom"], filters["yearTo"]
                filters["year"] = {"eq": lower["gte"]}
        query["filter"] = filters
    return query


def scope_miss(filters, expected):
    """Fixed diagnostic only. Never change which calls get evidence."""
    if not isinstance(filters, dict):
        return "filter"
    if not filters:
        return "noClauses"
    if any(v == {} for v in filters.values()):
        return "emptyClause"
    # First distinguish the field set, then its values. Compare a whole supported request.
    scopes = [row.get("filter", {}) for row in expected]
    same = [scope for scope in scopes if scope.keys() == filters.keys()]
    if not same:
        if any(scope.keys() > filters.keys() for scope in scopes):
            return "fewerFields"
        if any(scope.keys() < filters.keys() for scope in scopes):
            return "moreFields"
        return "otherFields"
    for field, reason in (("actType", "actType"), ("issuerSlug", "issuer"),
                          ("year", "period"), ("yearFrom", "period"), ("yearTo", "period")):
        if field in filters and not any(matches(scope[field], filters[field]) for scope in same):
            return reason
    return "filter"


def miss_kind(records, name, args, schema):
    """Fixed labels for a failed replay. A scope mismatch need not be an invalid API request."""
    if set(schema.get("required", [])) - args.keys():
        return "missing"
    if args.keys() - schema.get("properties", {}).keys():
        return "extra"
    mistake = shape_miss(args, schema.get("properties", {}))
    if mistake:
        return mistake
    rows = records.get(name, [])
    if not rows:
        return "unmodeled"
    if name == "browse_mo_issues":
        return "paging" if args.get("page", 1) != 1 else "issueScope"
    # Identify the first distinguishing constraint. Do not retain argument names or values.
    args = normalized_args(name, args)
    options = [row["args"] for row in rows]
    for field, reason in (("actId", "identifier"), ("groupBy", "grouping"), ("issuerSlug", "issuer"),
                          ("actType", "actType"), ("filter", "filter"), ("q", "query")):
        if not any(field in option for option in options):
            continue
        narrowed = [option for option in options
                    if (field not in args and field not in option) or
                    (field in option and field in args and matches(option[field], args[field]))]
        if not narrowed:
            return scope_miss(args.get("filter", {}), options) if field == "filter" else reason
        options = narrowed
    if name == "get_parliament_law_lineage":
        return "ballots" if args.get("includeBallots") is True else "voteRoles"
    return "value"


def count_route(args):
    """Field presence on the first count, independent of successful retrieval."""
    fields = args.get("filter", {})
    if not isinstance(fields, dict):
        return "invalid"
    official, ai = "actType" in fields, "category" in fields
    if official:
        return "both" if ai else "official"
    if args.get("groupBy") == "act_type":
        return "aiBreakdown" if ai else "breakdown"
    return "ai" if ai else "neither"


def legal_result(records, name, args):
    rows = records.get(name, [])
    if name == "browse_mo_issues" and rows and "issues" in rows[0]:
        return browse(rows[0], args)
    query = normalized_args(name, args)
    if name == "count_legal_acts" and query.get("filter") == {}:
        del query["filter"]
    for row in rows:
        actual = dict(query)
        if name == "search_legal_acts":
            actual.setdefault("channel", "auto")
            if type(actual.pop("includeHistorical", False)) is not bool or actual.pop("includeSuspicious", False) is not False:
                continue
        bound = row.get("bound")
        if bound:
            key, low, high = bound
            n = actual.pop(key, low)
            if type(n) is not int or not low <= n <= high:
                continue
        if matches(row["args"], actual):
            result = row["result"]
            if result.get("kind") == "legal_act_counts" and result.get("items") == [] and "query" in result:
                result = dict(result, query={"filter": {}, **args})
            if (result.get("kind") == "legal_act_counts" and result.get("items")
                    and not result.get("meta", {}).get("bucketsTruncated") and "summary" not in result):
                # Preserve the true filtered count even when the caller asks for just the top bucket.
                size = args.get("limit", 20)
                items, tail = result["items"][:size], result["items"][size:]
                other = sum(i["count"] for i in tail)
                summary = (f"{len(items)} {args['groupBy']} bucket(s) over the filtered acts"
                           f"; top: {items[0]['key']} ({items[0]['count']})")
                result = dict(result, items=items, query={"filter": {}, **args}, meta=dict(bucketsTruncated=bool(tail), otherCount=other),
                              summary=summary + (f"; truncated — {other} more across the unserved tail." if tail else "."))
            return row["label"], result
    return None, None
