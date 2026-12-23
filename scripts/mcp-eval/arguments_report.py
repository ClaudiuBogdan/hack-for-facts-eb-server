"""Validate complete interleaved tool blocks and emit aggregate metrics only."""
import argparse
import csv
import json
import random
import re
import sys
from itertools import product
from pathlib import Path
from statistics import median

from arguments_eval import HELP
from execution import FORMAT
from execution_summary import OUTCOMES, STAGES, require
from opencode import MODELS, can_retry


def read_blocks(lines, prefix=None):
    header = next(lines)
    names, models, arms = (header[key] for key in ("tools", "models", "arms"))
    confirm = header.get("confirm", False)
    planner = header.get("planner", False)
    require(type(planner) is bool and (not planner or names == ["get_budget_approved_totals"]))
    repeats = header["repeat"]
    require(type(confirm) is bool and type(repeats) is int and 1 <= repeats <= 3)
    require(re.fullmatch("[a-f0-9]{64}", header["fingerprint"]))
    for labels, valid in ((names, HELP), (models, MODELS), (arms, "ABCDE")):
        require(0 < len(labels) == len(set(labels)) and set(labels) <= set(valid))
    examples = 6 if confirm else 3
    block = repeats * examples * len(FORMAT) * len(arms) * len(models)
    require(header["jobs"] == len(names) * block)
    if prefix is not None:
        require(0 < prefix < len(names))
        names = names[:prefix]
    rng = random.Random(2481)
    index = 0
    for name in names:
        rows = []
        for rep, case, lang in product(range(1, repeats + 1), range(1, examples + 1), FORMAT):
            for arm, model in product(rng.sample(arms, len(arms)), models):
                index += 1
                for attempt in range(1, 4):
                    row = next(lines, None)
                    if row == header and index > 1 and attempt == 1:
                        row = next(lines, None)
                    require(row is not None and row.get("index") == index and row["attempt"] == attempt)
                    require((row["case"], row["repeat"], row["example"], row["language"],
                             row["arm"], row["model"]) == (name, rep, case, lang, arm, model))
                    require(row["outcome"] in OUTCOMES and row["passed"] == (row["outcome"] == "pass"))
                    require(all(type(row[k]) is bool for k in (*STAGES, "firstTargetHit",
                                                               "equivalentInput", "sufficientInput")))
                    require(not row["passed"] or (row["status"] == "finished" and 1 <= row["calls"] <= 4
                            and all(row[k] for k in STAGES if k != "firstEvidence")))
                    require(row["evidence"] or not any(row[k] for k in (
                        "firstTargetHit", "firstEvidence", "equivalentInput", "sufficientInput",
                        "cited", "fact", "interpretation")))
                    if not can_retry(row):
                        break
                    require(attempt < 3)
                rows.append(row)
        yield name, ("planner-" if planner else "") + ("confirm" if confirm else "development"), rows
    if prefix is None:
        require(next(lines, None) is None)


def measures(rows):
    result = dict(n=len(rows), primary=sum(r["firstTargetHit"] and r["passed"] for r in rows))
    for k in (*STAGES, "equivalentInput", "sufficientInput", "calls", "retries"):
        require(all(type(r[k]) in (int, bool) and r[k] >= 0 for r in rows))
        result[k] = sum(r[k] for r in rows)
    result["planMatches"] = sum(r.get("planMatch") is True for r in rows)
    result["timeouts"] = sum(r["status"] == "timeout" for r in rows)
    result["restarts"] = sum(r["attempt"] - 1 for r in rows)
    for k in ("first", "peak", "cumulative", "cached", "output"):
        values = [r[k] for r in rows if type(r[k]) is int and r[k] >= 0]
        result[k] = median(values) if len(values) == len(rows) else None
    return result


def report(blocks):
    seen = set()
    for name, phase, rows in blocks:
        require((name, phase) not in seen)
        seen.add((name, phase))
        for arm in sorted({r["arm"] for r in rows}):
            group = [r for r in rows if r["arm"] == arm]
            for model, language in [("all", "all"), *product(MODELS, FORMAT)]:
                subset = [r for r in group if model == "all" or
                          (model, language) == (r["model"], r["language"])]
                if subset:
                    yield dict(tool=name, phase=phase, arm=arm,
                               model=model, language=language, **measures(subset))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("logs", nargs="+", type=Path)
    parser.add_argument("--prefix-tools", type=int, help="Only the first log, whole leading tools only")
    opts = parser.parse_args()
    blocks = []
    for i, path in enumerate(opts.logs):
        with path.open() as stream:
            blocks.extend(read_blocks(map(json.loads, stream), opts.prefix_tools if i == 0 else None))
    results = list(report(blocks))
    writer = csv.DictWriter(sys.stdout, fieldnames=list(results[0]), lineterminator="\n")
    writer.writeheader()
    writer.writerows(results)
