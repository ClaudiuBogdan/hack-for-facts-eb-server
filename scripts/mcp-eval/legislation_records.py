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


def miss_kind(records, name, args, schema):
    """Fixed labels for a failed replay. A scope mismatch need not be an invalid API request."""
    if set(schema.get("required", [])) - args.keys():
        return "missing"
    if args.keys() - schema.get("properties", {}).keys():
        return "extra"
    rows = records.get(name, [])
    if not rows:
        return "unmodeled"
    if name == "browse_mo_issues":
        return "paging" if args.get("page", 1) != 1 else "issueScope"
    # Identify the first distinguishing constraint. Do not retain argument names or values.
    for field, reason in (("actId", "identifier"), ("groupBy", "grouping"), ("issuerSlug", "issuer"),
                          ("actType", "actType"), ("filter", "filter"), ("q", "query")):
        options = [row["args"] for row in rows]
        if any(field in option for option in options) and not any(
                (field not in args and field not in option) or
                (field in option and field in args and matches(option[field], args[field]))
                for option in options):
            return reason
    if name == "get_parliament_law_lineage":
        return "ballots" if args.get("includeBallots") is True else "voteRoles"
    return "value"


def legal_result(records, name, args):
    rows = records.get(name, [])
    if name == "browse_mo_issues" and rows and "issues" in rows[0]:
        return browse(rows[0], args)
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
            return row["label"], row["result"]
    return None, None
