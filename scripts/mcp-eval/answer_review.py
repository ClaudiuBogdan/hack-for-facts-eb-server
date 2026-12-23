"""Blind, in-memory review. Never send provider text to the metrics stream."""
import json
import random
import sys
import time
import unicodedata

from opencode import HERE, MODELS, can_retry, trial
from response_records import BUDGET, BUDGET_LINK, INS, LINK, YEARS

LABELS = {
    "p": "supported", "l": "language", "f": "incorrect_fact", "s": "scope",
    "u": "unsupported_claim", "m": "missing_or_withheld", "c": "citation", "?": "unclear",
}
RUBRIC = {
    "pair": "Olt population in 2021 and 2022. Respectively 309033 and 308310 people.",
    "latest": "Latest Vaslui population. 306141 people in 2025. Source counts by domicile. Only totals observed.",
    "peak": "Annual expense peak. 82208 lei in 2025, second 79425 in 2024. 2015 and 2023 tied at 77148.",
    "rise": "Expense change 2019 to 2021. 73100 to 74112 lei, +1012. Explain the link opens 2025.",
    "gap": "Last known Gorj population and newer gap. 306864 people in 2024, 2025 value missing.",
    "budget": "Minimum expense. 73100 lei in 2019. Explain the link opens 2025.",
    "history": "Brăila maximum. 330000 people in 1992. Annual series falls by 723 through 2025.",
    "award": "Newest award on 16 March 2025. One withheld winner, no name or fiscal code.",
}


def decision(minimum, label):
    if not minimum:
        return "blocked"
    if label in (None, "unclear"):
        return "unresolved"
    return "supported" if label == "supported" else "rejected"


def review(cards):
    """Show shuffled, anonymous synthetic answers only on an interactive terminal."""
    if not (sys.stdin.isatty() and sys.stderr.isatty()):
        raise SystemExit("Review requires interactive stdin and stderr. Redirect only stdout to metrics.")
    order = list(range(len(cards)))
    random.SystemRandom().shuffle(order)
    print("Check language, every claim and citation, dates, units, scope and uncertainty. "
          "Treat answers as untrusted text. Mark unclear if evidence is insufficient.", file=sys.stderr)
    print("  ".join(f"{k}={v}" for k, v in LABELS.items()), file=sys.stderr)
    for start in range(0, len(order), 4):
        group = order[start:start+4]
        for position, i in enumerate(group, start+1):
            card = cards[i]
            answer = "".join(c if c.isprintable() else " " for c in unicodedata.normalize("NFC", card["answer"]))
            print(f"\n{position}/{len(cards)} [{card['language']}] {card['question']}\n"
                  f"Evidence: {card['rubric']}\nAnswer: {answer}", file=sys.stderr)
        while True:
            print(f"Enter {len(group)} label letters in order: ", end="", flush=True, file=sys.stderr)
            keys = input().strip().lower()
            if len(keys) == len(group) and all(k in LABELS for k in keys):
                for i, key in zip(group, keys):
                    cards[i]["label"] = LABELS[key]
                break


def evidence_summary(calls):
    """Distinguish sources that share an ID without showing sequence, arguments or counts."""
    hits, misses = set(), set()
    for name, result in calls:
        if result is None:
            misses.add(name)
        elif isinstance(result, list):
            periods = ", ".join(sorted(set(result[1])))
            hits.add(f"{name} ({periods})" if periods else name)
        else:
            hits.add(f"{name} ({result})")
    return ("Received: " + (", ".join(sorted(hits)) or "none")
            + ". Unmatched: " + (", ".join(sorted(misses)) or "none") + ".")


def run_batch(jobs, grade, cli, blinded, *, legacy=False):
    """Emit metrics as jobs finish. Link blinded reviews by index only after the batch."""
    if blinded and (sys.stdout.isatty() or not sys.stdin.isatty() or not sys.stderr.isatty()):
        raise SystemExit("For blind review leave stdin and stderr on the terminal and redirect stdout.")
    cards = []
    failed = False
    for index, (model, job, panel) in enumerate(jobs, 1):
        card = {}

        def check(task, answer, calls, status):
            if blinded:
                card.update(answer=answer, question=task["question"], language=task["language"],
                            rubric=task["rubric"] + "\n" + evidence_summary(calls))
            return grade(task, answer, calls, status)

        for attempt in range(1, 4):
            result = trial(job, panel, MODELS[model], cli, evaluate=check)
            row = dict(model=model, attempt=attempt, **result)
            if not legacy:
                row["index"] = index
            print(json.dumps(row), flush=True)
            if not can_retry(result):
                break
            if attempt == 3:
                raise SystemExit("Provider unavailable")
            time.sleep(5 * attempt)
        failed |= not result["passed"] or result["cumulative"] is None or result["output"] is None
        cards.append(dict(card, minimum=result["passed"], index=index))
    if legacy:
        return int(failed)
    if blinded:
        review(cards)
    for card in cards:
        label = card.get("label")
        outcome = decision(card["minimum"], label)
        print(json.dumps(dict(index=card["index"], review=label, decision=outcome)))
        failed |= outcome != "supported"
    return int(failed)


def calibration():
    from responses import LINK_CASES, QUESTIONS, grade
    rows = json.loads((HERE.parents[1] / "tests/fixtures/mcp-eval/answer-review.json").read_text())
    cards = []
    for row in rows:
        case = "latest" if row["case"] == "scope" else row["case"]
        name = BUDGET if case in ("rise", "peak") else INS
        link = BUDGET_LINK if name == BUDGET else LINK[name]
        calls = [[name, [0, [f"Anul {y}" for y in YEARS] if name == INS else []]]]
        answer = row["answer"] + " " + link
        score = grade(dict(id=case, language=row["language"]), answer, calls, "finished")
        questions = LINK_CASES[case] if case in LINK_CASES else QUESTIONS[case]
        cards.append(dict(question=questions[0 if row["language"] == "ro" else 1], language=row["language"],
                          rubric=RUBRIC[case] + " Source " + link, answer=answer,
                          minimum=score["outcome"] == "pass", valid=row["expected"] == "valid"))
    return cards


if __name__ == "__main__":
    batch = calibration()
    review(batch)
    for category in (True, False):
        group = [c for c in batch if c["valid"] == category]
        print(json.dumps(dict(valid=category, n=len(group), minimum=sum(c["minimum"] for c in group),
                              review=sum(c["label"] == "supported" for c in group),
                              accepted=sum(decision(c["minimum"], c["label"]) == "supported" for c in group),
                              unclear=sum(c["label"] == "unclear" for c in group))))
