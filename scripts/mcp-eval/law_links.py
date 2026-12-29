"""Public card and incoming-links comparison. Only --run starts provider sessions."""
import argparse
from contextlib import contextmanager
import hashlib
import json
import os
import subprocess
import tempfile
import time
from pathlib import Path

from amendments import RECORDS
from law_holdout import FIXTURE, require
from law_pilot import MODELS, run_turn
from members import command
from opencode import isolate

PAGES = {p["actId"]: p["edges"] for p in json.loads(FIXTURE.with_name("law-links.json").read_text())}
ARMS = ("law-links", "link-counts")
TASKS = {
    "98/2016": {
        "ro": "Pregătesc o sinteză despre Legea 98/2016. Care este statutul din fișă, câte referințe de modificare sau completare apar și din câte acte-sursă distincte provin? De câte ori s-a schimbat efectiv legea?",
        "en": "I am summarizing Law 98/2016. What status does its record give, how many amendment or supplement references are recorded, and how many distinct source acts do they come from? How many times did the law actually change?",
    },
    "300/2013": {
        "ro": "Verifică Legea 300/2013. Ce statut are în fișă? Câte referințe și câte acte-sursă distincte arată legăturile de modificare sau completare? Este justificată afirmația că a avut exact o singură modificare?",
        "en": "Check Law 300/2013. What is its recorded status? How many references and distinct source acts do the amendment or supplement links show? Is it justified to say it was amended exactly once?",
    },
    "143/2012": {
        "ro": "Verifică statutul Legii 143/2012 și legăturile de modificare sau completare. Câte referințe și câte acte-sursă distincte apar? Pot afirma că textul nu s-a schimbat niciodată?",
        "en": "Check the status of Law 143/2012 and its amendment or supplement links. How many references and how many distinct source acts are shown? Can I say the text never changed?",
    },
}


def question(law, lang):
    tail = ("Folosește fișa și legăturile primite (relațiile modifica și completeaza, sens in). "
            "Citează linkurile directe returnate. Răspunde în română în maximum 100 de cuvinte și patru apeluri."
            if lang == "ro" else
            "Use the act record and incoming links (relations modifica and completeaza, direction in). "
            "Cite the direct links returned. Answer in English in at most 100 words and four calls.")
    return TASKS[law][lang] + " " + tail


def schedule():
    for m, model in enumerate(MODELS):
        for i, law in enumerate(TASKS):
            for j, lang in enumerate(("ro", "en")):
                for a in range(2):
                    yield model, law, lang, ARMS[(m+i+j+a) % 2]


def local_jail(root, probe_cli=None):
    """Block the real home and network. Only the dummy probe needs the CLI and loopback."""
    rules = ["(version 1)", "(allow default)", "(deny network*)" if probe_cli is None else "(deny network-outbound)",
             "(deny file-read* file-write* (subpath " + json.dumps(str(Path.home())) + "))",
             "(allow file-read* file-write* (subpath " + json.dumps(str(root)) + "))",
             r'(deny file-read* (regex #"/\.env($|[./])"))']
    if probe_cli is not None:
        rules.extend(['(allow network-outbound (remote ip "localhost:*"))',
                      '(allow file-read-metadata (literal ' + json.dumps(str(Path.home())) + ') (literal ' +
                      json.dumps(str(probe_cli.parent)) + '))',
                      '(allow file-read* (literal ' + json.dumps(str(probe_cli)) + '))'])
    return ["/usr/bin/sandbox-exec", "-p", "\n".join(rules)]


@contextmanager
def prestarted(root, server, *, probe_cli=None):
    """Run the restricted Node replay before the client connects over stdio."""
    for name in ("request", "response"):
        os.mkfifo(root / name, mode=0o600)
    with (root / "request").open("r+b", buffering=0) as src, (root / "response").open("r+b", buffering=0) as dst:
        proc = subprocess.Popen(local_jail(root, probe_cli) + server + ["--warm"], cwd=root, env={"PATH": "/usr/bin:/bin"},
                                stdin=src, stdout=dst, stderr=subprocess.DEVNULL)
        try:
            deadline = time.monotonic() + 40
            while not (root / "ready").exists():
                require(proc.poll() is None and time.monotonic() < deadline, "MCP failed before model launch")
                time.sleep(0.05)
            # Static, positional paths in a private directory. No prompt text reaches this command.
            yield ["/bin/sh", "-c", 'exec 3<&0; /bin/cat <&3 > "$1" & exec /bin/cat < "$2"',
                   "relay", str(root / "request"), str(root / "response")]
        finally:
            proc.kill()
            proc.wait()


def run(directory, index):
    model, law, lang, arm = list(schedule())[index]
    cli = str(Path.home() / ".opencode/bin/opencode")
    with tempfile.TemporaryDirectory(prefix="law-links-") as work:
        root = Path(work)
        server = command(root, arm)
        digest = hashlib.sha256((root / "members.mjs").read_bytes()).hexdigest()
        with prestarted(root, server) as relay, (directory / f"{index:02}.json").open("x") as stream:
            jail, env = isolate(root, relay, cli, legacy=True)
            argv = jail + [cli, "run", "--standalone", "--format", "json", "-m", MODELS[model]]
            _, turn = run_turn(root, argv, env, question(law, lang), None, tool_count=2)
            json.dump(dict(law=law, model=model, lang=lang, arm=arm, bundle=digest, turn=turn),
                      stream, ensure_ascii=False)
        print(index, turn["status"], len(turn["calls"]), turn["steps"], flush=True)
        return turn["status"] == "finished"


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--private-output", type=Path, required=True)
    cli.add_argument("--run", type=int, nargs="+", required=True, choices=range(24))
    args = cli.parse_args()
    os.umask(0o077)
    directory = args.private_output.resolve()
    require(not directory.is_relative_to(Path(__file__).resolve().parents[2]), "Keep results outside the repository")
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    for index in args.run:
        if not run(directory, index):
            raise SystemExit("Check interrupted trial before continuing")
