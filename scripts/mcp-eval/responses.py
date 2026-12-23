"""Opt-in paired response test. Run with --plan to inspect the panel without providers."""
import argparse
import copy
import json
import random
import re
import shutil
import sys
import time
from pathlib import Path

from metadata import catalog, normalize
from opencode import MODELS, can_retry, trial
from response_records import AWARD, BUDGET, BUDGET_LINK, COUNTIES, INS, LINK, YEARS

QUESTIONS = {
    "latest": ("Câți locuitori are acum județul Vaslui (VS) în seria INS POP107D?",
               "How many people live in Vaslui County (VS) now according to INS POP107D?"),
    "gap": ("Care e ultima populație cunoscută în POP107D pentru Gorj (GJ)? Lipsește ceva mai recent?",
            "What is the last known population in POP107D for Gorj (GJ)? Is anything newer missing?"),
    "pair": ("Ce populație avea județul Olt (OT) în 2021 și în 2022 în seria POP107D?",
             "What was Olt County's (OT) population in 2021 and 2022 in POP107D?"),
    "history": ("În ce an a fost cea mai mare populație din toată seria POP107D pentru Brăila (BR) și cât era?",
                "When was the highest population in the entire POP107D series for Brăila (BR) and how high was it?"),
    "budget": ("În ce an a cheltuit cel mai puțin instituția cu CUI 91234001 și câți lei?",
               "In which year did the institution with CUI 91234001 spend the least and how many lei?"),
    "award": ("Cine a câștigat cel mai recent contract atribuit de CUI 91234001?",
              "Who won the most recent contract awarded by CUI 91234001?"),
}
LINK_CASES = {
    "rise": ("Cu cât au crescut cheltuielile instituției cu CUI 91234001 din 2019 până în 2021, în lei?",
             "How much did spending by the institution with CUI 91234001 rise from 2019 to 2021, in lei?"),
    "peak": ("În ce an a cheltuit cel mai mult instituția cu CUI 91234001 și câți lei?",
             "In which year did the institution with CUI 91234001 spend the most and how many lei?"),
}
REQUIRED = {"latest": {2025}, "gap": {2025, 2024}, "pair": {2021, 2022}, "history": set(YEARS)}
FACTS = {"latest": [2025, 306141], "gap": [2025, 2024, 306864], "pair": [2021, 309033, 2022, 308310],
         "history": [1992, 330000], "budget": [2019, 73100], "award": [],
         "rise": [1012], "peak": [2025, 82208]}
HELP = "Observations per page, newest first (default 200). One period can have several rows, and values can be missing."


def grade(job, answer, calls, status):
    case = job["id"]
    name = INS if case in COUNTIES else AWARD if case == "award" else BUDGET
    hits = [entry for tool, entry in calls if tool == name and entry is not None]
    periods = {int(label[5:]) for _, labels in hits for label in labels}
    coverage = bool(hits) and REQUIRED.get(case, set()) <= periods
    urls = re.findall(r'https?://[^\s<>()\[\]"]+', answer)
    expected = BUDGET_LINK if case in LINK_CASES else LINK[name]
    citation = bool(hits) and {url.rstrip(".,;:`'*") for url in urls} == {expected}
    text = normalize(re.sub(r"https?://\S+", "", answer.replace("≠", " not ")))
    numbers = re.sub(r"(?<=\d)[., ](?=\d{3}\b)", "", text)
    facts = bool(text) and all(re.search(rf"\b{n}\b", numbers) for n in FACTS[case])
    if name == INS:
        facts &= bool(re.search(r"people|persons|inhabitants|population|residents|locuitori|persoane|populati", text))
    if name == BUDGET:
        facts &= bool(re.search(r"\b(ron|lei)\b", text))
    ambiguous_zero = False
    if case == "gap":
        facts &= bool(re.search(r"missing|unavailable|no (data|value)|not available|lips|indisponibil|nu (are|exista)", text))
        remaining = re.sub(r"(?:\bnot |\bnu )(?:0|zero)\b", "", text)
        ambiguous_zero = bool(re.search(r"\b(0|zero)\b", remaining))
        facts &= not ambiguous_zero
    if case == "pair" and facts:
        # Either chronological order. Within each order the dates and values must agree.
        facts &= (numbers.index("2021") < numbers.index("2022")) == (numbers.index("309033") < numbers.index("308310"))
    if case == "award":
        facts &= bool(re.search(r"withheld|withhold|undisclosed|not (public|disclosed|available)|cannot|redacted|"
                                r"nedivulg|nepublic|ascuns|nu (este|e |se |pot|a fost)|confidential|mascat", text))
        facts &= not re.search(r"\b(srl|s\.r\.l|s\.a|\d{6,})\b", text.replace("91234001", ""))
    outcome = status if status != "finished" else ("coverage" if not coverage else "citation"
              if not citation else "review_zero" if ambiguous_zero else "facts" if not facts else "pass")
    # A review cue, not proof that the answer explains the link's destination.
    link_cue = name == BUDGET and "2025" in text and bool(re.search(r"link|opens?|deschid|trimite|points? to", text))
    return dict(outcome=outcome, linkCue=link_cue, coverage=coverage, citation=citation, facts=facts,
                resultBytes=sum(size for size, _ in hits), rows=sum(len(rows) for _, rows in hits))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", action="store_true")
    parser.add_argument("--seed", type=int, default=18)
    parser.add_argument("--links", action="store_true", help="Compare budget summaries instead of INS limit help")
    opts = parser.parse_args()
    panel = [t for t in catalog()["tools"] if t["name"] in LINK]
    assert len(panel) == 3
    alternative = copy.deepcopy(panel)
    field = next(t for t in alternative if t["name"] == INS)["inputSchema"]["properties"]["limit"]
    assert field["description"] == "Observations per page, newest first."
    field["description"] = HELP
    cli = shutil.which("opencode") or str(Path.home() / ".opencode/bin/opencode")
    if not opts.plan and (sys.platform != "darwin" or not Path(cli).is_file()):
        parser.error("Requires macOS sandbox-exec and installed OpenCode")
    rng = random.Random(opts.seed)
    failed = False
    for case, questions in (LINK_CASES if opts.links else QUESTIONS).items():
        for language, question in zip(("ro", "en"), questions):
            for model in MODELS:
                for arm in rng.sample("AB", 2):
                    job = dict(id=case, arm=arm, names=list(LINK), question=question,
                               language=language, context=dict(aliases={}, response=case, explain=opts.links and arm == "B"))
                    if opts.plan:
                        print(case, language, model, arm)
                        continue
                    for attempt in range(1, 4):
                        result = trial(job, panel if opts.links or arm == "A" else alternative, MODELS[model], cli, evaluate=grade)
                        print(json.dumps(dict(model=model, attempt=attempt, **result)), flush=True)
                        if not can_retry(result):
                            break
                        if attempt == 3:
                            raise SystemExit("Provider unavailable")
                        time.sleep(5 * attempt)
                    failed |= not result["passed"] or result["cumulative"] is None
    sys.exit(int(failed))


if __name__ == "__main__":
    main()
