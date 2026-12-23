"""Bounded synthetic replay. Unrepresented arguments are misses, never evidence of absence."""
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


def legal_result(records, name, args):
    for row in records.get(name, []):
        actual = dict(args)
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
