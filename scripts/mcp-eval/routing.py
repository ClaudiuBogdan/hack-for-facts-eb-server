"""Catalog choice screen. Trials compare registered names, not factual answers."""
import argparse
import hashlib
import json
import random
import re
import shutil
import sys
import time
from pathlib import Path

from metadata import catalog, variant
from opencode import HERE, MODELS, can_retry, trial
from summarize import median

OPTIONAL = {"search_procurement_contracts", "search_procurement_direct_acquisitions"}

FIXTURES = HERE.parents[1] / "tests/fixtures/mcp-eval"
CONTROL = {
    "en": "Rewrite this sentence more simply: “The meeting started later than planned.”",
    "ro": "Simplifică formularea „Ședința a început mai târziu decât era prevăzut”.",
}


def holdout_panel(questions, names):
    standard = names - OPTIONAL
    if not set(questions) <= standard:
        raise ValueError("Unknown or optional holdout target")
    return dict(questions=questions, neighbors=sorted(standard - set(questions)))


def batches(tools, panels, before, subset, seed, holdout=None, only=None):
    names = {tool["name"] for tool in tools}
    if len(names) != len(tools):
        raise ValueError("Duplicate tool")
    if set(before) != names:
        raise ValueError("Baseline and live catalog differ")
    expected = [n for panel in panels.values() for n in panel["questions"]]
    if len(expected) != len(names) or set(expected) != names:
        raise ValueError("Expected exactly one question pair per registered tool")
    if only is not None and (only not in names or subset is not None or holdout is not None):
        raise ValueError("Choose one registered tool and its family for isolation")
    rng = random.Random(seed)
    jobs = []
    if holdout is not None:
        panels = {"holdout": holdout_panel(holdout, names)}
    for group, panel in panels.items():
        questions = panel["questions"]
        if not questions or any(set(q) != {"ro", "en"} or not all(v.strip() for v in q.values())
                                for q in questions.values()):
            raise ValueError("Incomplete translations")
        if set(questions) & set(panel["neighbors"]):
            raise ValueError("A distractor cannot also be a target")
        allowed = set(questions) | set(panel["neighbors"])
        if allowed - names:
            raise ValueError("Unknown distractor")
        current = [tool for tool in tools if tool["name"] in allowed]
        # The holdout changes the whole standard catalog. Family panels fix all neighbors.
        changed = questions if holdout is None else allowed
        if only is not None and only in questions:
            changed = {only}
            subset = [group]
        old = {key: value for key, value in before.items() if key in changed}
        previous = variant(current, old, "original")[0]
        for lang in ("ro", "en"):
            entries = [(name, q[lang]) for name, q in questions.items()]
            entries.append(("NONE", CONTROL[lang]))
            rng.shuffle(entries)
            text = "\n".join(f"{n} {q}" for n, (_, q) in enumerate(entries, 1))
            for arm, definitions in (("original", previous), ("wording", current)):
                job = dict(id=group, arm=arm, language=lang, question=text,
                           names=[t["name"] for t in definitions], selection=True,
                           context=dict(aliases={}, records={}), expected=[t[0] for t in entries])
                jobs.append((job, definitions))
    rng.shuffle(jobs)
    return [(job, defs) for job, defs in jobs if not subset or job["id"] in subset]


def selections(answer, count, registered):
    """Keep only recognized tool IDs, never the answer or free text."""
    allowed = set(registered) | {"NONE"}
    results = [None] * count
    seen = set()
    for line in answer.splitlines():
        match = re.fullmatch(r"(\d{1,3})[.):=\s-]+([a-zA-Z0-9._-]+)", line.replace("`", "").strip())
        if not match:
            continue
        pos = int(match[1]) - 1
        if not 0 <= pos < count:
            continue
        token = re.sub(r"^transparenta[._]", "", match[2])
        results[pos] = token if pos not in seen and token in allowed else None
        seen.add(pos)
    return results


def assess(job, answer, calls, status):
    results = selections(answer, len(job["expected"]), job["names"])
    if status != "finished" or calls:
        results = [None] * len(results)
    choices = dict(zip(job["expected"], results, strict=True))
    if status != "finished":
        outcome = status
    elif calls:
        outcome = "unexpected_call"
    elif None in results:
        outcome = "incomplete"
    elif any(k != v for k, v in choices.items()):
        outcome = "different_choice"
    else:
        outcome = "pass"
    return dict(outcome=outcome, choices=choices)


ARMS = ("original", "wording")


def summary(records, panels):
    """Report one paired trial per group and language. Never impute missing attempts."""
    head, rows = None, {}
    attempts = 0
    for row in records:
        if "fingerprint" in row:
            if (not re.fullmatch("[a-f0-9]{64}", row["fingerprint"]) or
                    row["model"] not in MODELS.values() or (head and row != head)):
                raise ValueError("Invalid or mixed schedules")
            head = row
            continue
        if not head or not 1 <= row["index"] <= head["jobs"]:
            raise ValueError("Unexpected job")
        old = rows.get(row["index"])
        if old is not None:
            if (not can_retry(old) or row["attempt"] != old["attempt"] + 1 or
                    any(row[k] != old[k] for k in ("case", "arm", "language"))):
                raise ValueError("Cannot replace a scored trial")
        elif row["attempt"] != 1:
            raise ValueError("Missing prior attempt")
        panel = panels[row["case"]]
        asked = set(panel["questions"]) | {"NONE"}
        allowed = asked | set(panel["neighbors"]) | {None}
        if (set(row["choices"]) != asked or not set(row["choices"].values()) <= allowed or
                row["language"] not in ("ro", "en") or row["arm"] not in ARMS or
                (row["status"] != "finished" or row["calls"] or not row["catalogRequested"])
                and any(row["choices"].values())):
            raise ValueError("Unrecognized or invalid choice")
        rows[row["index"]] = row
        attempts += 1
    if not head or len(rows) != head["jobs"]:
        raise ValueError("Incomplete run")
    cells = {(r["case"], r["language"], r["arm"]): r for r in rows.values()}
    groups = sorted({r["case"] for r in rows.values()})
    only = head.get("only")
    if only is not None and (len(groups) != 1 or groups[0] == "holdout"
                             or only not in panels[groups[0]]["questions"]):
        raise ValueError("Invalid isolation scope")
    if "holdout" in groups and len(groups) != 1:
        raise ValueError("Mixed holdout and development panels")
    if (len(cells) != len(rows) or 4 * len(groups) != len(cells)
            or head["routes"] != 4 * sum(len(panels[g]["questions"]) for g in groups)):
        raise ValueError("Unpaired panels")
    by_arm, choices = {}, {}
    for arm in ARMS:
        sessions = [r for r in rows.values() if r["arm"] == arm]
        complete = [r for r in sessions if r["status"] == "finished" and r["cumulative"] is not None]
        by_arm[arm] = dict(sessions=len(sessions), withUsage=len(complete),
                           controls=sum(r["choices"]["NONE"] == "NONE" for r in sessions),
                           calls=sum(r["calls"] for r in sessions),
                           retries=sum(r["retries"] for r in sessions),
                           median={k: median(r[k] for r in complete)
                                   for k in ("first", "peak", "cumulative", "cached", "output", "elapsedMs")})
        for lang in ("ro", "en"):
            by_arm[arm][lang] = sum(
                name == value for row in sessions if row["language"] == lang
                for name, value in row["choices"].items() if name != "NONE")
    changes = {"wins": 0, "losses": 0, "ties": 0, "unscored": 0}
    for group in groups:
        for name in panels[group]["questions"]:
            choices[name] = {}
            for lang in ("ro", "en"):
                pair = [cells[group, lang, arm]["choices"][name] for arm in ARMS]
                choices[name][lang] = pair
                if None in pair:
                    changes["unscored"] += 1
                elif pair[0] == name and pair[1] != name:
                    changes["losses"] += 1
                elif pair[0] != name and pair[1] == name:
                    changes["wins"] += 1
                else:
                    changes["ties"] += 1
    return dict(model=head["model"], only=only, panels=groups, sessions=head["jobs"], attempts=attempts, operations=len(choices),
                arms=by_arm, changes=changes, choices=choices)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    panels = json.loads((FIXTURES / "routing.json").read_text())
    before = json.loads((FIXTURES / "previous-labels.json").read_text())
    company_labels = json.loads((FIXTURES / "company.json").read_text())["before"]
    if before.keys() & company_labels.keys():
        parser.error("Duplicate baseline")
    before.update(company_labels)
    holdout = json.loads((FIXTURES / "routing-holdout.json").read_text())
    if sys.argv[1:] == ["--summarize"]:
        panels["holdout"] = holdout_panel(holdout, set(before))
        try:
            result = summary((json.loads(line) for line in sys.stdin if line.strip()), panels)
        except (ValueError, KeyError, TypeError, IndexError):
            raise SystemExit("Expected one complete paired synthetic routing log")
        print(json.dumps(result, indent=2))
        return int(result["changes"]["unscored"] > 0 or any(
            row["sessions"] != row["withUsage"] or row["controls"] != row["sessions"] or row["calls"]
            for row in result["arms"].values()))
    parser.epilog = "Use --summarize alone to read a complete JSONL run on stdin."
    parser.add_argument("--model", choices=MODELS, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--panels", nargs="+", choices=list(panels))
    mode.add_argument("--only", choices=sorted(before), help="Retest one changed descriptor in its family")
    mode.add_argument("--holdout", action="store_true", help="Separate questions with every standard tool")
    parser.add_argument("--plan", action="store_true")
    parser.add_argument("--skip", type=int, default=0)
    parser.add_argument("--resume-fingerprint")
    args = parser.parse_args()
    model = MODELS[args.model]
    jobs = batches(catalog()["tools"], panels, before, args.panels, 9753 if args.model == "glm" else 8642,
                   holdout if args.holdout else None, args.only)
    digest = hashlib.sha256(json.dumps([model, jobs, sys.version_info[:2]], sort_keys=True).encode())
    for name in ("routing.py", "metadata.py", "opencode.py", "simulation.py", "metadata_records.py"):
        digest.update((HERE / name).read_bytes())
    fingerprint = digest.hexdigest()
    if not 0 <= args.skip < len(jobs) or (args.skip and args.resume_fingerprint != fingerprint):
        parser.error("Check the completed prefix and original schedule fingerprint")
    print(json.dumps(dict(model=model, fingerprint=fingerprint, jobs=len(jobs), only=args.only,
                          routes=sum(len(j["expected"]) - 1 for j, _ in jobs))), flush=True)
    if args.plan:
        return 0
    cli = shutil.which("opencode") or str(Path.home() / ".opencode/bin/opencode")
    if sys.platform != "darwin" or not Path(cli).is_file():
        raise SystemExit("Requires macOS sandbox-exec and installed OpenCode")
    failed = False
    for index, (job, definitions) in enumerate(jobs, 1):
        if index <= args.skip:
            continue
        for attempt in range(1, 4):
            result = trial(job, definitions, model, cli, evaluate=assess)
            print(json.dumps(dict(index=index, attempt=attempt, **result)), flush=True)
            if not can_retry(result):
                break
            if attempt < 3:
                time.sleep(attempt * 5)
        failed |= not result["passed"] or result["cumulative"] is None
        if result["status"] == "runtime" and not result["calls"]:
            raise SystemExit("Provider unavailable after bounded attempts")
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
