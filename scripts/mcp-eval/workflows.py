"""Opt-in bilingual workflows. Run with --plan before spending provider usage."""
import argparse
import hashlib
import json
import random
import re
import shutil
import sys
from pathlib import Path
from statistics import median

from answer_review import LABELS, decision, run_batch
from metadata import catalog
from opencode import HERE, MODELS, can_retry
from workflow_cases import PANEL, cases


def handoff(job, calls):
    """Match the simulator journal to CLI steps. Journal order alone can reflect parallel calls."""
    operations = job.get("operations", [])
    if [name for name, _ in operations] != ["transparenta_" + name for name, _ in calls]:
        return False
    source, target = job["sources"]
    earlier = None
    for (_, ref), (_, step) in zip(calls, operations):
        if ref in source and earlier is None:
            earlier = step
        if ref in target:
            return earlier is not None and earlier < step
    return False


def assess(job, answer, calls, status):
    refs = [ref for _, ref in calls if ref]
    required = job["sources"]
    returned = set(refs)
    retrieved = all(returned.intersection(group) for group in required)
    # A handoff needs a prior lookup returning the right identifier. Other paths are unordered.
    linked = len(required) == 1 or handoff(job, calls)
    citations = set(re.findall(r"\b[A-Z]{2}\d\b", answer))
    cited = citations.issubset(returned) and all(citations.intersection(group) for group in required)
    plain = re.sub(r"(?<=\d)[.,\s](?=\d{3}\b)", "", answer)
    values = all(re.search(rf"\b{n}\b", plain) for n in job["numbers"])
    checks = [(status == "finished", status), (len(calls) <= 4, "over_budget"),
              (retrieved, "coverage"), (linked, "handoff"), (cited, "citation"), (values, "values")]
    return dict(outcome=next((why for ok, why in checks if not ok), "pass"), evidence=retrieved,
                handoff=linked if len(required) > 1 else None,
                cited=cited, values=values, failedCalls=len(calls)-len(refs), distinctSources=len(returned),
                repeatReads=len(refs)-len(returned), path=[name if name in PANEL else "invalid" for name, _ in calls],
                hits=[ref for _, ref in calls])


def schedule(repeat):
    jobs = []
    for case in cases(repeat):
        sources = ", ".join(" or ".join(group) for group in case["sources"])
        context = dict(aliases={}, workflow=True, records=case["records"], alternatives=case.get("alternatives", {}))
        for lang in ("ro", "en"):
            for model in MODELS:
                jobs.append((model, dict(id=case["id"], language=lang, question=case[lang],
                            names=PANEL, arm="repeat" if repeat else "initial",
                            sources=case["sources"], numbers=case["numbers"],
                            rubric=case["rubric"] + " Required sources " + sources,
                            context=context)))
    random.Random(72 if repeat else 31).shuffle(jobs)
    return jobs


def fingerprint(jobs, panel):
    digest = hashlib.sha256(json.dumps([jobs, panel, MODELS, sys.version_info[:2]], sort_keys=True).encode())
    for module in ("workflows", "workflow_cases", "opencode", "simulation", "answer_review", "metadata", "metadata_records"):
        digest.update((HERE / (module + ".py")).read_bytes())
    return digest.hexdigest()


def summarize(lines, jobs, header):
    """One exact run, including failed cases. Reject missing attempts or decisions."""
    rows = []
    if next(lines) != header:
        raise ValueError("Check code, panel, Python version, --repeat and --review")
    for index, (model, job) in enumerate(jobs, 1):
        for attempt in range(1, 4):
            row = next(lines)
            expected = (index, attempt, model, job["id"], job["language"], job["arm"])
            if tuple(row[k] for k in ("index", "attempt", "model", "case", "language", "arm")) != expected:
                raise ValueError("Unexpected job or attempt")
            if not can_retry(row):
                break
        if can_retry(row) or row["passed"] is not (row["outcome"] == "pass"):
            raise ValueError("Missing or inconsistent final attempt")
        rows.append(row)
    for row in rows:
        rating = next(lines)
        label = rating["review"]
        if (rating["index"] != row["index"] or (label is not None and label not in LABELS.values())
                or header["review"] != (label is not None)
                or rating["decision"] != decision(row["passed"], label)):
            raise ValueError("Missing or inconsistent review")
        row["decision"] = rating["decision"]
    if list(lines):
        raise ValueError("Trailing records")

    def stats(group):
        counts = {k: sum(r[k] for r in group) for k in ("passed", "calls", "failedCalls", "retries", "repeatReads")}
        for key in ("first", "peak", "cumulative", "cached", "output"):
            values = [r[key] for r in group]
            counts[key] = median(values) if None not in values else None
        for key in ("supported", "rejected", "unresolved", "blocked"):
            counts[key] = sum(r["decision"] == key for r in group)
        return dict(n=len(group), restarts=sum(r["attempt"] - 1 for r in group), **counts)

    report = {"all": stats(rows)}
    for key in ("model", "language", "case"):
        report[key] = {value: stats([r for r in rows if r[key] == value]) for value in sorted({r[key] for r in rows})}
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--plan", action="store_true")
    mode.add_argument("--report", type=Path, help="Check and summarize a matching metrics file offline")
    parser.add_argument("--repeat", action="store_true", help="Second set of entities, years and values")
    parser.add_argument("--review", action="store_true", help="Blind terminal review after all sessions")
    opts = parser.parse_args()
    jobs = schedule(opts.repeat)
    panel = [t for t in catalog()["tools"] if t["name"] in PANEL]
    if any(str(job["numbers"][0]) in json.dumps(panel) for _, job in jobs if job["id"] == "handoff"):
        parser.error("Handoff identifier exposed in tool metadata")
    if {t["name"] for t in panel} != set(PANEL):
        parser.error("Panel changed")
    header = dict(jobs=len(jobs), fingerprint=fingerprint(jobs, panel), models=MODELS,
                  repeat=opts.repeat, review=opts.review)
    if opts.report:
        try:
            with opts.report.open() as stream:
                report = summarize(map(json.loads, stream), jobs, header)
        except (KeyError, StopIteration, ValueError, TypeError):
            parser.error("Incomplete or mismatched run. Check version, --review and --repeat.")
        print(json.dumps(report, indent=2))
        return
    print(json.dumps(header), flush=True)
    if opts.plan:
        return
    cli = shutil.which("opencode") or str(Path.home() / ".opencode/bin/opencode")
    if sys.platform != "darwin" or not Path(cli).is_file():
        parser.error("Requires macOS sandbox-exec and installed OpenCode")
    return run_batch(((model, job, panel) for model, job in jobs), assess, cli, opts.review)


if __name__ == "__main__":
    sys.exit(main())
