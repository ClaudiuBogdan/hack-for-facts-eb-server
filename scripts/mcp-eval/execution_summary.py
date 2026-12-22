"""Report only complete paired schedules. Never copy free text into the report."""
import argparse
import json
import re
from collections import Counter
from pathlib import Path
from statistics import median

from execution import FORMAT
from opencode import MODELS, can_retry
from routing import FIXTURES
from simulation import INPUT_MISSES

STAGES = ("selected", "firstEvidence", "evidence", "cited", "fact", "interpretation", "passed")
OUTCOMES = {"pass", "runtime", "timeout", "missing_catalog", "over_budget", "operation",
            "input_or_retrieval", "format", "citation", "fact", "interpretation"}


def require(ok):
    if not ok:
        raise ValueError("Invalid, mismatched or incomplete execution log")


def read_run(lines, registered):
    header = next(lines)
    names = header["tools"]
    require(len(names) == len(set(names)) > 0 and set(names) <= registered)
    require(re.fullmatch("[a-f0-9]{64}", header["fingerprint"]))
    expected = [(n, lang) for n in names for lang in FORMAT]
    require(len(expected) == header["jobs"])
    rows = []
    attempt = 1
    for row in lines:
        if row == header:  # resumed prefix, same fingerprint
            require(attempt == 1 and 0 < len(rows) < len(expected))
            continue
        require(row.get("index") == len(rows) + 1 and row["attempt"] == attempt)
        require(len(rows) < len(expected) and (row["case"], row["language"]) == expected[len(rows)])
        require(row["arm"] == "execution" and row["outcome"] in OUTCOMES)
        require(all(type(row[k]) is bool for k in STAGES))
        require(all(type(row[k]) is int and row[k] >= 0 for k in ("calls", "retries", "steps")))
        require(set(row["inputMisses"]) <= set(INPUT_MISSES))
        require(row["passed"] == (row["outcome"] == "pass"))
        require(not row["passed"] or (row["status"] == "finished" and row["calls"] <= 4
                and all(row[k] for k in STAGES if k != "firstEvidence")))
        require(not row["evidence"] or row["selected"] and row["calls"])
        require(row["evidence"] or not any(row[k] for k in ("firstEvidence", "cited", "fact", "interpretation")))
        if can_retry(row):
            require(attempt < 3)
            attempt += 1
            continue
        attempt = 1
        rows.append(row)
    require(len(rows) == len(expected))
    return header, rows


def stats(rows):
    counts = {k: sum(row[k] for row in rows) for k in STAGES}
    for key in ("first", "cumulative"):
        values = [r[key] for r in rows if type(r[key]) is int and r[key] >= 0]
        counts[key] = median(values) if values else None
        counts[key + "Samples"] = len(values)
    counts.update(jobs=len(rows), calls=sum(r["calls"] for r in rows),
                  repeats=sum(r["retries"] for r in rows),
                  restarts=sum(r["attempt"] - 1 for r in rows),
                  outcomes=dict(Counter(r["outcome"] for r in rows)))
    return counts


def report(runs, registered):
    summary, matrix = {}, {}
    sequence = fingerprint = guided = supplied = None
    for header, rows in runs:
        model, = [k for k, v in MODELS.items() if v == header["model"]]
        require(model not in summary and (sequence is None or sequence == header["tools"]))
        require(fingerprint is None or fingerprint == header["fingerprint"])
        require(type(header["guided"]) is bool and guided in (None, header["guided"]))
        guided = header["guided"]
        mode = header.get("supplied", False)
        require(type(mode) is bool and supplied in (None, mode) and not (guided and mode))
        supplied = mode
        fingerprint = header["fingerprint"]
        sequence = header["tools"]
        summary[model] = dict(fingerprint=header["fingerprint"], total=stats(rows))
        for lang in FORMAT:
            group = [r for r in rows if r["language"] == lang]
            summary[model][lang] = stats(group)
            for r in group:
                label = r["outcome"]
                if r["inputMisses"]:
                    label += " (" + ", ".join(r["inputMisses"]) + ")"
                matrix.setdefault(r["case"], {})[model + "-" + lang] = label
    require(summary.keys() == MODELS.keys())
    return dict(guided=guided, supplied=supplied, summary=summary, allTools=matrix.keys() == registered, tools=len(matrix),
                clean=sum(all(x.startswith("pass") for x in m.values()) for m in matrix.values()),
                matrix=matrix)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("logs", nargs=2, type=Path)
    args = parser.parse_args()
    registered = set(json.loads((FIXTURES / "execution.json").read_text()))
    runs = [read_run(map(json.loads, p.read_text().splitlines()), registered) for p in args.logs]
    print(json.dumps(report(runs, registered), indent=2))
