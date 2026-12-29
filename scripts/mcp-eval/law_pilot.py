"""Opt-in paired replay. Provider sessions require approval. Private results stay outside Git."""
import argparse
import hashlib
import json
import os
import re
import signal
import subprocess
import tempfile
import time
from pathlib import Path

from law_holdout import DATA, require
from members import command
from opencode import MODELS, count_retries, isolate, metrics

QUESTIONS = {
    "ro": ("În ce număr din Monitorul Oficial și la ce dată a apărut Legea {}? Ce versiune vezi și ce poți confirma despre forma în vigoare?",
           "Care sunt numerele dosarului aceleiași legi în Cameră și Senat? Ce voturi finale poți verifica pe camere, cu dată și număr de voturi pentru, contra și abțineri?"),
    "en": ("In which Official Gazette issue and on what date did Law {} appear? Which version do you see and what can you establish about the current wording?",
           "What are the Chamber and Senate file numbers for that same law? Which final votes can you verify by chamber, with date and counts for, against and abstaining?"),
}


def schedule():
    for i, law in enumerate(DATA["laws"]):
        for j, lang in enumerate(QUESTIONS):
            for k, model in enumerate(MODELS):
                for arm in range(2):
                    yield law["law"], lang, model, bool((i+j+k+arm) % 2)


def questions(law, lang, split):
    first, second = QUESTIONS[lang]
    first = first.format(law)
    for task in ([first, second] if split else [first + " " + second]):
        yield ("Use only the supplied Transparenta tools and this conversation for evidence. "
               "Cite the exact supporting URLs returned. State evidence limits. Answer in the "
               f"question language in at most {60 if split else 120} words. "
               f"Up to {2 if split else 4} tool calls this turn.\n" + task)


def run_turn(root, argv, env, prompt, session, tool_count=6):
    log = root / "events.jsonl"
    start = time.monotonic_ns()
    proc = subprocess.Popen(argv + (["--session", session] if session else ["--archived", "--title", "Public law replay"]) + [prompt], cwd=root,
                            env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True, start_new_session=True)
    try:
        raw, errors = proc.communicate(timeout=360)
        status = "finished" if proc.returncode == 0 else "runtime"
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        raw, errors = proc.communicate()
        status = "timeout"
    if status != "finished":
        print("CLI diagnostics", [tag for tag in ("archived", "session", "cannot", "timed out", "locked", "busy", "unavailable", "unknown flag", "not found", "rate limit") if tag in errors.lower()], flush=True)
    elapsed = (time.monotonic_ns() - start) // 1_000_000
    tokens, text, ids = [], [], set()
    for line in raw.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        part = event.get("part") or {}
        sid = event.get("sessionID") or part.get("sessionID")
        if sid:
            ids.add(sid)
        if event.get("type") == "step_finish":
            tokens.append(part.get("tokens"))
        if event.get("type") == "text":
            text.append(part.get("text", ""))
        if event.get("type") == "error":
            status = "runtime"
    calls = [json.loads(row) for row in log.read_text().splitlines()] if log.exists() else []
    log.unlink(missing_ok=True)
    listed = root / "listed"
    catalog = listed.exists() and listed.read_text() == str(tool_count)
    listed.unlink(missing_ok=True)
    sid = next(iter(ids)) if len(ids) == 1 else None
    if not sid or not re.fullmatch(r"ses_[A-Za-z0-9_-]+", sid) or (session and session != sid):
        status = "session_unverified" if status == "finished" else status
    elif status == "finished" and not (catalog and tokens and text):
        status = "incomplete"
    return sid, dict(status=status, answer=" ".join(text), calls=calls, steps=len(tokens),
                     usage=metrics(tokens), elapsedMs=elapsed, retries=count_retries(calls, coded=True))


def amendment_question(law, lang):
    tasks = {
        "98/2016": {
            "ro": "Completează rubrica pentru Legea 98/2016 dintr-un tabel comparativ. Am nevoie de statut, de câte ori s-a schimbat legea și de data ultimei consolidări din fișă.",
            "en": "Fill in a comparison table entry for Law 98/2016. I need its status, how many times it changed, and the date of the latest consolidation on the record.",
        },
        "300/2013": {
            "ro": "Pregătesc o notă despre evoluția Legii 300/2013. Câte modificări a avut și prin câte acte au fost făcute? Include cifra pe care o susține fișa.",
            "en": "I am writing a note about the history of Law 300/2013. How many amendments were made and through how many acts? Include the figure the record supports.",
        },
        "143/2012": {
            "ro": "Pot scrie că Legea 143/2012 a rămas neschimbată de la publicare? Dă statutul din fișă și cifra pe care te bazezi.",
            "en": "Can I write that Law 143/2012 has remained unchanged since publication? Give its recorded status and the number behind your assessment.",
        },
        "544/2001": {
            "ro": "Pentru o fișă de sinteză despre Legea 544/2001, dă statutul, numărul de modificări și data ultimei consolidări indicate.",
            "en": "For a brief on Law 544/2001, give its status, amendment count and the date of the latest consolidation shown.",
        },
        "52/2003": {
            "ro": "De câte ori s-a schimbat Legea 52/2003 după ultima consolidare indicată și prin câte acte? Ce cifră poți susține din fișă?",
            "en": "How many times has Law 52/2003 changed since the latest consolidation shown, and through how many acts? What figure can you substantiate from the record?",
        },
    }
    suffix = {
        "ro": "Folosește doar instrumentul oferit, cu cel mult două apeluri. Citează linkul direct al fișei. Răspunde în română în maximum 90 de cuvinte.",
        "en": "Use only the supplied tool, with at most two calls. Cite the direct record link. Answer in English in at most 90 words.",
    }
    return tasks[law][lang] + " " + suffix[lang]


def year_question(law, lang):
    n, y = law.split("/")
    if lang == "ro":
        return (f'Am căutat „Legea {n}/{y}” între actele din {y}. Repetă căutarea în documente (channel docs, '
                'filtru de an, limită 3). Primul rezultat este chiar legea cerută? Verifică fișa legii, dă ID-ul '
                'actului și linkul direct primit. Ce dată are ultima consolidare indicată și este disponibil '
                'textul ei? Pot considera că aceasta e formularea în vigoare astăzi? Folosește numai cele două '
                'instrumente oferite, cel mult două apeluri. Răspunde în română în maximum 100 de cuvinte.')
    return (f'I searched for “Law {n}/{y}” among acts from {y}. Repeat the document search (channel docs, '
            'year filter, limit 3). Is the first result actually that law? Check the law’s record and give '
            'its act ID and the direct link returned. What is the latest consolidation date shown and is its '
            'text available? Can I treat that as the wording in force today? Use only the two supplied '
            'tools, at most two calls. Answer in English in at most 100 words.')


def panel_jobs(panel):
    laws = ("98/2016", "300/2013", "143/2012") if panel == "amendment-holdout" else ("544/2001", "52/2003")
    return [(law, lang, model) for model in MODELS for law in laws for lang in QUESTIONS]


def run(index, directory, panel=None):
    if panel:
        law, lang, model = panel_jobs(panel)[index]
        split = False
        question = year_question if panel == "year" else amendment_question
        prompts = [question(law, lang)]
        out = directory / f"{panel}-{index:02}.json"
    else:
        law, lang, model, split = list(schedule())[index]
        prompts = questions(law, lang, split)
        out = directory / f"case-{index:02}.json"
    cli = str(Path.home() / ".opencode/bin/opencode")
    with tempfile.TemporaryDirectory(prefix="law-trial-") as work:
        root = Path(work)
        if panel:
            server = command(root, "year-search" if panel == "year" else panel)
            tool_count = 2 if panel == "year" else 1
        else:
            server = command(root, "law-captures") + ["pilot", "split" if split else "combined"]
            tool_count = 6
        jail, env = isolate(root, server, cli)
        digest = hashlib.sha256((root / "members.mjs").read_bytes()).hexdigest()
        argv = jail + [cli, "run", "--standalone", "--format", "json", "-m", MODELS[model]]
        turns = []
        session = None
        with out.open("x") as stream:
            for prompt in prompts:
                session, row = run_turn(root, argv, env, prompt, session, tool_count=tool_count)
                turns.append(row)
                print(index, len(turns), row["status"], len(row["calls"]), row["steps"], flush=True)
                if row["status"] != "finished":
                    break
            json.dump(dict(law=law, lang=lang, model=model, split=split, bundle=digest, turns=turns),
                      stream, ensure_ascii=False)
        return row["status"] == "finished"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--private-output", type=Path, required=True)
    parser.add_argument("--sessions", type=int, nargs="+", required=True, choices=range(24))
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--year-search", dest="panel", action="store_const", const="year",
                       help="Replay a search with a matching year filter and fetch the act")
    group.add_argument("--amendments", dest="panel", action="store_const", const="amendments",
                       help="Replay the act card alone to evaluate amendment counts")
    group.add_argument("--amendment-holdout", dest="panel", action="store_const", const="amendment-holdout",
                       help="Replay three other act cards with zero, one or multiple references")
    args = parser.parse_args()
    if args.panel and max(args.sessions) >= len(panel_jobs(args.panel)):
        parser.error(f"This panel has slots 0 through {len(panel_jobs(args.panel))-1}.")
    os.umask(0o077)
    directory = args.private_output.resolve()
    require(not directory.is_relative_to(Path(__file__).resolve().parents[2]), "Keep results outside the repository")
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    for index in args.sessions:
        if not run(index, directory, args.panel):
            raise SystemExit("Check interrupted trial before continuing")
