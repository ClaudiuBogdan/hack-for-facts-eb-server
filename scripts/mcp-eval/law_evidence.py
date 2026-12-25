"""Opt-in law pilot. Offline tests exercise the same dispatcher as the model trial."""
import argparse
import hashlib
import json
import re
import shutil
from pathlib import Path

from opencode import MODELS, trial

PLAN = json.loads((Path(__file__).resolve().parents[2] /
                   "tests/fixtures/mcp-eval/law-stages.json").read_text())
NAMES = [name for name, _ in PLAN["article"] + PLAN["followup"]]
ACT, SEARCH, NODE, REFERENCES, PUBLICATION, LINEAGE = NAMES
ARTICLE = ("locator", "references")
FOLLOWUP = ("publication", "vote")
FACETS = {"combined": ARTICLE + FOLLOWUP, "article": ARTICLE,
          "citation": FOLLOWUP, "identifier": FOLLOWUP}


def question(arm, language):
    combined, article, followup = PLAN["questions"][0][language]
    if arm in ("combined", "article"):
        return combined if arm == "combined" else article
    citation = PLAN["citation"] if language == "ro" else "Law No. 57/2091"
    if arm == "identifier":
        citation += " (ID verificat 991057)" if language == "ro" else " (verified ID 991057)"
    return citation + ". " + followup


def signals(arm, answer, calls):
    """Report support opportunities, never certify prose or infer a missing fact."""
    # This panel returns percent-encoded paths. Strip trailing Markdown delimiters only.
    urls = {s.rstrip(".,;:!?`*})") for s in re.findall(r"https?://[^\s<>\]\"'”“„’»|]+", answer)}
    url_digests = {hashlib.sha256(url.encode()).hexdigest() for url in urls}
    pending = set()
    retries = recoveries = 0
    links = {}
    for name, event in calls:
        code = event["code"]
        if code == "budget":
            continue
        if name in pending:
            retries += 1
        if code not in ("ok", "empty"):
            pending.add(name)
            continue
        if name in pending:
            recoveries += 1
            pending.remove(name)
        if code == "empty":
            continue
        facet = {REFERENCES: "references", PUBLICATION: "publication", LINEAGE: "vote"}.get(name)
        if (name == NODE and event.get("paragraph")) or (name == SEARCH and event.get("body")):
            facet = "locator"
        if facet:
            link = event.get("voteLink" if facet == "vote" else "link")
            options = links.setdefault(facet, set())
            if link:
                options.add(hashlib.sha256(link.encode()).hexdigest())
            if facet == "locator" and name == SEARCH and event.get("searchLinkSha256"):
                options.add(event["searchLinkSha256"])
    states = {}
    for facet in FACETS[arm]:
        if facet not in links:
            states[facet] = "unretrieved"
        elif not links[facet]:
            states[facet] = "unlinked"
        else:
            states[facet] = "cited" if url_digests & links[facet] else "uncited"
    return dict(sources=states, retries=retries, recoveries=recoveries,
                fixtureGaps=sum(event["code"] == "unmodeled" for _, event in calls),
                blocked=sum(event["code"] == "budget" for _, event in calls))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run", required=True, choices=MODELS, help="One provider session. Keep output private.")
    parser.add_argument("--panel", choices=("law-evidence", "law-control", "law-paths"), default="law-evidence",
                        help="Original fixture, expanded fixture or same expanded fixture with path descriptions")
    parser.add_argument("language", choices=("ro", "en"))
    parser.add_argument("arm", choices=FACETS)
    args = parser.parse_args()
    job = dict(id=args.arm, names=NAMES, arm=args.arm, language=args.language,
               question=question(args.arm, args.language), timeoutSeconds=140,
               context={"memberTrial": args.panel})
    from members import review
    cli = shutil.which("opencode") or str(Path.home() / ".opencode/bin/opencode")
    row = trial(job, [], MODELS[args.run], cli, evaluate=review)
    del row["passed"]
    row.update(signals(args.arm, row["answer"], row["trace"]))
    print(json.dumps(dict(row, model=MODELS[args.run], panel=args.panel), ensure_ascii=False))


if __name__ == "__main__":
    main()
