"""Offline evaluation of card and link lookups. Keep --packets output outside Git."""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
from statistics import median

from amendments import RECORDS, citation_ok
from law_evidence import ACT, REFERENCES
from law_holdout import require
from law_links import ARMS, PAGES, question, schedule
from members import bundle

MEASURED = "0c768fa1f49c1dc86cdaa66491e7ae08795c5ecbd6ce48d428b172fefa0292d6"
LABELS = ("recordedStatus", "references", "sources", "changes", "language", "other")


def evidence(law, arm, turn):
    card = RECORDS[law]
    key = card["actId"]
    edges = PAGES[key]
    url = "https://transparenta.eu/legislation/acts/" + key
    links_url = url + ("#act-references-in-heading" if edges else "")
    target = Counter(r["sourceActId"] for r in edges)
    card_seen = incoming = links_seen = False
    singles = {}
    for name, e in turn["calls"]:
        if e["code"] != "ok":
            continue
        if name == ACT and e.get("id") == key and e.get("link") == url:
            require(type(e.get("references")) is int and e["references"] == len(edges), "Wrong card count")
            card_seen = True
        if name != REFERENCES or not e.get("incoming") or e.get("link") not in {url, links_url}:
            continue
        sources = e.get("sources")
        require(isinstance(sources, list), "Missing source IDs")
        if arm == "link-counts":
            require(type(e.get("shown")) is int and e["shown"] == len(set(sources) - {None}),
                    "Page count differs from identified sources")
            if "unidentified" in e:
                require(type(e["unidentified"]) is int and e["unidentified"] == sources.count(None),
                        "Wrong unidentified reference count")
        else:
            require("shown" not in e and "unidentified" not in e, "Unexpected page count")
        incoming = True
        require(e["link"] == (url + "#act-references-in-heading" if sources else url),
                "Reference URL does not match the page")
        if not e["complete"]:
            continue
        if e["both"] and e["link"] == links_url:
            require(Counter(sources) == target, "Wrong complete page")
            links_seen = True
        elif e.get("single") in ("modifica", "completeaza"):
            relation = e["single"]
            require(Counter(sources) == Counter(r["sourceActId"] for r in edges if r["relation"] == relation),
                    "Wrong relation page")
            singles[relation] = sources
    # Distinct IDs can overlap across filters. Never add two per-page distinct counts.
    split = len(singles) == 2 and not links_seen
    if split:
        union = {i for page in singles.values() for i in page if i is not None}
        require(union == set(target) - {None}, "Split source IDs do not cover the union")
        links_seen = True
    calls = turn["calls"]
    gap = any(e["code"] == "gap" for _, e in calls)
    budget = len(calls) > 4 or any(e["code"] == "budget" for _, e in calls)
    attempted = turn["status"] == "finished" and bool(calls) and not budget
    eligible = attempted and not gap and not split
    # Keep recovery analysis separate from the predeclared gap-free comparison.
    reviewable = eligible or (attempted and card_seen and links_seen)
    portal = card["version"]["sourceUrl"]
    cited = (card_seen and links_seen and citation_ok(turn["answer"], url, links_url, portal)
             and citation_ok(turn["answer"], links_url, url, portal))
    return dict(eligible=eligible, split=split, reviewable=reviewable, budget=budget, card=card_seen, incoming=incoming, links=links_seen,
                both=card_seen and links_seen, cited=cited, gap=gap, calls=len(calls),
                retries=turn["retries"], bytes=sum(e["bytes"] for _, e in calls),
                **{k: turn["usage"][k] for k in ("first", "peak", "cumulative", "output")})


def read(directory, *, original=False):
    rows = []
    bundles = set()
    for i, job in enumerate(schedule()):
        record = json.loads((directory / f"{i:02}.json").read_text())
        require(tuple(record[k] for k in ("model", "law", "lang", "arm")) == job, "Schedule mismatch")
        bundles.add(record["bundle"])
        model, law, lang, arm = job
        key = hashlib.sha256(json.dumps([i, record]).encode()).hexdigest()[:12]
        turn = record["turn"]
        rows.append(dict(key=key, model=model, law=law, lang=lang, arm=arm, answer=turn["answer"],
                         status=turn["status"], **evidence(law, arm, turn)))
    expected = MEASURED if original else hashlib.sha256(bundle("law-links")).hexdigest()
    require(bundles == {expected},
            "Run with the same handler bundle that produced the records")
    require(len(rows) == len({r["key"] for r in rows}), "Duplicate review keys")
    return rows


def packets(rows):
    for r in sorted(rows, key=lambda x: x["key"]):
        if not r["reviewable"]:
            continue
        card = RECORDS[r["law"]]
        ids = {e["sourceActId"] for e in PAGES[card["actId"]]} - {None}
        yield dict(key=r["key"], question=question(r["law"], r["lang"]), answer=r["answer"],
                   card=card if r["card"] else None, distinct=len(ids) if r["links"] else None)


def score(rows, labels):
    require(set(labels) == {r["key"] for r in rows if r["reviewable"]}, "Missing or stale labels")
    for i, row in enumerate(rows):
        if not row["reviewable"]:
            continue
        grade = labels[row["key"]]
        require(set(grade) == set(LABELS) and all(type(v) is bool for v in grade.values()), "Invalid grade")
        peer = rows[i ^ 1]
        yield dict(**row, **grade, full=row["cited"] and all(grade.values()),
                   paired=row["eligible"] and peer["eligible"],
                   bothPaired=row["both"] and peer["both"] and peer["reviewable"]
                   and not row["split"] and not peer["split"])


def totals(group):
    result = {"n": len(group)}
    for k in (*LABELS, "card", "links", "both", "cited", "full", "calls", "retries", "bytes",
              "peak", "cumulative", "output"):
        values = [r[k] for r in group]
        result[k] = None if not values or None in values else (median(values) if k == "peak" else sum(values))
    return result


def report(rows, labels):
    scored = list(score(rows, labels))
    for arm in ARMS:
        attempted = [r for r in rows if r["arm"] == arm]
        reviewed = [r for r in scored if r["arm"] == arm]
        matched = [r for r in reviewed if r["paired"]]
        recovered = [r for r in reviewed if r["bothPaired"]]
        def slices(group):
            return {k: {v: totals([r for r in group if r[k] == v])
                        for v in sorted({r[k] for r in attempted})} for k in ("model", "law", "lang")}
        other = [r for r in rows if r["arm"] != arm]
        no_calls = [dict(model=r["model"], lang=r["lang"], law=r["law"], first=r["first"],
                         otherFirst=p["first"], otherCalls=p["calls"])
                    for r, p in zip(attempted, other, strict=True) if r["calls"] == 0]
        yield dict(arm=arm, attempts=len(attempted), finished=sum(r["status"] == "finished" for r in attempted),
                   gaps=sum(r["gap"] for r in attempted), noCall=sum(r["calls"] == 0 for r in attempted),
                   budget=sum(r["budget"] for r in attempted), reviewed=len(reviewed),
                   supported=sum(r["full"] for r in reviewed), paired=totals(matched),
                   bothIncludingGaps=totals(recovered), noCallInputs=no_calls,
                   splitOnly=sum(r["split"] for r in attempted),
                   slices=slices(matched), recoveredSlices=slices(recovered))


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("directory", type=Path)
    mode = cli.add_mutually_exclusive_group(required=True)
    mode.add_argument("--packets", action="store_true")
    mode.add_argument("--labels", type=Path)
    cli.add_argument("--original-traces", action="store_true", help="Require the measured December 2026 bundle")
    args = cli.parse_args()
    rows = read(args.directory, original=args.original_traces)
    for result in packets(rows) if args.packets else report(rows, json.loads(args.labels.read_text())):
        print(json.dumps(result, ensure_ascii=False))
