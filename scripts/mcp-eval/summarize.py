"""Summarize a trial log on stdin. Reject mixed schedules or repeated scored trials."""
import json
import re
import sys
from collections import Counter

from opencode import can_retry

ARMS = ("full", "adaptive", "explicit")


def median(values):
    """Report exact half units using integer arithmetic."""
    values = sorted(x for x in values if x is not None)
    if not values:
        return None
    twice = values[len(values) // 2] + values[(len(values) - 1) // 2]
    return twice // 2 if twice % 2 == 0 else f"{twice // 2}.5"


def summarize(records):
    header = None
    final = {}
    attempts = Counter()
    seen = set()
    for row in records:
        if "fingerprint" in row:
            if not re.fullmatch("[a-f0-9]{64}", row["fingerprint"]) or (
                    header is not None and row != header):
                raise ValueError("Mixed or invalid schedules")
            header = row
            continue
        if not header or not 1 <= row["index"] <= header["jobs"] or row["arm"] not in ARMS:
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
    for arm in ARMS:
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
    return report


if __name__ == "__main__":
    try:
        summary = summarize(json.loads(line) for line in sys.stdin if line.strip())
    except (ValueError, KeyError, TypeError):
        sys.exit("Expected one synthetic JSONL schedule with unique job indices")
    print(json.dumps(summary, indent=2))
    sys.exit(int(summary["jobs"] != summary["recorded"] or any(
        arm["trials"] != arm["passed"] or arm["trials"] != arm["withUsage"]
        for arm in summary["arms"].values())))
