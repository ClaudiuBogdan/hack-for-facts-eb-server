"""Offline amendment comparison. Provider runs are separate and opt-in."""
import argparse
import hashlib
import json
import re
from pathlib import Path
from statistics import median

from law_evidence import ACT
from law_holdout import FIXTURE, require
from law_pilot import MODELS, amendment_question, panel_jobs
from law_review import url_set

ARMS = ("base", "candidate")
LABELS = ("unit", "changes", "acts", "rest")
CARDS = [r["exact"] for r in json.loads(FIXTURE.with_name("year-search.json").read_text())]
CARDS += json.loads(FIXTURE.with_name("amendments.json").read_text())
RECORDS = {f'{c["actNumber"]}/{c["actYear"]}': c for c in CARDS}
ACTS_REQUESTED = {"52/2003", "300/2013"}


def plan(panel):
    """Alternate the first revision by law, language and model."""
    jobs = panel_jobs(panel)
    laws = list(dict.fromkeys(law for law, _, _ in jobs))
    for slot, (law, lang, model) in enumerate(jobs):
        first = (laws.index(law) + (lang == "en") + list(MODELS).index(model)) % 2
        for arm in (first, 1-first):
            yield ARMS[arm], slot


def citation_ok(answer, url, portal, *other_sources):
    """Check direct URLs and Markdown targets. A URL used as a label is not a destination."""
    depth = 0
    outside = []
    for char in answer:
        if char == "[":
            depth += 1
        elif char == "]" and depth:
            depth -= 1
        outside.append(" " if depth else char)
    return url in url_set("".join(outside)) and url_set(answer) <= {url, portal, *other_sources}


def evidence(law, arm, turn):
    card = RECORDS[law]
    url = "https://transparenta.eu/legislation/acts/" + card["actId"]
    calls = turn["calls"]
    retrieved = False
    for name, event in calls:
        if name != ACT or event["code"] != "ok" or event.get("ids") != [card["actId"]]:
            continue
        require(event.get("unitShown") is (arm == "candidate"), "Wrong response revision")
        require(type(event.get("references")) is int and
                event["references"] == card["version"]["amendedAfterPublication"], "Reference count mismatch")
        retrieved |= event.get("link") == url
    blocked = any(e["code"] in ("gap", "budget") for _, e in calls) or len(calls) > 2
    finished = turn["status"] == "finished"
    return dict(covered=finished and retrieved and not blocked, retrieved=retrieved,
                blocked=blocked, finished=finished,
                linked=retrieved and citation_ok(turn["answer"], url, card["version"]["sourceUrl"]),
                calls=len(calls), retries=turn["retries"], bytes=sum(e["bytes"] for _, e in calls),
                first=turn["usage"]["first"], peak=turn["usage"]["peak"], cumulative=turn["usage"]["cumulative"])


def read(directory, panel):
    bundles = {}
    rows = []
    for slot, job in enumerate(panel_jobs(panel)):
        for arm in ARMS:
            file = directory / arm / f"{panel}-{slot:02}.json"
            record = json.loads(file.read_text())
            require(tuple(record[k] for k in ("law", "lang", "model")) == job, "Schedule mismatch")
            digest = record["bundle"]
            require(re.fullmatch("[0-9a-f]{64}", digest) is not None, "Invalid trial bundle")
            require(bundles.setdefault(arm, digest) == digest, "Mixed trial bundles")
            turn, = record["turns"]
            law, lang, model = job
            key = hashlib.sha256(json.dumps([slot, digest, turn]).encode()).hexdigest()[:12]
            rows.append(dict(key=key, arm=arm, law=law, lang=lang, model=model,
                             answer=turn["answer"], **evidence(law, arm, turn)))
    require(len(set(bundles.values())) == 2, "Same trial bundle on both sides")
    require(len({r["key"] for r in rows}) == len(rows), "Duplicate review key")
    return rows


def packets(rows):
    for r in sorted(rows, key=lambda x: x["key"]):
        if r["covered"]:
            yield dict(key=r["key"], question=amendment_question(r["law"], r["lang"]),
                       evidence=RECORDS[r["law"]], answer=r["answer"])


def score(rows, grades):
    require(set(grades) == {r["key"] for r in rows if r["covered"]}, "Missing or stale grades")
    scored = []
    # read() yields adjacent base and candidate records for each slot.
    for i, row in enumerate(rows):
        if not row["covered"]:
            continue
        grade = grades[row["key"]]
        required = {"unit", "changes", "rest"}
        if row["law"] in ACTS_REQUESTED:
            required.add("acts")
        zero = RECORDS[row["law"]]["version"]["amendedAfterPublication"] == 0
        if zero:
            required.add("zeroWindow")
        require(required <= set(grade) <= required | {"acts"} and all(type(v) is bool for v in grade.values()),
                "Invalid grade")
        qualified = row["linked"] and grade["changes"] and grade["rest"] and (
            "acts" not in required or grade["acts"])
        full = qualified and grade["unit"]
        # Secondary sensitivity only. Never change the primary grade.
        relaxed = full or (qualified and grade.get("zeroWindow", False))
        partner = rows[i + 1 if i % 2 == 0 else i - 1]
        scored.append(dict(**row, **grade, full=full, relaxed=relaxed, paired=partner["covered"]))
    return scored


def totals(rows):
    requested = [r for r in rows if r["law"] in ACTS_REQUESTED]
    metrics = dict(actsRequested=len(requested), acts=sum(r["acts"] for r in requested) if requested else None)
    for key in ("unit", "changes", "rest", "full", "relaxed", "linked", "calls", "retries", "bytes", "cumulative", "peak"):
        values = [r[key] for r in rows]
        metrics[key] = None if not values or None in values else (median(values) if key == "peak" else sum(values))
    return dict(pairs=len(rows), **metrics)


def report(rows, grades):
    scored = score(rows, grades)
    for arm in ARMS:
        attempted = [r for r in rows if r["arm"] == arm]
        other = [r for r in rows if r["arm"] != arm]
        # A tools/list handshake alone cannot prove the model received the tool.
        no_calls = [dict(law=r["law"], lang=r["lang"], model=r["model"], first=r["first"],
                         otherFirst=p["first"], otherCalls=p["calls"])
                    for r, p in zip(attempted, other, strict=True) if r["calls"] == 0]
        covered = [r for r in scored if r["arm"] == arm]
        matched = [r for r in covered if r["paired"]]
        slices = {}
        for field in ("law", "lang", "model"):
            slices[field] = {value: totals([r for r in matched if r[field] == value])
                             for value in sorted({r[field] for r in attempted})}
        zero = [r for r in matched if RECORDS[r["law"]]["version"]["amendedAfterPublication"] == 0]
        slices["zeroByLanguage"] = {lang: totals([r for r in zero if r["lang"] == lang])
                                    for lang in ("ro", "en")}
        yield dict(arm=arm, attempts=len(attempted), finished=sum(r["finished"] for r in attempted),
                   retrieved=sum(r["retrieved"] for r in attempted), blocked=sum(r["blocked"] for r in attempted),
                   noCallInputs=no_calls, covered=len(covered), supported=sum(r["full"] for r in covered),
                   paired=totals(matched), slices=slices)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--panel", choices=("amendments", "amendment-holdout"), required=True)
    mode = cli.add_mutually_exclusive_group(required=True)
    mode.add_argument("--plan", action="store_true")
    mode.add_argument("--runs", type=Path)
    cli.add_argument("--labels", type=Path)
    args = cli.parse_args()
    if args.plan:
        for arm, slot in plan(args.panel):
            print(arm, slot)
    else:
        rows = read(args.runs, args.panel)
        if args.labels is None:
            for packet in packets(rows):
                print(json.dumps(packet, ensure_ascii=False))
        else:
            for summary in report(rows, json.loads(args.labels.read_text())):
                print(json.dumps(summary))
