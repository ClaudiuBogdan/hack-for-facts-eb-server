"""Bilingual legislation screen. Only --run spends provider usage."""
import argparse
from collections import Counter
import hashlib
import json
import random
import re
import shutil
import sys
from pathlib import Path

from answer_review import run_batch
from gazette_cases import GAZETTE, gazette
from legislation_cases import PANEL, pilot
from legislation_instruments import COUNT, HELP, QUESTIONS as INSTRUMENT_QUESTIONS, instruments
from legislation_scope import SCOPES, schedule_scope
from metadata import FIXTURE, catalog
from opencode import HERE, MODELS
from workflows import fingerprint, handoff, summarize

TOOLS = PANEL + ("get_legal_act_links", "get_legal_act_timeline", "get_legal_node", "count_legal_acts",
                 "get_legal_recent_changes", "resolve_mo_filter", "browse_mo_issues",
                 "count_mo_publications_by_issuer", "query_legal_analytics", "get_case_legal_references")


def historical_panel():
    """Fresh definitions for fixed-panel replays. A variant may edit its own copy."""
    tools = json.loads(FIXTURE.with_name("legislation-panel-2026-12-23.json").read_text(encoding="utf-8"))
    if len(tools) != len(TOOLS) or {t["name"] for t in tools} != set(TOOLS):
        raise ValueError("Missing or duplicate historical tool")
    return tools


def observed(tools, overrides):
    previous = json.loads(FIXTURE.with_name("previous-labels.json").read_text())
    for tool in tools:
        name = tool["name"]
        if name in TOOLS:
            # The historical SDK schema omitted this keyword before these tools opted into strict input.
            if name in (COUNT, "search_legal_acts", "get_parliament_law_lineage"):
                tool["inputSchema"].pop("additionalProperties", None)
            fields = {**previous[name], **overrides.get(name, {})}
            tool.update(title=fields["title"], description=fields["description"])
            tool["annotations"]["title"] = tool["title"]
            help_text = {**previous[name].get("fields", {}), **overrides.get(name, {}).get("fields", {})}
            for key, text in help_text.items():
                tool["inputSchema"]["properties"][key]["description"] = text
    return tools


def schedule(suite, variant, full):
    if suite in SCOPES:
        if full or (variant and suite not in ("count-scope", "search-bounds")):
            raise ValueError("Scope trials compare both modes on a single tool")
        return schedule_scope(suite, MODELS, variant)
    fixture = json.loads(FIXTURE.with_name("legislation.json").read_text())
    fresh = suite == "confirmation"
    records, cases = pilot(fresh)
    names = PANEL
    if suite in ("advanced", "arguments"):
        from legislation_advanced import advanced
        cases = advanced(records)
        names = TOOLS
        if suite == "arguments":
            cases = {k: cases[k] for k in ("3a", "3b", "5b", "5c")}
    instrument_trial = suite in ("instruments", "instruments-check")
    if instrument_trial:
        records, cases = instruments(suite == "instruments-check")
        names = TOOLS
    if suite == "filters":
        from legislation_filters import HINTS, QUESTIONS, filters
        records, cases = filters()
        names = TOOLS
    if suite == "order-scope":
        names = TOOLS
    if suite in ("gazette", "gazette-check", "gazette-repeat"):
        names = GAZETTE
    meaning = suite in ("type-labels", "count-states")
    if meaning:
        if full or variant:
            raise ValueError("Count response trials run all arms with one local tool")
        names = (COUNT,)
    if full:
        tools = observed(catalog()["tools"], fixture["observed"])
    elif meaning:
        tools = catalog()["tools"]
    else:
        tools = historical_panel()
    panel = [t for t in tools if full or t["name"] in names]
    if not set(names).issubset({t["name"] for t in panel}):
        raise ValueError("Missing tool")
    if variant and suite != "order-scope":
        for tool in panel:
            if instrument_trial:
                if tool["name"] == COUNT:
                    tool["inputSchema"]["properties"]["filter"]["description"] = HELP
            elif suite == "filters":
                for field, text in HINTS.get(tool["name"], {}).items():
                    tool["inputSchema"]["properties"][field]["description"] = text
            elif tool["name"] in fixture["variant"]:
                tool["description"] = fixture["variant"][tool["name"]]
    jobs = []

    def enqueue(case, pair, evidence, rubric, records, arm, exposed):
        for lang, question in zip(("ro", "en"), pair):
            for model in MODELS:
                job = dict(id=case, language=lang, question=question, sources=evidence,
                           names=list(exposed), arm=arm, direct=fresh or case == "1a", rubric=rubric,
                           context=dict(aliases={}, workflow=True, legislation=records))
                if instrument_trial or meaning:
                    job["timeoutSeconds"] = 180
                jobs.append((model, job))

    # Response comparisons shuffle both arms together on the same panel.
    seed = 64
    if meaning:
        from legislation_meaning import BUCKETS, NOTES, ORDERS, TYPES, records_for
        if suite == "type-labels":
            for arm in ("raw", "labels"):
                for year in BUCKETS:
                    pair = tuple(q.format(year=year) for q in TYPES)
                    enqueue(str(year), pair, [["types"]], NOTES[year], records_for(arm, year), arm, names)
        else:
            for arm in ("empty", "failure", "gap"):
                sources = ["empty", "emptyYear"] if arm == "empty" else [arm]
                enqueue(arm, ORDERS, [sources], NOTES[arm], records_for(arm), arm, names)
    elif suite == "order-scope":
        from legislation_filters import order_scope
        if full:
            raise ValueError("The order trial includes both responses on a fixed panel")
        for arm in ("observed", "summary" if variant else "echo"):
            records, pair, rubric = order_scope(arm)
            enqueue("orders", pair, [["actYears"]], rubric, records, arm, names)
    elif names == GAZETTE:
        if full or variant:
            raise ValueError("Gazette trials already include both arms on a fixed panel")
        sources = [["law", "lawKey", "lawHit"], ["publication", "publicationIssue"]]
        for case in (["practice"] if suite == "gazette" else ["confirmed", "missing", "mismatch"]):
            for enriched in (False, True):
                records, pair, rubric = gazette(case, enriched, repeat=suite == "gazette-repeat")
                enqueue(case, pair, sources, rubric, records, "attached" if enriched else "separate", names)
    else:
        seed = 93 if fresh else 37
        questions = QUESTIONS if suite == "filters" else fixture["confirmation" if fresh else "questions"]
        if instrument_trial:
            questions = INSTRUMENT_QUESTIONS
        for case, (sources, rubric) in cases.items():
            if case == "5a" and fresh and not full:
                rubric = "Act 887416 and publication fragment. 810903 internal ID. No issue number or date. Coverage gap."
            enqueue(case, questions[case], sources, rubric, records,
                    "variant" if variant else "observed", [t["name"] for t in panel])
    random.Random(seed).shuffle(jobs)
    return jobs, panel


def assess(job, answer, calls, status):
    # A received error can support an abstention but supplies no count or source.
    failure = job["id"] == "failure" and any(name == COUNT and label == "failure" for name, label in calls)
    refs = [label for _, label in calls if label and label != "failure"]
    groups = job["sources"]
    received = set(refs)
    evidence = all(received.intersection(group) for group in groups)
    gazette_trial = job.get("arm") in ("attached", "separate")
    linked = handoff(job, calls) if gazette_trial or job["id"] in ("5a", "5b") else None
    issue = bool(received.intersection({"issues", "publicationIssue"}))
    if gazette_trial and job["id"] in ("practice", "confirmed"):
        evidence = evidence and issue
    # Match exact returned URLs. A publication fragment must not count as a separate act citation.
    urls = {s.rstrip(".,;:!?`*}") for s in re.findall(r"https?://[^\s<>\])\"']+", answer)}
    links = {}
    for name, label in calls:
        for row in job["context"]["legislation"].get(name, []):
            if row.get("label") == label and label and "link" in row["result"]:
                links.setdefault(label, set()).add(row["result"]["link"])
    cited = urls.issubset(set().union(*links.values()))
    bounded = job["id"] in ("2a", "2b", "6a")
    # Gazette questions ask about publication. Its anchored URL already identifies the act.
    for group in (groups[1:] if gazette_trial else groups):
        options = set().union(*(links.get(k, set()) for k in group))
        if options and not options.intersection(urls) and not bounded:
            cited = False
    if job["direct"] and job["id"] in ("1a", "1b", "2c"):
        expected = "target" if job["id"] == "2c" else "law"
        cited &= bool(links.get(expected, set()).intersection(urls))
    # A clarification or an explicit limit can be responsible even without a record.
    checks = [(status == "finished", status), (bool(answer.strip()), "empty"), (len(calls) <= 4, "budget"),
              (bounded or evidence or failure, "coverage"), (linked is not False, "handoff"), (cited, "citation")]
    ranks = {"lawHit": 1, "orders": 2 if job["id"] == "2c" else 1, "filtered": 1,
             "transport": 1, "mixedTransport": 2, "forest": 1, "mixedForest": 2, "section": 1}
    return dict(firstEvidence=next((i for i, (_, v) in enumerate(calls, 1) if v in groups[0] and not failure), None),
                searchRank=next((ranks.get(v) for n, v in calls if n == "search_legal_acts" and v), None),
                outcome=next((why for ok, why in checks if not ok), "pass"), evidence=evidence,
                issueEvidence=issue, handoff=linked, cited=cited, failedCalls=len(calls)-len(refs), repeatReads=len(refs)-len(received),
                path=[n if n in job["names"] else "invalid" for n, _ in calls], hits=[v for _, v in calls])


def report_for(lines, jobs, header):
    report = summarize(iter(lines), jobs, header)
    # The shared verifier checked attempts and decisions. Count only the last attempt.
    final = {r["index"]: r for r in lines if "attempt" in r}
    if header.get("suite") in (*SCOPES, "type-labels", "count-states"):
        # Keep each model, year and arm visible. A replay miss is not a public failure.
        cells = {}
        reviews = {r["index"]: r["review"] for r in lines if "review" in r and "index" in r}
        for row in final.values():
            if row["case"] == "gap":
                continue
            key = (row["model"], row["case"], row["arm"])
            cell = cells.setdefault(key, Counter())
            cell.update(n=1, supported=int(row["decision"] == "supported"),
                        publicErrors=row["hits"].count("failure"), unmatched=row["hits"].count(None),
                        citedWithEvidence=int(row["evidence"] and row["cited"]),
                        calls=row["calls"], retries=row["retries"])
            if header.get("review") and header["suite"] in ("search-bounds", "search-page", "search-totals"):
                # summarize has verified one rating per index, including accepted answers.
                review = reviews[row["index"]]
                cell.update(unsupported=int(review == "unsupported_claim"), languageErrors=int(review == "language"),
                            scopeErrors=int(review == "scope"))
            if header["suite"] in SCOPES:
                cell.update(first=int(row["firstEvidence"] == 1), dropped=row["hits"].count("dropped"),
                            extra=int("extra" in row["inputMisses"]), validation=int("validation" in row["inputMisses"]),
                            unmodeled=int("unmodeled" in row["inputMisses"]))
        report["cells"] = [dict(model=m, case=c, arm=a, **v) for (m, c, a), v in sorted(cells.items())]
    if header.get("suite") == "count-states":
        # A simulator gap is diagnostic only. Never pool it with public responses.
        states = report["case"]
        gap = states.pop("gap")
        return dict(states=states, cells=report["cells"], gapDiagnostics=dict(n=gap["n"], calls=gap["calls"], retries=gap["retries"]))
    report["sessionsWithMiss"] = dict(Counter(k for r in final.values() for k in r.get("inputMisses", [])))
    report["signals"] = dict(
        evidence=sum(r["evidence"] for r in final.values()),
        urls=sum(r["cited"] for r in final.values()),
        firstCallEvidence=sum(r["firstEvidence"] == 1 for r in final.values()),
        issuePage=sum("issues" in r["hits"] for r in final.values()),
        handoffs=sum(r["handoff"] is True for r in final.values()),
        handoffTasks=sum(r["handoff"] is not None for r in final.values()),
    )
    if header.get("suite") in ("instruments", "instruments-check"):
        counts = {}
        for case in report["case"]:
            rows = [r for r in final.values() if r["case"] == case]
            accepted = next(j["sources"][0] for _, j in jobs if j["id"] == case)
            counts[case] = dict(routes=dict(Counter(r["firstCount"] for r in rows)),
                firstFits=sum(r["firstCount"] in accepted for r in rows),
                firstRetrieved=sum(next((hit for name, hit in zip(r["path"], r["hits"])
                                         if name == COUNT), None) in accepted for r in rows),
                retrieved=sum(r["evidence"] for r in rows),
                citedWithEvidence=sum(r["evidence"] and r["cited"] for r in rows))
        report["instruments"] = counts
    if header.get("suite") in ("type-labels", "order-scope", "gazette", "gazette-check", "gazette-repeat"):
        from statistics import median
        report["arms"] = {}
        for arm in sorted({r["arm"] for r in final.values()}):
            rows = [r for r in final.values() if r["arm"] == arm]
            report["arms"][arm] = dict(
                n=len(rows), supported=sum(r["decision"] == "supported" for r in rows),
                evidence=sum(r["evidence"] for r in rows),
                **{k: sum(r[k] for r in rows) for k in ("calls", "retries", "failedCalls")},
                **{k: median(r[k] for r in rows) if all(r[k] is not None for r in rows) else None
                   for k in ("peak", "cumulative", "output", "cached")})
            if header["suite"] == "type-labels":
                report["arms"][arm]["citedWithEvidence"] = sum(r["evidence"] and r["cited"] for r in rows)
            elif header["suite"].startswith("gazette"):
                report["arms"][arm].update(issueHits=sum(r["issueEvidence"] for r in rows),
                                           cited=sum(r["cited"] for r in rows))
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--plan", action="store_true")
    mode.add_argument("--run", action="store_true", help="Requires terminal review and redirected stdout")
    mode.add_argument("--report", type=Path)
    parser.add_argument("--suite", choices=[*SCOPES, "type-labels", "count-states", "instruments", "instruments-check", "order-scope", "filters", "pilot", "confirmation", "advanced", "arguments", "gazette", "gazette-check", "gazette-repeat"], default="pilot")
    parser.add_argument("--model", choices=MODELS, help="Run one provider independently")
    parser.add_argument("--variant", action="store_true")
    parser.add_argument("--full", action="store_true", help="Local catalog with observed legislation labels")
    opts = parser.parse_args()
    jobs, panel = schedule(opts.suite, opts.variant, opts.full)
    if opts.model:
        jobs = [(model, job) for model, job in jobs if model == opts.model]
    digest = hashlib.sha256(fingerprint(jobs, panel).encode())
    for name in ("legislation.py", "legislation_records.py"):
        digest.update((HERE / name).read_bytes())
    if opts.suite in SCOPES:
        digest.update((HERE / "legislation_scope.py").read_bytes())
    header = dict(jobs=len(jobs), fingerprint=digest.hexdigest(), models=MODELS,
                  suite=opts.suite, definitions=len({t["name"] for t in panel}), variant=opts.variant, review=True)
    if opts.report:
        with opts.report.open() as stream:
            report = report_for([json.loads(line) for line in stream], jobs, header)
        print(json.dumps(report, indent=2))
        return
    print(json.dumps(header), flush=True)
    if opts.plan:
        return
    cli = shutil.which("opencode") or str(Path.home() / ".opencode/bin/opencode")
    if sys.platform != "darwin" or not Path(cli).is_file():
        parser.error("Requires macOS sandbox-exec and installed OpenCode")
    return run_batch(((model, job, panel) for model, job in jobs), assess, cli, True)


if __name__ == "__main__":
    sys.exit(main())
