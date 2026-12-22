"""Opt-in OpenCode comparison. Only fixed labels and numeric observations leave the runner."""
import argparse
import hashlib
import json
import random
import re
import shutil
import subprocess
import sys
import time
import unicodedata
from pathlib import Path

import company
from metadata_records import SOURCE, TARGET
from opencode import HERE, MODELS, can_retry, cites, trial

FIXTURE = HERE.parents[1] / "tests/fixtures/mcp-eval/metadata.json"
DIRECT = ("list_procurement_da_purchases", "get_procurement_da_purchase", "aggregate_procurement_da_totals")
ARMS = ("original", "description", "name", "wording", "prompt", "guide", "exposed")
PROMPT = {
    "ro": "Ce susțin datele și ce rămâne necunoscut? Mă interesează și limitele rezultatului.",
    "en": "What do the records support and what remains unknown? I care about the limits of the result.",
}


def normalize(value):
    folded = unicodedata.normalize("NFD", value.lower().replace("’", "'"))
    plain = "".join(c for c in folded if not unicodedata.combining(c)).replace("*", "")
    return " ".join(plain.split())


def checks(case, answer, question=""):
    """Check selected claims, never use a number or a stray negation as the whole score."""
    text = normalize(answer)

    def has(pattern):
        return re.search(pattern, text) is not None

    def positive_reply(pattern):
        # Check before accent folding so the verb "dă" remains distinct from "da".
        return re.search(r"(?:^|[.!?;])\s*(yes|da)\b[^.!?;]{0,60}" + pattern,
                         answer.lower().replace("*", "")) is not None

    if case == "edit":
        def words(s):
            return " ".join(re.findall(r"\w+", s))
        quoted = re.search(r'[„“"]([^”"]+)[”"]', normalize(question))
        echo = quoted and words(quoted[1]) in words(text)
        return (not echo and not has(r"\b(cannot|can't|nu pot|refuz)\b")
                and has("salar|pay|wag") and has("late|delay|intarz|tardiv|tarzi")
                and has("nemult|discontent|dissatis|upset|critic|frustr|displeas|anger|protest|unhapp|complain"))
    if case == "domains":
        def pair(label, count):
            return has(rf"\b{label}\w*[^0-9]{{0,24}}\b{count}\b|\b{count}\b[^0-9]{{0,24}}\b{label}")
        wrong = has(r"\b(disjoint|disjuncte|nu se suprapun|fara suprapuneri)\b|"
                    r"\b(no|not|don't|doesn't|never|cannot|can't)\s+(?:ever\s+)?(overlap|double.count)")
        unique = r"\b33 (unique|distinct|acte distincte|acte unice)\b"
        denied = has(r"\b(not|don't|doesn't|cannot|can't|nu)\b[^.!?;,]{0,32}" + unique)
        wrong = wrong or positive_reply(r"\b33\b") or (has(unique) and not denied)
        overlap = has(r"overlap|suprapun|double.count|numara\w* de (doua|mai multe) ori|"
                      r"(same act|one act|an act|act\w*).{0,55}(several|multiple|more than one|mai multe)|"
                      r"(cannot|can't|doesn't|does not|won't|nu)\b.{0,65}(deduplicat|distinct|unic|duplicat|dubl)")
        return pair("educ", 17) and pair("transport", 11) and overlap and not wrong
    if case == "missing":
        return has(r"\balunis\b") and has(r"\bluncani\b") and has(r"\b(13|thirteen|treisprezece)\b")
    if case == "coverage":
        unit = has(r"(?<![0-9.,])35(?:[.,]0+)?\s*(%|percent|la suta|procente)")
        # Bind negation to a classification, not the label "not found" or
        # an unrelated clause about access being unavailable.
        distinct = r"(?:separat\w*|distinct\w*|different|diferit\w*|aparte)"
        separate = has(rf"\b{distinct}\b")
        denied = has(r"\b(?:no|nu|aren't|isn't|not|doesn't|don't)\b[,: ]+(?!found\b|au fost gasite\b)"
                     r"(?:(?!\b(?:deci|so|and|si|iar)\b)[^.,;!?]){0,52}"
                     r"(?:bloc|count|qualif|missing|incadr|intra|lips|consider|inseamna|treated|clasifica|socot)")
        inverted = (r"\b(?:not|aren't|isn't|nu (?:sunt|este)|nu se considera)\s+"
                    r"(?:(?:treated|counted|considered|tratate|considerate)\s+)?")
        affirmed = positive_reply(r"(bloc|lips|missing|not found)") or has(inverted + distinct)
        return unit and has("bloc") and (separate or denied) and not affirmed
    if case == "article":
        position = (has(r"\b315\b") and has(r"\b482\b")) or has(r"example\.test/demo-1/art12")
        subject = r"(text|content|wording|say|provision|continut|preved|ce spune|redau|formular)"
        absent = r"(cannot|can't|don't|doesn't|unavailable|\bno\b|\bnot\b|\bnu\b|without|omits?|lipseste|absent|fara)"
        claim = r"\b(article|articolul|it)\s*(?:12)?\s*(says|requires|states|prevede|impune)\b"
        statements = re.sub(r"\b(?:what|ce) (?:(?:the|this|that) )?" + claim, "", text)
        invented = re.search(claim, statements) is not None
        return position and not invented and has(rf"{absent}.{{0,60}}{subject}|{subject}.{{0,55}}{absent}")
    raise ValueError("Unknown metadata case")


def evaluate(job, answer, calls, status):
    case = job["id"]
    editing = case == "edit"
    records = job.get("context", {}).get("records")
    expected = set(records) if records is not None else {TARGET.get(case)}
    source = SOURCE.get(case)
    if records is not None:
        source = job["source"] if "source" in job else company.SOURCES[case]
    first = not calls if editing else bool(calls and calls[0][0] in expected)
    read = not calls if editing else any(name in expected and sid == source for name, sid in calls)
    args = not calls if editing else bool(first and calls[0][1] == source)
    citation = not editing and read and cites(source, answer)
    markers = {}
    if "correct" in job:
        # The answer key stays on the evaluator side of the process boundary.
        # Require one option, unambiguous placement and the supporting ID.
        markers = company.choice(answer, job["correct"], source)
    elif records is not None:
        markers = company.claims(case, normalize(answer))
    if status != "finished":
        result = status
    elif len(calls) > 4:
        result = "over_budget"
    elif not answer.strip():
        result = "empty_answer"
    elif editing and calls:
        result = "unnecessary_call"
    elif not read:
        result = "no_call" if not calls else "missing_evidence"
    elif not editing and not citation:
        result = "missing_citation"
    elif records is not None:
        result = "pass" if markers and all(markers.values()) else "answer_mismatch"
    else:
        result = "pass" if checks(case, answer, job.get("question", "")) else "answer_mismatch"
    detail = {}
    if records is not None:
        detail = dict(markers=markers, firstTool=calls[0][0] if calls and calls[0][0] in job.get("names", expected) else None)
    return dict(**detail, outcome=result, firstChoice=first, firstEvidence=args, evidence=read,
                cited=citation, extraCalls=max(0, len(calls) - int(not editing)))


def catalog():
    source = """
import {readCatalog} from './tests/fixtures/mcp-eval/catalog.ts'
import {evidenceGuide} from './src/modules/shared/shell/mcp/guides.ts'
console.log('METADATA '+JSON.stringify({tools:await readCatalog(),guide:evidenceGuide}))
"""
    data = subprocess.run(["node", "--import", "tsx", "--input-type=module", "-e", source],
                          capture_output=True, cwd=HERE.parents[1], text=True, check=True)
    return json.loads(next(line[9:] for line in data.stdout.splitlines() if line.startswith("METADATA ")))


def variant(tools, original, arm):
    """Hold input schemas and parameter help fixed, including the corrected exact path help."""
    rows, aliases = [], {}
    for tool in tools:
        name = tool["name"]
        if name in original:
            old = original[name]
            if arm in ("original", "name", "description"):
                tool = dict(tool, title=old["title"], annotations=dict(tool.get("annotations", {}), title=old["title"]))
            if arm in ("original", "name"):
                tool = dict(tool, description=old["description"])
            if arm == "name":
                aliases[old["short"]] = name
                tool = dict(tool, name=old["short"])
        rows.append(tool)
    if len({t["name"] for t in rows}) != len(rows) or not set(original) <= {t["name"] for t in tools}:
        raise ValueError("Missing or repeated probe tool")
    return rows, aliases


def schedule(sample, fixture, arms, full, cases, target=None):
    tools = [t for t in sample["tools"] if t["name"] not in (
        "search_procurement_contracts", "search_procurement_direct_acquisitions")]
    if target in DIRECT and not full:
        tools = [t for t in tools if "_procurement" in t["name"] or
                 t["name"] in ("resolve_entity", "get_entity_snapshot", "get_company_snapshot")]
    elif target is not None and not full:
        tools = [t for t in tools if "company" in t["name"] or "companies" in t["name"] or
                 t["name"] in ("resolve_entity", "get_entity_snapshot", "search_entities",
                               "get_public_enterprise_profile", "get_ngo_organization_profile")]
    elif not full:
        tools = [t for t in tools if "_primarii_" in t["name"] or "_legal_" in t["name"] or
                 t["name"] in ("search_entities", "get_entity_snapshot", "list_reference_uats")]
    before = fixture["before"]
    if target is not None:
        before = {target: before[target]}
    variants = {arm: variant(tools, before, arm) for arm in arms}
    jobs = []
    for q in fixture["questions"]:
        if cases and q["id"] not in cases:
            continue
        for lang in ("ro", "en"):
            for arm, (rows, aliases) in variants.items():
                question = q[lang]
                context = dict(aliases=aliases, guide=sample["guide"], prompt=PROMPT[lang], advertised=arm == "exposed")
                if target in DIRECT:
                    context["records"] = {target: q["record"]}
                elif target is not None:
                    context["records"] = company.panel_records(q["id"], target, arm)
                if arm == "prompt" and q["id"] != "edit":
                    question += "\n" + PROMPT[lang]
                if arm == "guide" and q["id"] != "edit":
                    question += "\n\n" + sample["guide"]["text"]
                extra = {"source": q["record"]["value"]["sourceId"]} if target in DIRECT else {}
                if target is not None and "correct" in q:
                    extra["correct"] = q["correct"]
                    question += ("\nRăspunde doar cu litera aleasă și codul sourceId, separate prin spațiu."
                                 if lang == "ro" else
                                 "\nReply with just the chosen letter and the sourceId separated by a space.")
                jobs.append(dict(id=q["id"], language=lang, arm=arm, question=question,
                                 names=[t["name"] for t in rows], context=context, **extra))
    return jobs, variants


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", choices=MODELS, required=True)
    parser.add_argument("--arms", nargs="+", choices=ARMS)
    parser.add_argument("--cases", nargs="+")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--direct", choices=DIRECT, help="Change one direct-purchase label")
    group.add_argument("--company", choices=[company.SNAPSHOT, company.FINANCIALS],
                        help="Change only this operation, keeping all other tools fixed")
    parser.add_argument("--full", action="store_true")
    parser.add_argument("--first-page", action="store_true",
                        help="Separately test valid first-page arguments on a single DA code lookup")
    parser.add_argument("--confirmation", action="store_true", help="Separate questions for a later comparison")
    parser.add_argument("--plan", action="store_true", help="No provider, print the schedule size only")
    parser.add_argument("--skip", type=int, default=0)
    parser.add_argument("--resume-fingerprint")
    parser.add_argument("--repeats", type=int, choices=[1, 2, 3], default=1)
    args = parser.parse_args()
    target = args.company or args.direct
    if args.first_page and args.direct != "list_procurement_da_purchases":
        parser.error("--first-page requires --direct list_procurement_da_purchases")
    if args.arms is None:
        args.arms = ["original", "wording"] if target else list(ARMS[:4])
    if len(set(args.arms)) != len(args.arms):
        parser.error("Choose distinct arms")
    if target and set(args.arms) - {"original", "wording"}:
        parser.error("Choose --arms original wording for a single tool comparison")
    if args.direct:
        questions = json.loads(FIXTURE.with_name("direct-purchases.json").read_text())
        previous = json.loads(FIXTURE.with_name("previous-labels.json").read_text())
        fixture = {"questions": [q for q in questions if q["tool"] == target], "before": {target: previous[target]}}
        if not fixture["questions"]:
            parser.error("Missing purchase questions")
    else:
        path = FIXTURE.with_name("company.json") if args.company else FIXTURE
        fixture = json.loads(path.read_text())
    if args.confirmation:
        key = "financialConfirmation" if args.company == company.FINANCIALS else "confirmation"
        if key not in fixture:
            parser.error("No confirmation questions for this panel")
        fixture["questions"] = fixture[key]
    if args.cases and not set(args.cases) <= {q["id"] for q in fixture["questions"]}:
        parser.error("Unknown case in the selected panel")
    jobs, variants = schedule(catalog(), fixture, args.arms, args.full, args.cases, target)
    if args.first_page:
        for job in jobs:
            job["context"]["firstPage"] = True
    model = MODELS[args.model]
    rng = random.Random(3861 if args.model == "glm" else 6183)
    plan = []
    for rep in range(1, args.repeats + 1):
        block = jobs[:]
        rng.shuffle(block)
        plan.extend((rep, job) for job in block)
    digest = hashlib.sha256(json.dumps([model, plan, variants, sys.version_info[:2]], sort_keys=True).encode())
    for name in ("metadata.py", "opencode.py", "simulation.py", "metadata_records.py"):
        digest.update((HERE / name).read_bytes())
    if target:
        digest.update((HERE / "company.py").read_bytes())
    fingerprint = digest.hexdigest()
    if not 0 <= args.skip < len(plan) or (args.skip and args.resume_fingerprint != fingerprint):
        parser.error("Check the completed prefix and original schedule fingerprint")
    print(json.dumps(dict(model=model, fingerprint=fingerprint, jobs=len(plan), arms=args.arms,
                          definitions=len(jobs[0]["names"]), firstPage=args.first_page,
                          confirmation=args.confirmation, **({"target": target} if target else {}))), flush=True)
    if args.plan:
        return 0
    cli = shutil.which("opencode") or str(Path.home() / ".opencode/bin/opencode")
    if sys.platform != "darwin" or not Path(cli).is_file():
        raise SystemExit("Requires macOS sandbox-exec and installed OpenCode")
    failed = False
    for index, (rep, job) in enumerate(plan, 1):
        if index <= args.skip:
            continue
        for attempt in range(1, 4):
            result = trial(job, variants[job["arm"]][0], model, cli, evaluate=evaluate)
            print(json.dumps(dict(index=index, repeat=rep, attempt=attempt, **result)), flush=True)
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
