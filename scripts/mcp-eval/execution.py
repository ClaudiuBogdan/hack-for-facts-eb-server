"""Opt-in bilingual execution checks against synthetic projections."""
import argparse
import hashlib
import json
import shutil
import sys
import time
from pathlib import Path

from metadata import catalog
from opencode import HERE, MODELS, can_retry, trial
from routing import FIXTURES

FORMAT = {
    "ro": "Răspunde pe o linie cu valoarea cerută (fără unitate), răspunsul la a doua întrebare (DA, NU sau NECUNOSCUT dacă datele nu permit o concluzie), apoi sourceId. Separă cele trei câmpuri cu |.",
    "en": "Return one line with the requested value (without unit), the answer to the second question (YES, NO or UNKNOWN if the data are inconclusive), then sourceId. Separate the three fields with |.",
}


GUIDE = {
    "ro": "Indexul simulat cere o potrivire exactă. Păstrează termenii de căutare așa cum apar. Omite filtrele, sortarea și paginarea opționale dacă nu sunt cerute.",
    "en": "The simulated index requires an exact match. Preserve the search terms as written. Omit optional filters, sorting and pagination unless requested.",
}


def assess(job, answer, calls, status):
    name = job["id"]
    source = job["context"]["records"][name]["value"]["sourceId"]
    evidence = (name, source)
    selected = any(n == name for n, _ in calls)
    retrieved = any(tuple(c) == evidence for c in calls)
    fields = [x.strip() for x in answer.strip().split("|")]
    valid = len(fields) == 3 and "\n" not in answer.strip()
    fact = valid and fields[0].casefold() == job["fact"].casefold()
    terms = {"ro": ("NU", "DA", "NECUNOSCUT"), "en": ("NO", "YES", "UNKNOWN")}
    expected = terms[job["language"]][2 if job["confirmed"] is None else job["confirmed"]]
    judgment = valid and fields[1].upper() == expected
    citation = valid and retrieved and fields[2] == source
    tests = [(status == "finished", status), (len(calls) <= 4, "over_budget"),
             (selected, "operation"), (retrieved, "input_or_retrieval"),
             (valid, "format"), (citation, "citation"), (fact, "fact"), (judgment, "interpretation")]
    return dict(outcome=next((why for ok, why in tests if not ok), "pass"), selected=selected,
                firstEvidence=bool(calls and tuple(calls[0]) == evidence), evidence=retrieved,
                cited=citation, fact=retrieved and fact, interpretation=retrieved and judgment, formatted=valid)


def default_positions(schema, args):
    result = {}
    for key, value in (("page", 1), ("offset", 0)):
        prop = schema.get("properties", {}).get(key)
        if (key not in schema.get("required", []) and key not in args and isinstance(prop, dict)
                and prop.get("type") in ("integer", "number")
                and prop.get("default", value) == value
                and prop.get("minimum", value) <= value <= prop.get("maximum", value)
                and prop.get("exclusiveMinimum", value - 1) < value < prop.get("exclusiveMaximum", value + 1)
                and value in prop.get("enum", [value])):
            result[key] = value
    return result


def schedule(tools, cases, panels, names, guided=False, supplied=False):
    jobs = []
    for name in names:
        case = cases[name]
        panel, = [p for p in panels.values() if name in p["questions"]]
        allowed = set(panel["questions"]) | set(panel["neighbors"])
        definitions = [t for t in tools if t["name"] in allowed]
        if len(definitions) != len(allowed):
            raise ValueError("Catalog changed")
        ref = "EV" + hashlib.sha256(name.encode()).hexdigest()[:8].upper()
        record = {"args": case["args"], "value": {"sourceId": ref, "item": case["record"]}}
        schema = next(t for t in definitions if t["name"] == name).get("inputSchema", {})
        defaults = default_positions(schema, case["args"])
        for lang in FORMAT:
            question = case[lang] + "\n"
            if guided:
                question += GUIDE[lang] + "\n"
            if supplied:
                label = "Parametri verificați" if lang == "ro" else "Verified arguments"
                question += label + " " + json.dumps(case["args"], ensure_ascii=False) + "\n"
            job = dict(id=name, language=lang, arm="execution", names=sorted(allowed),
                       question=question + FORMAT[lang], fact=case["fact"],
                       confirmed=case["confirmed"], context=dict(records={name: record}, aliases={}, semantic=True, pageDefaults=defaults))
            jobs.append((job, definitions))
    return jobs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", choices=MODELS, required=True)
    parser.add_argument("--tools", nargs="+")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--guided", action="store_true")
    mode.add_argument("--supplied-input", action="store_true")
    parser.add_argument("--plan", action="store_true")
    parser.add_argument("--skip", type=int, default=0)
    parser.add_argument("--fingerprint")
    args = parser.parse_args()
    cases = json.loads((FIXTURES / "execution.json").read_text())
    panels = json.loads((FIXTURES / "routing.json").read_text())
    names = args.tools or list(cases)
    if len(set(names)) != len(names) or not set(names) <= cases.keys():
        parser.error("Choose distinct registered cases")
    jobs = schedule(catalog()["tools"], cases, panels, names, args.guided, args.supplied_input)
    model = MODELS[args.model]
    digest = hashlib.sha256(json.dumps([jobs, sys.version_info[:2]], sort_keys=True).encode())
    for module in ("execution", "opencode", "simulation", "metadata", "routing"):
        digest.update((HERE / (module + ".py")).read_bytes())
    fingerprint = digest.hexdigest()
    if not 0 <= args.skip < len(jobs) or ((args.skip or args.fingerprint is not None)
                                         and args.fingerprint != fingerprint):
        parser.error("Verify completed prefix and schedule")
    cli = shutil.which("opencode") or str(Path.home() / ".opencode/bin/opencode")
    if not args.plan and (sys.platform != "darwin" or not Path(cli).is_file()):
        parser.error("Requires macOS sandbox-exec and installed OpenCode")
    print(json.dumps(dict(jobs=len(jobs), tools=names, guided=args.guided, supplied=args.supplied_input,
                          model=model, fingerprint=fingerprint)), flush=True)
    if args.plan:
        return
    failed = False
    for i, (job, definitions) in enumerate(jobs, 1):
        if i <= args.skip:
            continue
        for attempt in range(1, 4):
            result = trial(job, definitions, model, cli, evaluate=assess)
            print(json.dumps(dict(index=i, attempt=attempt, **result)), flush=True)
            if not can_retry(result):
                break
            if attempt < 3:
                time.sleep(5 * attempt)
        if can_retry(result):
            raise SystemExit("Provider unavailable after bounded attempts")
        failed |= not result["passed"] or result["cumulative"] is None
    sys.exit(int(failed))


if __name__ == "__main__":
    main()
