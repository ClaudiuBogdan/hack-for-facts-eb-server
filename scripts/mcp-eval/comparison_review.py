"""Offline checks for synthetic comparisons. No provider, database or network.

Read one JSON object with task, replies and answer on stdin. The replies must
be successful or failed structured tool results in order, not transport logs.
Alternatively use task and attempt for a trial including errors. Report only
aggregate evidence and operational fields. Read the answer
separately for arithmetic, scope, unsupported claims and necessary uncertainty.
"""
import json
import re
import sys
from urllib.parse import parse_qs, urlparse

from comparison_evidence import OTHER, START, PROJECTS, YEARS, missing
from trial_evidence import assess_attempt

HOST = "https://fixture.invalid/"
BUDGET = {
    "hidden": ("65", [(START, 2023), (START, 2024)]),
    "single": ("90", [(OTHER, 2024)]),
    "cities": ("70", [(START, 2024), (OTHER, 2024)]),
    "cutoff": ("84", [(OTHER, 2023), (OTHER, 2024)]),
    "gain": ("74", [(START, 2022), (START, 2023)]),
    "decrease": ("67", [(START, 2022), (OTHER, 2022)]),
    "mixedCodes": ("81", [(START, 2024), (OTHER, 2024)]),
}
VOTE = {"motion": "camera/cdep%3A901101", "division": "camera/cdep%3A901102",
        "unknownVote": "senat/senat%3A902-AAA"}


def links(value):
    """Only link fields on the synthetic transport can supply a citation."""
    if isinstance(value, dict):
        for k, v in value.items():
            if isinstance(v, str) and k.endswith(("Link", "Url", "link", "url")):
                if v.startswith(("https://", "http://")):
                    yield v
            elif isinstance(v, (list, dict)):
                yield from links(v)
    elif isinstance(value, list):
        for v in value:
            yield from links(v)


def urls(text):
    return {u.rstrip(".,;:*!?" + chr(96)) for u in re.findall(r"https?://[^\s)>\]]+", text)}


def selection(url, prefix, excluded):
    if not url.startswith(HOST + "entity-analytics?"):
        return None
    try:
        f = json.loads(parse_qs(urlparse(url).query)["filter"][0])
        ids = f["entity_cuis"]
        period = f["report_period"]
        year, = period["selection"]["dates"]
        expected = {"report_period": {"type": "YEAR", "selection": {"dates": [year]}},
                    "report_type": "Executie bugetara detaliata", "account_category": "ch",
                    "currency": "RON", "inflation_adjusted": False, "normalization": "total",
                    "entity_cuis": [ids[0]], "functional_prefixes": [prefix]}
        if excluded:
            expected["exclude"] = {"economic_prefixes": ["51.01", "51.02"]}
        if f == expected and isinstance(ids[0], str):
            return ids[0], int(year)
    except (KeyError, ValueError, TypeError, IndexError):
        return None
    return None


def alternatives(task, documents):
    if task in YEARS or task == "boundary":
        return [{HOST + "companies/analytics?editie=7"}]
    if task in ("lexical", "broad"):
        return [{HOST + "parlament/stenograme"}]
    if task in VOTE:
        page = {HOST + "parlament/voturi/" + VOTE[task]}
        if task == "division":
            return [page, {"https://www.cdep.ro/pls/steno/eVot.Nominal?idv=901102"}]
        return [page]
    if task in ("lawMore", "lawWindow"):
        term = "tuneluri" if task == "lawMore" else "viaducte"
        return [{HOST + "legislation/search?q=%22" + term + "%22"}]
    if task in PROJECTS:
        page = HOST + "pnrr/proiecte/" + PROJECTS[task][0]
        sources = {"pchange": (1, 12), "sameDay": (20, 21, 22),
                   "paidProof": (31, 42), "receiptZero": (43, 45)}
        return [{page, HOST + "mipe/" + str(i)} for i in sources[task]]
    if task in BUDGET:
        prefix, sides = BUDGET[task]
        return [{u for u in documents if selection(u, prefix, task == "hidden") == side}
                for side in sides]
    return []  # No link on the synthetic procurement breakdown.


def citations(task, replies, answer):
    documents = set(links([r for r in replies if isinstance(r, dict) and r.get("ok") is True]))
    cited = urls(answer)
    required = alternatives(task, documents)
    return {
        "offered": bool(documents), "emitted": bool(cited), "citationTask": bool(required),
        "extraLinks": len(cited - documents),
        "missingLinks": sum(not bool(group & cited & documents) for group in required),
    }


def review(task, replies, answer):
    return {"missing": sorted(missing(task, replies)), **citations(task, replies, answer)}


def review_attempt(task, attempt):
    def evidence(calls, answer):
        return review(task, [c["observation"]["content"] for c in calls], answer)

    return assess_attempt(attempt, evidence)


if __name__ == "__main__":
    try:
        case = json.load(sys.stdin)
        if "attempt" in case:
            result = review_attempt(case["task"], case["attempt"])
        else:
            if not isinstance(case["replies"], list) or not isinstance(case["answer"], str):
                raise ValueError()
            result = review(case["task"], case["replies"], case["answer"])
    except (KeyError, TypeError, ValueError, AttributeError, IndexError):
        sys.exit("Expected a known comparison task, structured replies and an answer.")
    print(json.dumps(result, sort_keys=True))
    facts = result.get("evidence", result)
    failed = result.get("state", "delivered") != "delivered"
    sys.exit(1 if failed or facts["missing"] or facts["extraLinks"] or facts["missingLinks"] else 0)
