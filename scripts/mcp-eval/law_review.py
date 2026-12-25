"""Model-masked answer packets and paired metrics for private law_pilot.py results."""
import argparse
import hashlib
import json
import re
from pathlib import Path
from urllib.parse import quote

from law_evidence import ACT, LINEAGE
from law_holdout import FIXTURE, require
from law_pilot import schedule

CAPTURES = json.loads(FIXTURE.with_name("law-captures.json").read_text())
LABELS = ("publication", "edition", "files", "votes", "citations")


def url_set(text):
    return {s.rstrip(".,;:!?*})") for s in re.findall(r"https?://[^\s<>\]\"'”„’»|`]+", text)}


def summarize(record):
    turns = record["turns"]
    row, = [r for r in CAPTURES if r["card"]["displayCitation"].endswith(" " + record["law"])]
    aid = row["card"]["actId"]
    act = "https://transparenta.eu/legislation/acts/" + aid
    bills = {b[k] for b in row["bills"] for k in ("senateDetailUrl", "cdepProjectUrl") if b[k]}
    vote_urls = {"https://transparenta.eu/parlament/voturi/" +
                 ("senat/" if v["chamber"] == "senat" else "camera/") + quote(v["voteKey"], safe="")
                 for v in row["votes"]}
    calls = [call for turn in turns for call in turn["calls"]]
    hits = {name for name, e in calls if e["code"] == "ok" and e.get("id") == aid}
    early = any(name == ACT and e["code"] == "ok" and e.get("id") == aid for name, e in turns[0]["calls"])
    first, last = url_set(turns[0]["answer"]), url_set(turns[-1]["answer"])
    vote_seen = any(name == LINEAGE and e.get("id") == aid and e.get("votes") == len(vote_urls)
                    for name, e in calls)
    flags = dict(card=early, lineage=LINEAGE in hits, voteEvidence=vote_seen,
                 editionLink=early and bool(first & {act, row["provenance"]["sourceUrl"]}),
                 fileLink=LINEAGE in hits and bool(last & bills),
                 voteLink=vote_seen and (not vote_urls or vote_urls <= last))
    complete = len(turns) == 1 + int(record["split"]) and all(t["status"] == "finished" for t in turns)
    gap = any(e["code"] == "gap" for _, e in calls)
    usage = {}
    for key in ("peak", "cumulative", "output"):
        values = [t["usage"][key] for t in turns]
        usage[key] = None if None in values else (max(values) if key == "peak" else sum(values))
    times = [t["elapsedMs"] for t in turns]
    return dict(**flags, complete=complete, gap=gap, attempts=len(calls),
                calls=sum(e["code"] != "budget" for _, e in calls),
                blocked=sum(e["code"] == "budget" for _, e in calls),
                retries=sum(t["retries"] for t in turns), elapsedMs=None if None in times else sum(times),
                **usage)


def read(directory):
    seen = set()
    for i, job in enumerate(schedule()):
        file = directory / f"case-{i:02}.json"
        if not file.exists() or file.stat().st_size == 0:
            yield f"absent-{i}", None, []
            continue
        r = json.loads(file.read_text())
        require(tuple(r[k] for k in ("law", "lang", "model", "split")) == job, "Schedule mismatch")
        seen.add(r["bundle"])
        require(len(seen) == 1, "Mixed trial bundles")
        answers = [t["answer"] for t in r["turns"]]
        key = hashlib.sha256(json.dumps([i, answers]).encode()).hexdigest()[:10]
        yield key, r, answers


def report(directory, labels):
    pairs = list(read(directory))
    require(len({k for k, _, _ in pairs}) == 24, "Duplicate review key")
    if labels is None:
        for key, r, answers in sorted(pairs):
            if r and all(t["status"] == "finished" for t in r["turns"]):
                print(json.dumps(dict(key=key, law=r["law"], answer="\n\n".join(answers)), ensure_ascii=False))
        return
    grades = json.loads(labels.read_text())
    for i in range(0, 24, 2):
        metrics = [summarize(r) if r else dict(complete=False, gap=False) for _, r, _ in pairs[i:i+2]]
        eligible = all(m["complete"] and not m["gap"] for m in metrics)
        for index, ((key, r, _), m) in enumerate(zip(pairs[i:i+2], metrics, strict=True), i):
            if not eligible and (not m["complete"] or key not in grades):
                print(json.dumps(dict(key=key, index=index, **m, eligible=False, supported=None)))
                continue
            grade = grades[key]
            require(set(grade) == set(LABELS) and all(type(x) is bool for x in grade.values()), "Review labels")
            supported = all(grade.values()) and all(m[k] for k in ("card","lineage","voteEvidence","editionLink","fileLink","voteLink"))
            print(json.dumps(dict(key=key, index=index, model=r["model"], lang=r["lang"],
                                  split=r["split"], **m, **grade, eligible=eligible,
                                  supported=supported if eligible else None)))


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("directory", type=Path)
    cli.add_argument("--labels", type=Path)
    args = cli.parse_args()
    report(args.directory, args.labels)
