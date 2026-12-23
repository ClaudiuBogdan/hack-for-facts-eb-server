"""Paired, interleaved argument experiments. Metrics only, no response text."""
import argparse
import copy
import hashlib
import json
import random
import shutil
import subprocess
import sys
import time
from pathlib import Path

from execution import assess, schedule
from metadata import catalog
from opencode import HERE, MODELS, can_retry, trial
from routing import FIXTURES

# Field help and compression are independent treatments. No change to accepted inputs.
HELP = {
    "get_budget_timeseries": {
        "reportType": "Own execution by default. Principal aggregate includes funded institutions.",
        "normalization": "TOTAL is lei (default). PER_CAPITA is lei per resident."},
    "get_budget_approved_totals": {
        "measureYears": "Target years, which can differ from the law year.",
        "measures": "APPROVED for voted amounts, FORECAST for projections.",
        "totals": "Named totals (1–5). Chapter 5000 is TOTAL GENERAL, 5001 is state budget."},
    "get_ins_series": {
        "limit": "Observations per page, newest first.",
        "territoryCodes": "Canonical codes, e.g. CJ for Cluj County. Intersect source geography."},
    "list_procurement_contract_awards": {
        "buyerFiscalCode": "Awarding authority CUI, digits only.",
        "sort": "Newest award first by default. amountDesc ranks by amountLei."},
    "resolve_judicial_decision_filters": {
        "q": "Substring of a filter value. Empty text matches all within the limit."},
    "resolve_primarii_filters": {
        "q": "Part of a name or status code, e.g. partial."},
}

SHORT = {
    "get_budget_timeseries": {"mainCreditorCui": "Omitted includes all main creditors."},
    "get_budget_approved_totals": {"unit": "Default THOUSAND_LEI. RON multiplies by 1000."},
    "get_ins_series": {"hasValue": "True for numbers, false for nulls, omitted for both."},
    "list_procurement_contract_awards": {"page": "1-based.", "pageSize": "Default 20."},
    "resolve_judicial_decision_filters": {
        "dim": "Stored issuer or source, subject kind or recorded validation status.",
        "limit": "Default 10, including null."},
    "resolve_primarii_filters": {
        "dim": "Entity and siruta return CUI. County returns a county name. Status returns a code.",
        "limit": "Default 10."},
}


def baseline(tools):
    """Undo just the three shipped field edits, including in neighbouring panels."""
    previous = {
        "get_budget_timeseries": {"mainCreditorCui": "Optional main creditor CUI; omission includes all creditor rows."},
        "get_ins_series": {"territoryCodes": "Canonical territory codes; intersect exact source geography.",
                           "limit": None},
    }
    result = copy.deepcopy(tools)
    for tool in result:
        for key, text in previous.get(tool["name"], {}).items():
            prop = tool["inputSchema"]["properties"][key]
            if text is None:
                prop.pop("description", None)
            else:
                prop["description"] = text
    return result


def variant(tool, arm):
    result = copy.deepcopy(tool)
    fields = result["inputSchema"]["properties"]
    if tool["name"] == "get_budget_approved_totals":
        fields = fields["input"]["properties"]
    for enabled, changes in ((arm in "BE", HELP), (arm in "CE", SHORT)):
        if enabled:
            for field, value in changes[tool["name"]].items():
                fields[field]["description"] = value
    if arm in "CE" and tool["name"] == "list_procurement_contract_awards":
        phrase = "Sort by date (newest first by default) or amount."
        if phrase not in result["description"]:
            raise ValueError("Check award sort wording")
        result["description"] = result["description"].replace(phrase, "Newest first, or by amount.")
    return result


def jobs_for(tools, cases, panels, names, repeats, arms):
    rng = random.Random(2481)
    for name in names:
        for repeat in range(1, repeats + 1):
            for number, case in enumerate(cases[name], 1):
                for job, definitions in schedule(tools, {name: case}, panels, [name]):
                    if "plans" in case:
                        job["context"]["plans"] = case["plans"]
                    if isinstance(case["record"], list):
                        job["context"]["completeRows"] = len(case["record"])
                        job["context"]["requiresComplete"] = case.get("complete", False)
                    for arm in rng.sample(arms, len(arms)):
                        panel = [variant(t, arm) if t["name"] == name else t for t in definitions]
                        context = dict(job["context"], hints=arm in "DE")
                        yield dict(job, arm=arm, context=context, example=number, repeat=repeat), panel


def grade(job, answer, calls, status):
    score = assess(job, answer, calls, status)
    first = next((ref for op, ref in calls if op == job["id"]), None)
    return dict(score, firstTargetHit=first is not None)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tools", nargs="+", choices=HELP, default=list(HELP))
    parser.add_argument("--models", nargs="+", choices=MODELS, default=list(MODELS))
    parser.add_argument("--arms", default="ABCDE")
    parser.add_argument("--repeat", type=int, choices=range(1, 4), default=3)
    parser.add_argument("--planner", action="store_true", help="Compare equivalent approved budget selections")
    parser.add_argument("--confirm", action="store_true")
    parser.add_argument("--plan", action="store_true")
    parser.add_argument("--skip", type=int, default=0)
    parser.add_argument("--fingerprint")
    opts = parser.parse_args()
    if any(not x or len(set(x)) != len(x) for x in (opts.tools, opts.models, opts.arms)) or set(opts.arms) - set("ABCDE"):
        parser.error("Choose distinct arms, tools and models")
    tools = baseline(catalog()["tools"])
    fixture = "arguments-confirm.json" if opts.confirm else "arguments.json"
    cases = json.loads((FIXTURES / fixture).read_text())
    if opts.planner:
        if opts.tools != ["get_budget_approved_totals"]:
            parser.error("Use --planner with --tools get_budget_approved_totals")
        command = ["node", "--import", "tsx", str(HERE / "approved-inputs.ts")]
        output = subprocess.check_output(command + (["--confirm"] if opts.confirm else []),
                                         cwd=HERE.parents[1], text=True)
        for case, variants in zip(cases[opts.tools[0]], json.loads(output), strict=True):
            case["plans"] = variants
    panels = json.loads((FIXTURES / "routing.json").read_text())
    jobs = list(jobs_for(tools, cases, panels, opts.tools, opts.repeat, opts.arms))
    digest = hashlib.sha256(fixture.encode())
    for module in ("arguments_eval", "execution", "opencode", "simulation"):
        digest.update((HERE / (module + ".py")).read_bytes())
    if opts.planner:
        digest.update((HERE / "approved-inputs.ts").read_bytes())
    for item in jobs:
        digest.update(json.dumps(item, sort_keys=True).encode())
    models = [MODELS[m] for m in opts.models]
    digest.update(json.dumps([models, sys.version_info[:2]]).encode())
    mark = digest.hexdigest()
    count = len(models) * len(jobs)
    if not 0 <= opts.skip < count or ((opts.skip or opts.fingerprint) and opts.fingerprint != mark):
        parser.error("Check schedule and completed prefix")
    cli = shutil.which("opencode") or str(Path.home() / ".opencode/bin/opencode")
    if not opts.plan and (sys.platform != "darwin" or not Path(cli).is_file()):
        parser.error("Requires macOS sandbox-exec and installed OpenCode")
    print(json.dumps(dict(jobs=count, fingerprint=mark, tools=opts.tools, models=opts.models,
                          repeat=opts.repeat, arms=opts.arms, confirm=opts.confirm, planner=opts.planner)), flush=True)
    if opts.plan:
        return
    failed = False
    for j, (job, definitions) in enumerate(jobs):
        for pos, model in enumerate(opts.models):
            index = j * len(models) + pos + 1
            if index <= opts.skip:
                continue
            for attempt in range(1, 4):
                result = trial(job, definitions, MODELS[model], cli, evaluate=grade)
                print(json.dumps(dict(index=index, model=model, attempt=attempt, example=job["example"],
                                      repeat=job["repeat"], **result)), flush=True)
                if not can_retry(result):
                    break
                if attempt == 3:
                    raise SystemExit("Provider unavailable")
                time.sleep(5 * attempt)
            failed |= not result["passed"] or result["cumulative"] is None
    sys.exit(int(failed))


if __name__ == "__main__":
    main()
