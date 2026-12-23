"""Fast evidence, negative-control and blind-review tests. No providers."""
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from collections import Counter
from pathlib import Path

from answer_review import calibration, decision, evidence_summary
from simulation import workflow_miss
from workflow_cases import PANEL, cases
from workflows import assess, fingerprint, schedule, summarize


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        self.by_id = {c["id"]: c for c in cases(False)}

    def test_schedule_and_calibration(self):
        jobs = schedule(False)
        self.assertEqual(len(jobs), 24)
        self.assertEqual(len({(m, j["language"], j["id"]) for m, j in jobs}), 24)
        self.assertNotEqual(fingerprint(jobs, []), fingerprint(schedule(True), []))
        self.assertNotEqual(fingerprint(jobs, []), fingerprint(jobs, PANEL))
        for _, task in jobs + schedule(True):
            self.assertTrue(set(task["context"]["records"]) <= set(PANEL))
            for name, record in task["context"]["records"].items():
                self.assertIsNone(workflow_miss(name, record, record["args"]))
        cards = calibration()
        self.assertEqual(Counter((c["language"], c["valid"]) for c in cards),
                         {(lang, valid): 6 for lang in ("ro", "en") for valid in (True, False)})

    def test_review_cannot_rescue_missing_evidence(self):
        self.assertEqual(decision(True, "supported"), "supported")
        for label in (None, "unclear"):
            self.assertEqual(decision(True, label), "unresolved")
        for label in ("language", "incorrect_fact", "unsupported_claim", "scope", "citation", "missing_or_withheld"):
            self.assertEqual(decision(True, label), "rejected")
        self.assertEqual(decision(False, "supported"), "blocked")

    def test_identifiers_are_synthetic_and_distinct(self):
        seen = set()
        for repeat in (False, True):
            task = {c["id"]: c for c in cases(repeat)}
            town = task["lookup"]["records"]["get_reference_public_entity"]["args"]["cui"]
            options = task["handoff"]["records"]["search_entities"]["value"]["items"]
            ranks = task["ranking"]["records"]["rank_budget_entities"]["value"]["items"]
            ids = {e["cui"] for e in options} | {e["entityCui"] for e in ranks}
            self.assertEqual(len(ids), 3)
            self.assertIn(town, {e["cui"] for e in options} & {e["entityCui"] for e in ranks})
            self.assertTrue(seen.isdisjoint(ids))
            seen.update(ids)
            for cui in ids:
                digits = zip(cui[:-1].zfill(9), "753217532")
                checksum = sum(int(a) * int(b) for a, b in digits) * 10 % 11 % 10
                self.assertNotEqual(int(cui[-1]), checksum)
                for lang in ("ro", "en"):
                    self.assertNotIn(cui, task["handoff"][lang])

    def test_only_complete_matching_reports_with_final_attempts(self):
        jobs = schedule(False)[:1]
        model, job = jobs[0]
        header = dict(review=True)
        row = dict(index=1, attempt=2, model=model, language=job["language"], case=job["id"], arm=job["arm"],
                   calls=3, failedCalls=1, retries=1, repeatReads=0, passed=True, outcome="pass",
                   status="finished", first=100, peak=110, cumulative=210, cached=40, output=22)
        startup = dict(row, status="runtime", answered=False, steps=0, calls=0, attempt=1, passed=False, outcome="runtime")
        label = dict(index=1, review="scope", decision="rejected")
        lines = [header, startup, row, label]
        totals = summarize(iter(lines), jobs, header)["all"]
        self.assertEqual((totals["restarts"], totals["calls"], totals["retries"]), (1, 3, 1))
        self.assertEqual((totals["passed"], totals["rejected"], totals["supported"]), (1, 1, 0))
        for bad in (lines[:-1], lines + [label], [header, row, label], [dict(review=False), *lines[1:]],
                    [*lines[:-1], dict(label, decision="supported")]):
            with self.assertRaises((ValueError, StopIteration)):
                summarize(iter(bad), jobs, header)

    def test_distinct_observations_and_unread_pages(self):
        from response_records import INS, LINK
        from responses import grade
        page = [INS, [1200, ["Anul 1992"]]]
        result = grade(dict(id="history"), "1992, 330000 people " + LINK[INS],
                       [[INS, None], page, page], "finished")
        self.assertEqual((result["failedCalls"], result["rows"], result["distinctPeriods"]), (1, 2, 1))
        self.assertEqual(result["outcome"], "coverage")

    def test_page_size_must_cover_all_projected_awards(self):
        name, row = next(iter(self.by_id["limits"]["records"].items()))
        row["value"]["items"] *= 2
        self.assertIsNotNone(workflow_miss(name, row, dict(row["args"], pageSize=1)))
        self.assertIsNone(workflow_miss(name, row, dict(row["args"], pageSize=2)))

    def test_review_distinguishes_evidence_but_hides_order_and_retries(self):
        calls = [("snapshot", "TS6"), ("timeseries", "TS6"), ("directory", None)]
        self.assertEqual(evidence_summary(calls), evidence_summary(calls[::-1] + calls))
        self.assertEqual(evidence_summary(calls), "Received: snapshot (TS6), timeseries (TS6). Unmatched: directory.")
        self.assertEqual(evidence_summary([("ins", [800, ["Anul 2025"]])]),
                         "Received: ins (Anul 2025). Unmatched: none.")

    def test_scope_and_order(self):
        op = "rank_budget_entities"
        row = self.by_id["ranking"]["records"][op]
        args = dict(year=2024, countyCodes=["AB"], isUat=True, minPopulation=5000)
        self.assertIsNone(workflow_miss(op, row, dict(args, limit=2)))
        for delta in (dict(year=2022), dict(ascending=True), dict(isUat=1), dict(countyCodes=["TL"]),
                      dict(minPopulation=4999), dict(limit=1), dict(limit=101), dict(limit=True),
                      dict(metric="BALANCE"), dict(normalization="PER_CAPITA"), dict(unknown=0)):
            self.assertIsNotNone(workflow_miss(op, row, {**args, **delta}), delta)

    def test_either_source_path_and_real_handoff(self):
        job = self.by_id["handoff"]
        good = "91234783 spent 73,360 lei. [ID8] [TS6]"
        for search in ("search_entities", "resolve_budget_filter", "search_reference_public_entities"):
            for budget in ("get_budget_timeseries", "get_budget_entity_snapshot"):
                calls = [(search, "ID8"), (budget, "TS6")]
                steps = [("transparenta_" + search, 0), ("transparenta_" + budget, 1)]
                for invalid in ([], steps[::-1], [(tool, 0) for tool, _ in steps]):
                    attempt = dict(job, operations=invalid)
                    self.assertEqual(assess(attempt, good, calls, "finished")["outcome"], "handoff")
                job = dict(job, operations=steps)
                self.assertEqual(assess(job, good, calls, "finished")["outcome"], "pass")
                self.assertEqual(assess(dict(job, operations=steps[::-1]), good, calls[::-1], "finished")["outcome"], "handoff")
        for text, path, why in [(good, calls[1:], "coverage"), (good, calls * 3, "over_budget"),
                                (good[:-5], calls, "citation"), (good + " XX2", calls, "citation"),
                                (good.replace("783", "718"), calls, "values")]:
            self.assertEqual(assess(job, text, path, "finished")["outcome"], why)
        for name, row in job["alternatives"].items():
            if row["value"]["sourceId"] == "HS2":
                self.assertIsNone(workflow_miss(name, row, row["args"]))
                wrong = [(search, "ID8"), (name, "HS2")]
                self.assertEqual(assess(job, good, wrong, "finished")["outcome"], "coverage")
                continue
            self.assertEqual(len(row["value"]["items"]), 1)
            self.assertEqual(row["value"]["items"][0]["cui"], "91234783")
            self.assertIsNone(workflow_miss(name, row, dict(row["args"], limit=1)))
            self.assertIsNotNone(workflow_miss(name, job["records"][name], row["args"]))
            steps = [("transparenta_" + name, 0), ("transparenta_" + budget, 1)]
            scoped = dict(job, operations=steps)
            path = [(name, "ID9"), (budget, "TS6")]
            self.assertEqual(assess(scoped, good, path, "finished")["outcome"], "citation")
            self.assertEqual(assess(scoped, good.replace("ID8", "ID9"), path, "finished")["outcome"], "pass")
        path = [(search, None), *calls, calls[1]]
        operations = [("transparenta_" + name, i) for i, (name, _) in enumerate(path)]
        result = assess(dict(job, operations=operations), good, path, "finished")
        self.assertEqual(result["outcome"], "pass")
        self.assertEqual((result["failedCalls"], result["repeatReads"], result["distinctSources"]), (1, 1, 2))

    def test_stdio_returns_decoy_and_does_not_log_arguments(self):
        task = next(j for _, j in schedule(False) if j["id"] == "handoff")
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            for mod in ("simulation.py", "metadata_records.py"):
                shutil.copyfile(Path(__file__).with_name(mod), folder / mod)
            (folder / "tools.json").write_text(json.dumps([dict(name=n) for n in PANEL]))
            (folder / "context.json").write_text(json.dumps(task["context"]))
            calls = [("search_entities", dict(query="Valea Nouă", limit=2)),
                     ("get_budget_timeseries", dict(cui="91234718")),
                     ("get_budget_timeseries", dict(cui="00000100")),
                     ("search_entities", dict(query="Valea Nouă", limit=1, isUat=True))]
            data = "".join(json.dumps(dict(id=i, method="tools/call", params=dict(name=n, arguments=a))) + "\n"
                           for i, (n, a) in enumerate(calls))
            proc = subprocess.run([sys.executable, "-I", "-B", "simulation.py"], cwd=folder,
                           input=data, text=True, capture_output=True, check=True)
            decoy = json.loads(proc.stdout.splitlines()[1])["result"]
            self.assertFalse(decoy["isError"])
            self.assertEqual(decoy["structuredContent"]["items"][-1]["amount"], "61385")
            miss = json.loads(proc.stdout.splitlines()[2])["result"]
            self.assertTrue(miss["isError"])
            self.assertEqual(miss["structuredContent"], {"ok": False, "reason": "No matching fixture"})
            filtered = json.loads(proc.stdout.splitlines()[3])["result"]["structuredContent"]
            self.assertEqual(filtered["items"], [dict(name="Orașul Valea Nouă", cui="91234783")])
            rows = [json.loads(l) for l in (folder / "events.jsonl").read_text().splitlines()]
            self.assertEqual(rows, [[name, label] for (name, _), label in zip(calls, ["ID8", "HS2", None, "ID9"])])
