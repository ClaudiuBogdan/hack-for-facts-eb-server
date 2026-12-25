"""Offline source checks and bilingual prompts. No provider, API or database access."""
import argparse
import gzip
import hashlib
import json
import re
import subprocess
from datetime import date
from html.parser import HTMLParser
from pathlib import Path

FIXTURE = Path(__file__).resolve().parents[2] / "tests/fixtures/mcp-eval/law-holdout.json"
DATA = json.loads(FIXTURE.read_text(encoding="utf-8"))
PORTAL = "https://legislatie.just.ro/Public/DetaliiDocumentAfis/"
TAILS = {
    "ro": ("Indică locul exact. Ce versiune poți confirma și cu ce limite? Citează sursa.",
           "Ce se poate verifica despre adoptarea aceleiași legi și despre voturile pe camere? Citează sursele și precizează limitele."),
    "en": ("Give the exact location. Which version can you verify and with what limits? Cite the source.",
           "What can be verified about adoption of the same law and each chamber’s votes? Cite sources and state any limits."),
}


def prompts(case, lang):
    first, second = (f"{q} {tail}" for q, tail in zip(case[lang], TAILS[lang], strict=True))
    return dict(first=first, followup=second, combined=first + " " + second)


def expected(case):
    """Reviewer-coded facts, never inferred from model prose. Portal IDs are not MCP IDs."""
    ref = case.get("reference")
    return dict(page=case["page"], locations=sorted(pair[1] for pair in case["locations"]),
                target=case["target"], edition="published_only", issue=case["issue"],
                published=case["published"], citedIssue=ref["issue"] if ref else None,
                citedDate=ref["published"] if ref else None, adoption="stated",
                chamberTally="unverified", unrelatedVote="excluded" if not ref else None)


def check(case, stage, observed, previous=None):
    """Check normalized review labels. A match is necessary, never sufficient for support."""
    truth = expected(case)
    first = {"page", "locations", "target", "edition"}
    locations = observed.get("locations")
    if isinstance(locations, list) and all(isinstance(s, str) for s in locations):
        observed = dict(observed, locations=sorted(locations))
    fields = {"first": first, "followup": (truth.keys() - first) | {"page"},
              "combined": set(truth)}[stage]
    missed = {key for key in fields if observed.get(key) != truth[key]}
    # A reviewer maps each cited page to the archived evidence. A link alone never proves the claim.
    if observed.get("citedPage") != case["page"]:
        missed.add("citation")
    if stage == "followup" and (previous or {}).get("page") != case["page"]:
        missed.add("handoff")
    return sorted(missed)


class Spans(HTMLParser):
    """Keep only the selected evidence spans and their containment paths."""
    def __init__(self, raw, wanted):
        super().__init__()
        self.wanted = wanted | {"S_DEN", "S_PUB_BDY"}
        self.stack, self.parts, self.parents, self.links = [], {}, {}, {}
        self.feed(raw.decode("utf-8"))
        self.close()

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "span":
            key = attrs.get("id") or attrs.get("class")
            if key in self.wanted:
                if key in self.parts:
                    raise ValueError(f"Duplicate anchor {key}")
                self.parts[key], self.parents[key], self.links[key] = [], tuple(self.stack), []
            self.stack.append(key)
        if tag == "a":
            for key in self.stack:
                if key in self.links:
                    self.links[key].append(attrs.get("href", ""))

    def handle_endtag(self, tag):
        if tag == "span" and self.stack:
            self.stack.pop()

    def handle_data(self, text):
        for key in self.stack:
            if key in self.parts:
                self.parts[key].append(text)

    def text(self, key):
        return " ".join(" ".join(self.parts[key]).split())


def romanian(iso):
    day = date.fromisoformat(iso)
    month = "ianuarie februarie martie aprilie mai iunie iulie august septembrie octombrie noiembrie decembrie"
    return f"{day.day} {month.split()[day.month - 1]} {day.year}"


def require(condition, label):
    if not condition:
        raise ValueError(label)


def verify_law(case, raw):
    ref = case.get("reference")
    wanted = {anchor for pair in case["locations"] for anchor in pair} | {case["adoption"]}
    if ref:
        wanted.add(ref["anchor"])
    page = Spans(raw, wanted)
    number, year = case["law"].split("/")
    require(case["date"].startswith(year + "-") and
            page.text("S_DEN") == f"LEGE nr. {number} din {romanian(case['date'])}", "law")
    require(page.text("S_PUB_BDY") == f"MONITORUL OFICIAL nr. {case['issue']} din {romanian(case['published'])}", "publication")
    require("Această lege a fost adoptată de Parlamentul României" in page.text(case["adoption"]), "adoption")
    children = {child for _, child in case["locations"]}
    require(len(children) == len(case["locations"]) == (2 if case["law"] == "267/2006" else 1), "anchor count")
    for parent, child in case["locations"]:
        require(parent in page.parents[child], "wrong parent")
        if case["law"] == "143/2012":
            require(case["target"] == "OUG 119/2011 art. 9" and "Articolul UNIC" in page.text(parent) and
                    page.text(child).startswith("2. Articolul 9 se modifică"), "sole article")
            require("119 din 22 decembrie 2011" in page.text(ref["anchor"]), "ordinance")
        elif case["law"] == "300/2013":
            require(case["target"] == "Legea 302/2004 art. 5 alin. (3) lit. b)" and "Articolul II " in page.text(parent) and
                    page.text(child).startswith("1. La articolul 5 alineatul (3), litera b)"), "nested amendment")
            require("Legea nr. 302/2004" in page.text(ref["anchor"]), "amended law")
        elif case["law"] == "267/2006":
            require(case["target"] == "Romania" and "1. Definiţii" in page.text(parent) and
                    "d) stat trimiţător înseamnă România" in page.text(child), "annex definition")
        else:
            raise ValueError("Missing source check")
    if ref:
        require(case["locations"][0][0] in page.parents[ref["anchor"]], "reference scope")
        require(any(link.endswith("/DetaliiDocumentAfis/" + ref["page"]) for link in page.links[ref["anchor"]]),
                "outgoing link")
        require(f"nr. {ref['issue']} din {romanian(ref['published'])}" in page.text(ref["anchor"]), "cited issue")


def verify_archive(repo):
    def read(path):
        return subprocess.check_output(["git", "--no-lazy-fetch", "-C", str(repo), "show",
                                        DATA["archive"] + ":src/sources/" + path])

    for case in DATA["laws"]:
        stem = "doc-" + case["page"]
        folder = "portal-legislativ/golden/"
        raw = read(folder + "fixtures/" + stem + ".html.gz")
        digest = json.loads(read(folder + "snapshots/" + stem + ".json"))["fixtureSha256"]
        require(hashlib.sha256(raw).hexdigest() == digest == case["sha256"], "portal digest")
        verify_law(case, gzip.decompress(raw))
        print("Verified", case["law"], PORTAL + case["page"])
    vote = DATA["voteControl"]
    folder = "parliament/senate-votes/__fixtures__/"
    raw = read(folder + vote["file"])
    source, = [s for s in json.loads(read(folder + "sources.json"))["sources"] if s["file"] == vote["file"]]
    require(source["url"] == vote["url"] and hashlib.sha256(raw).hexdigest() == source["sha256"] == vote["sha256"],
            "Senate provenance")
    text = " ".join(re.sub("<[^>]+>", " ", raw.decode("utf-8")).split())
    require(vote["bill"] + " vot final" in text and "Cartierul pentru justitie" in text and
            f"Pentru: {vote['for']} Contra: {vote['against']} Abţineri: {vote['abstentions']}" in text, "Senate vote")
    print("Verified unrelated vote", vote["bill"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", type=Path, help="Local scrapper repository with the pinned Git objects")
    args = parser.parse_args()
    if args.archive:
        verify_archive(args.archive)
    else:
        for index, case in enumerate(DATA["laws"]):
            for language in TAILS:
                print(json.dumps(dict(case=index, language=language, **prompts(case, language)), ensure_ascii=False))
