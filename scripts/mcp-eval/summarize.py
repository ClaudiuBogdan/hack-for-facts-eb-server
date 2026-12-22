"""Summarize a trial log on stdin. Reject mixed schedules or repeated scored trials."""
import json
import re
import sys
from collections import Counter

from metadata import ARMS as METADATA_ARMS
from opencode import can_retry

ARMS = ("full", "adaptive", "explicit")


def median(values):
    """Report exact half units using integer arithmetic."""
    values = sorted(x for x in values if x is not None)
    if not values:
        return None
    twice = values[len(values) // 2] + values[(len(values) - 1) // 2]
    if twice % 2 == 0:
        return twice // 2
    sign = "-" if twice < 0 else ""
    return f"{sign}{abs(twice) // 2}.5"


def paired(rows, arms):
    """Compare the same question, translation and repeat across every requested arm."""
    groups = {}
    for row in rows:
        key = (row["case"], row["language"], row["repeat"])
        groups.setdefault(key, {})[row["arm"]] = row
    matched = [g for g in groups.values() if all(
        a in g and g[a]["status"] == "finished" and g[a]["cumulative"] is not None
        for a in arms)]
    reference = arms[0]
    differences = {}
    for arm in arms[1:]:
        scores = [int(g[arm]["passed"]) - int(g[reference]["passed"]) for g in matched]
        differences[arm] = {
            "wins": scores.count(1), "losses": scores.count(-1), "ties": scores.count(0),
            "medianChange": {
                name: median(g[arm][name] - g[reference][name] for g in matched
                             if g[arm].get(name) is not None and g[reference].get(name) is not None)
                for name in ("first", "peak", "cumulative", "calls", "retries", "elapsedMs")
            },
        }
    return {"reference": reference, "matched": len(matched), "differences": differences}



def summarize(records):
    header = None
    arms = ARMS
    final = {}
    attempts = Counter()
    seen = set()
    for row in records:
        if "fingerprint" in row:
            if not re.fullmatch("[a-f0-9]{64}", row["fingerprint"]) or (
                    header is not None and row != header):
                raise ValueError("Mixed or invalid schedules")
            if "arms" in row:
                arms = row["arms"]
                if not arms or len(set(arms)) != len(arms) or any(a not in METADATA_ARMS for a in arms):
                    raise ValueError("Invalid metadata arms")
            header = row
            continue
        if not header or not 1 <= row["index"] <= header["jobs"] or row["arm"] not in arms:
            raise ValueError("Invalid trial")
        key = (row["case"], row["language"], row["repeat"], row["arm"])
        if row["index"] in final:
            prior = final[row["index"]]
            if not can_retry(prior) or any(row[k] != prior[k] for k in ("case", "language", "repeat", "arm")):
                raise ValueError("Cannot replace a scored trial")
        elif key in seen:
            raise ValueError("Duplicate case")
        seen.add(key)
        final[row["index"]] = row
        attempts[row["arm"]] += 1
    if not header:
        raise ValueError("Missing header")
    report = {"jobs": header["jobs"], "recorded": len(final), "arms": {}}
    for arm in arms:
        rows = [r for r in final.values() if r["arm"] == arm]
        complete = [r for r in rows if r["status"] == "finished" and r["cumulative"] is not None]
        report["arms"][arm] = {
            "trials": len(rows), "passed": sum(r["passed"] for r in rows),
            "attempts": attempts[arm], "withUsage": len(complete),
            "interrupted": sum(r["status"] != "finished" for r in rows),
            "catalogRequested": sum(r.get("catalogRequested") is True for r in rows),
            "catalogUnknown": sum("catalogRequested" not in r for r in rows),
            "calls": sum(r["calls"] for r in rows), "toolRetries": sum(r["retries"] for r in rows),
            "median": {k: median(r[k] for r in complete)
                       for k in ("first", "peak", "cumulative", "cached", "output", "elapsedMs")},
        }
        if "arms" in header:
            report["arms"][arm].update({
                "extraCalls": sum(r["extraCalls"] for r in rows),
                "ro": sum(r["passed"] for r in rows if r["language"] == "ro"),
                "en": sum(r["passed"] for r in rows if r["language"] == "en"),
                "finishedLookups": sum(r["case"] != "edit" for r in complete),
                "editsWithoutCalls": sum(r["case"] == "edit" and r["status"] == "finished"
                                         and r["calls"] == 0 for r in rows),
                **{k: sum(r[k] and r["case"] != "edit" for r in complete)
                   for k in ("firstChoice", "firstEvidence", "evidence", "cited")},
                **{k: sum(r[k] for r in rows)
                   for k in ("prompts-list", "prompts-get", "resources-list", "resources-read")},
            })
    if "arms" in header:
        report["incomplete"] = report["recorded"] != report["jobs"]
        report["paired"] = paired(final.values(), arms)
    return report


if __name__ == "__main__":
    try:
        summary = summarize(json.loads(line) for line in sys.stdin if line.strip())
    except (ValueError, KeyError, TypeError, IndexError):
        sys.exit("Expected one synthetic JSONL schedule with unique job indices")
    print(json.dumps(summary, indent=2))
    sys.exit(int(summary["jobs"] != summary["recorded"] or any(
        arm["trials"] != arm["passed"] or arm["trials"] != arm["withUsage"]
        for arm in summary["arms"].values())))
