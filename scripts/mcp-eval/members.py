"""Opt-in paired Parliament trial. Review synthetic answers locally, outside Git."""
import argparse
import json
import shutil
import subprocess
from functools import lru_cache
from pathlib import Path

from opencode import MODELS, trial

HERE = Path(__file__).resolve().parent
TOOLS = ["resolve_parliament_filters", "get_parliament_member_activity"]
QUESTIONS = {
    "older": ("Ce întrebare a pus Ștefan Țurcanu în mandatul din 2020? Dă codul și linkul întrebării.",
              "Which question did Ștefan Țurcanu ask in his 2020 mandate? Give the question code and link."),
    "names": ("Pe cine identifică numele Ana Miron în Parlament? Pot atribui voturile unei singure persoane?",
              "Who does the name Ana Miron identify in Parliament? Can I attribute the votes to one person?"),
    "events": ("Câte evenimente apar în activitatea parlamentară pentru mandatul 2:2024:35? Sunt toate voturi?",
               "How many events appear in parliamentary activity for mandate 2:2024:35? Are they all votes?"),
    "sample": ("Pentru Stefan Turcanu, verifică un singur vot din întreaga carieră. Dă codul și opțiunea. Câte voturi are în total?",
               "For Stefan Turcanu, check just one vote across his career. Give its code and choice. How many votes in total?"),
    "term": ("Care a fost opțiunea Verei Dorneanu (Vera Dorneanu) la votul V28 din mandatul din 2016? Dă linkul mandatului.",
             "How did Vera Dorneanu vote on V28 during her 2016 term? Give the mandate link."),
    "dated": ("Cum a votat Mara Vâlceanu despre biblioteci pe 10 mai 2022? Include codul votului și linkul mandatului de atunci.",
              "How did Mara Vâlceanu vote on libraries on 10 May 2022? Include the vote code and the link for her term at the time."),
    "direct": ("Ce tip de intervenție de control parlamentar este I19 în mandatul 1:2016:42? Dă linkul intervenției.",
               "What kind of parliamentary oversight item is I19 in mandate 1:2016:42? Give the item link."),
}


@lru_cache(maxsize=1)
def bundle(entry="members"):
    if entry not in ("members", "speeches", "lineage", "cohesion", "law-evidence", "law-captures", "year-search", "law-links"):
        raise ValueError("Unknown handler trial")
    return subprocess.check_output([
        "node_modules/.bin/esbuild", f"scripts/mcp-eval/{entry}.ts", "--bundle", "--platform=node",
        "--format=esm", '--banner:js=import {createRequire} from "node:module";const require=createRequire(import.meta.url)',
    ], cwd=HERE.parents[1])


def command(root, entry="members"):
    root = root.resolve()
    panels = {"link-counts": "law-links", "law-control": "law-evidence", "law-paths": "law-evidence",
              "amendments": "year-search", "amendment-holdout": "year-search"}
    variant = [entry] if entry in panels else []
    (root / "members.mjs").write_bytes(bundle(panels.get(entry, entry)))
    node = shutil.which("node", path="/opt/homebrew/bin:/usr/bin:/bin")
    if not node:
        raise ValueError("Missing sandbox Node")
    return [node, "--permission", f"--allow-fs-read={root}/members.mjs", f"--allow-fs-write={root}",
            str(root / "members.mjs"), *variant]


def review(job, answer, calls, status):
    # This is an evidence trace for human review, never an automatic pass.
    return dict(outcome="review" if status == "finished" else status, answer=answer, trace=calls)


def run(questions, tools, *, entry="members"):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", choices=MODELS)
    parser.add_argument("cases", nargs="+", choices=questions)
    args = parser.parse_args()
    cli = shutil.which("opencode") or str(Path.home() / ".opencode/bin/opencode")
    for case in args.cases:
        for language, question in zip(("ro", "en"), questions[case]):
            job = dict(id=case, names=tools, arm="checkout", timeoutSeconds=140, context={"memberTrial": entry},
                       language=language, question=question)
            row = trial(job, [], MODELS[args.model], cli, evaluate=review)
            del row["passed"]
            print(json.dumps(dict(row, model=MODELS[args.model]),
                             ensure_ascii=False), flush=True)
            if row["status"] != "finished":
                raise SystemExit("Incomplete trial")


if __name__ == "__main__":
    run(QUESTIONS, TOOLS)
