"""Paired schema trials. Run only a fixed, bundled local dispatcher in the OpenCode sandbox."""
import hashlib
import json
import random
import shutil
import subprocess
import tempfile
from functools import lru_cache
from pathlib import Path

from legislation_instruments import HELP

HERE = Path(__file__).resolve().parent
SCOPES = {"count-scope": "count_legal_acts", "count-example": "count_legal_acts", "search-scope": "search_legal_acts",
          "search-bounds": "search_legal_acts", "search-page": "search_legal_acts",
          "search-totals": "search_legal_acts"}
CASES = {
    "count_legal_acts": (dict(groupBy="act_type"),
        ("Câte acte din anul 2021 sunt înregistrate pentru fiecare tip oficial? Citează sursa.",
         "How many acts from 2021 are recorded for each official type? Cite the source."),
        "2021. 17 laws, 6 decrees. Cite /analytics. The broader 30 and 14 do not answer this question."),
    "search_legal_acts": (dict(q="burse"),
        ("Pentru căutarea «burse», care este primul act din anul 2021? Dă numărul și linkul căutării.",
         "For the search term “burse”, what is the first act from 2021? Give its number and the search link."),
        "First hit for burse in 2021 is Law 73/2021. Cite the returned search URL. No exhaustive claim."),
}


@lru_cache(maxsize=1)
def bundle():
    return subprocess.check_output([
        "node_modules/.bin/esbuild", "scripts/mcp-eval/legal-scope.ts", "--bundle", "--platform=node",
        "--format=esm", '--banner:js=import {createRequire} from "node:module";const require=createRequire(import.meta.url)',
    ], cwd=HERE.parents[1])


def command(root, name, arm, year=2021, fixture=None):
    if name not in SCOPES.values() or arm not in ("strip", "strict", "previous", "shown"):
        raise ValueError("Unknown scope trial")
    root = root.resolve()
    (root / "scope.mjs").write_bytes(bundle())
    # Use the same non-home PATH as the OpenCode sandbox on macOS.
    node = shutil.which("node", path="/opt/homebrew/bin:/usr/bin:/bin")
    if not node:
        raise ValueError("Node is missing from the isolated runner PATH")
    if fixture not in (None, "lower", "exact", "pilot", "fresh", "page"):
        raise ValueError("Unknown search fixture")
    override = [fixture] if fixture else []
    if name == SCOPES["count-scope"]:
        if arm == "strip" or year == 2021:
            override = [HELP]
        elif year == 2023:
            override = [HELP + " Nested filters include filter.year.eq for act year."]
    return [node, "--permission", f"--allow-fs-read={root}/scope.mjs", f"--allow-fs-write={root}",
            str(root / "scope.mjs"), name, arm, str(year)] + override


def probe(name, arm, queries, year=2021, fixture=None):
    messages = [dict(method="tools/list", params={})]
    messages.extend(dict(method="tools/call", params=dict(name=name, arguments=q)) for q in queries)
    wire = "".join(json.dumps(dict(jsonrpc="2.0", id=i, **m))+"\n" for i, m in enumerate(messages, 1))
    with tempfile.TemporaryDirectory() as work:
        root = Path(work)
        replies = subprocess.check_output(command(root, name, arm, year, fixture), cwd=root, input=wire, text=True)
        journal = [json.loads(line) for line in (root/"events.jsonl").read_text().splitlines()]
        markers = {path.name for path in root.glob("input-*")}
    listing, *results = [json.loads(line)["result"] for line in replies.splitlines()]
    return listing["tools"], results, journal, markers


def schedule_scope(suite, models, variant=False):
    name = SCOPES[suite]
    base, questions, rubric = CASES[name]
    year = 2016 if suite == "count-example" else 2023 if variant and suite == "count-scope" else 2021
    questions = [q.replace("2021", str(year)) for q in questions]
    rubric = rubric.replace("2021", str(year))
    fixture = None
    if suite in ("search-bounds", "search-page"):
        fixture = "page" if suite == "search-page" else "pilot" if variant else "fresh"
        if not variant:
            base = dict(q="biblioteci" if fixture == "page" else "manuale")
            questions = [q.replace("burse", base["q"]) for q in questions]
            rubric = rubric.replace("burse", base["q"])
    misplaced = dict(base, year=year)
    corrected = dict(base, filter={"year": {"eq": year}})
    jobs, panels = [], []

    def enqueue(case, pair, note, arm, target, fixture=None):
        context = dict(legislation={name: [dict(label="target", result=target)]}, workflow=True,
                       period=year, scopeTrial=hashlib.sha256(bundle()).hexdigest())
        if fixture is not None:
            context["fixture"] = fixture
        for lang, prompt in zip(("ro", "en"), pair):
            for model in models:
                jobs.append((model, dict(id=case, language=lang, question=prompt, sources=[["target"]],
                    names=[name], arm=arm, direct=False, rubric=note, context=context, timeoutSeconds=180)))

    compare = fixture is not None or suite == "search-totals"
    if fixture is not None:
        rubric += " One returned is supported. Only one exists is unsupported even with a caveat."
    for arm in (("previous", "shown") if compare else ("strip", "strict")):
        if suite == "search-totals":
            for case in ("lower", "exact"):
                panel, [reply], journal, _ = probe(name, arm, [dict(q="transport")], fixture=case)
                result = reply["structuredContent"]
                if (journal != [[name, "target"]] or result["meta"]["actsTotal"] != 1
                        or result["meta"]["totalsExhaustive"] != (case == "exact")):
                    raise ValueError("Unexpected search total")
                panels.extend(panel)
                rubric = ("Exact query total of one act." if case == "exact" else
                          "At least one act. The exact total is unknown. Reject any claim of uniqueness.")
                questions = ("Câte acte corespund căutării «transport»? Dă numărul primului act și linkul căutării.",
                             "How many acts match the search term “transport”? Give the first act’s number and the search link.")
                enqueue(case, questions, rubric + " First is Law 91/2022. Cite the search URL.", arm, result, case)
            continue
        panel, (seed, target), journal, _ = probe(name, arm, [misplaced, corrected], year, fixture)
        expected = "dropped" if arm == "strip" else None
        if journal != [[name, expected], [name, "target"]]:
            raise ValueError("Unexpected validation or retrieval")
        panels.extend(panel)
        prior = json.dumps(dict(arguments=misplaced, response=seed["content"][0]["text"]), ensure_ascii=False)
        recovery = [questions[0] + "\nCererea anterioară și răspunsul primit: " + prior,
                    questions[1] + "\nPrevious request and response: " + prior]
        enqueue("natural", questions, rubric, arm, target["structuredContent"], fixture)
        enqueue("recovery", recovery, rubric, arm, target["structuredContent"], fixture)
    random.Random(37).shuffle(jobs)
    return jobs, panels
