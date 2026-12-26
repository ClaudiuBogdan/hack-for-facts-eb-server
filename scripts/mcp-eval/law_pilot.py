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


def run(index, directory, year_search=False):
    if year_search:
        jobs = [(law, lang, model) for model in MODELS for law in ("544/2001", "52/2003") for lang in QUESTIONS]
        law, lang, model = jobs[index]
        split = False
        prompts = [year_question(law, lang)]
        out = directory / f"year-{index:02}.json"
    else:
        law, lang, model, split = list(schedule())[index]
        prompts = questions(law, lang, split)
        out = directory / f"case-{index:02}.json"
    cli = str(Path.home() / ".opencode/bin/opencode")
    with tempfile.TemporaryDirectory(prefix="law-trial-") as work:
        root = Path(work)
        server = (command(root, "year-search") if year_search else
                  command(root, "law-captures") + ["pilot", "split" if split else "combined"])
        jail, env = isolate(root, server, cli)
        digest = hashlib.sha256((root / "members.mjs").read_bytes()).hexdigest()
        argv = jail + [cli, "run", "--standalone", "--format", "json", "-m", MODELS[model]]
        turns = []
        session = None
        with out.open("x") as stream:
            for prompt in prompts:
                session, row = run_turn(root, argv, env, prompt, session, tool_count=2 if year_search else 6)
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
    parser.add_argument("--year-search", action="store_true", help="Run the two-tool year filter panel on this checkout")
    args = parser.parse_args()
    if args.year_search and max(args.sessions) >= 8:
        parser.error("Year search has eight slots per checkout, numbered 0 through 7.")
    os.umask(0o077)
    directory = args.private_output.resolve()
    require(not directory.is_relative_to(Path(__file__).resolve().parents[2]), "Keep results outside the repository")
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    for index in args.sessions:
        if not run(index, directory, args.year_search):
            raise SystemExit("Check interrupted trial before continuing")
