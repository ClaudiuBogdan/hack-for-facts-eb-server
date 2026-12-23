"""Validate the blind answer key and the isolated per-operation score."""
import json
import unittest

from execution import FORMAT, GUIDE, assess, schedule
from routing import FIXTURES
from execution_summary import read_run, report
from opencode import MODELS
from simulation import normalized_input


class ExecutionTests(unittest.TestCase):
    def setUp(self):
        def read(name):
            return json.loads((FIXTURES / (name + ".json")).read_text())

        cases = read("execution")
        panels = read("routing")
        names = [name for panel in panels.values() for name in panel["questions"]]
        previous = set(read("metadata")["before"]) | set(read("company")["before"])
        previous.update(row["tool"] for row in read("direct-purchases"))
        self.assertEqual(set(names) - previous, cases.keys())
        self.jobs = schedule([dict(name=n) for n in names], cases, panels, cases)

    def test_activity_counts_events_not_distinct_types(self):
        name = "get_parliament_member_activity"
        job = next(job for job, _ in self.jobs if job["id"] == name)
        events = job["context"]["records"][name]["value"]["item"]["events"]
        self.assertEqual(len({event["id"] for event in events}), len(events))
        self.assertLess(len({event["kind"] for event in events}), len(events))
        self.assertEqual(str(len(events)), job["fact"])

    def test_guidance_changes_only_question(self):
        cases = json.loads((FIXTURES / "execution.json").read_text())
        panels = json.loads((FIXTURES / "routing.json").read_text())
        tools = [dict(name=n) for p in panels.values() for n in p["questions"]]
        supplied = schedule(tools, cases, panels, cases, supplied=True)
        for job, definitions in supplied:
            name = job["id"]
            self.assertIn(json.dumps(cases[name]["args"], ensure_ascii=False), job["question"])
            self.assertNotIn(name, job["question"])
            self.assertNotIn(job["context"]["records"][name]["value"]["sourceId"], job["question"])
        guided = schedule(tools, cases, panels, cases, guided=True)
        for (job, definitions), (other, alternatives) in zip(self.jobs, guided, strict=True):
            self.assertEqual(definitions, alternatives)
            self.assertEqual(job, dict(other, question=other["question"].replace(
                GUIDE[job["language"]] + "\n", "")))
            self.assertNotEqual(job["question"], other["question"])

    def test_scoped_jobs_hide_keys_and_require_all_six_checks(self):
        references = set()
        for job, definitions in self.jobs:
            name = job["id"]
            self.assertIn(name, [d["name"] for d in definitions])
            self.assertGreater(len(definitions), 1)
            self.assertEqual(list(job["context"]["records"]), [name])
            self.assertEqual(set(job["context"]), {"records", "aliases", "semantic", "pageDefaults"})
            value = job["context"]["records"][name]["value"]
            self.assertEqual(set(value), {"sourceId", "item"})
            source = value["sourceId"]
            references.add(source)
            self.assertNotIn(source, job["question"])
            self.assertTrue(job["question"].endswith(FORMAT[job["language"]]))
            self.assertTrue(job["confirmed"] is None or type(job["confirmed"]) is bool)
            terms = ("NU", "DA") if job["language"] == "ro" else ("NO", "YES")
            answer = "|".join([job["fact"], terms[job["confirmed"]] if job["confirmed"] is not None else (
                "NECUNOSCUT" if job["language"] == "ro" else "UNKNOWN"), source])
            calls = [[name, source]]
            self.assertEqual(assess(job, answer, calls, "finished")["outcome"], "pass")
            guessed = assess(job, answer, [[name, None]], "finished")
            for key in ("firstEvidence", "evidence", "cited", "fact", "interpretation"):
                self.assertFalse(guessed[key])
            for bad, events, reason in [
                (answer, [], "operation"),
                (answer, [[name, None]], "input_or_retrieval"),
                (answer, [["different", source]], "operation"),
                (answer, calls * 5, "over_budget"),
                (answer + "|extra", calls, "format"),
                (answer + "x", calls, "citation"),
                ("wrong" + answer, calls, "fact"),
                ("|".join([job["fact"], terms[not job["confirmed"]], source]), calls, "interpretation"),
            ]:
                self.assertEqual(assess(job, bad, events, "finished")["outcome"], reason)
            self.assertEqual(assess(job, answer, calls, "timeout")["outcome"], "timeout")
        self.assertEqual(len(references) * 2, len(self.jobs))

    def test_schema_defaults(self):
        from execution import default_positions
        prop = {"type": "integer", "minimum": 1}
        schema = {"properties": {"page": prop}}
        self.assertEqual(default_positions(schema, {}), {"page": 1})
        self.assertFalse(default_positions(schema, {"page": 2}))
        self.assertFalse(default_positions(dict(schema, required=["page"]), {}))
        for bad in ({"type": "string"}, {"minimum": 2}, {"default": 0}, {"maximum": 0}):
            self.assertFalse(default_positions({"properties": {"page": {**prop, **bad}}}, {}))

    def test_positions(self):
        for key, default in [("page", 1), ("offset", 0)]:
            supplied = {key: default}
            self.assertEqual(normalized_input(supplied, supplied), {})
            self.assertEqual(normalized_input(supplied, {}), supplied)
            for args in ({key: bool(default)}, {key: default + 1}, {"pageSize": 10}):
                self.assertEqual(normalized_input(args, supplied), args)

    def test_incomplete_or_duplicate_logs_cannot_pass(self):
        name = self.jobs[0][0]["id"]
        header = dict(tools=[name], guided=False, jobs=2, fingerprint="a" * 64, model=MODELS["flash"])
        rows = [dict(index=i, case=name, language=lang, arm="execution", calls=1, retries=0,
                     attempt=1, status="finished", outcome="pass", passed=True, evidence=True,
                     selected=True, firstEvidence=True, cited=True, fact=True, interpretation=True,
                     first=50, cumulative=170, steps=2, answered=True, inputMisses=[])
                for i, lang in enumerate(FORMAT, 1)]
        def read(*items):
            return read_run(iter([header, *items]), {name})
        run = read(rows[0], header, rows[1])
        paired = report([run, (dict(header, model=MODELS["glm"]), rows)], {name})
        self.assertEqual(paired["clean"], 1)
        with self.assertRaises(ValueError):
            report([run, run], {name})
        with self.assertRaises(ValueError):
            report([run, (dict(header, model=MODELS["glm"], fingerprint="b" * 64), rows)], {name})
        retry = dict(rows[0], steps=0, calls=0, status="runtime", answered=False, outcome="runtime",
                     passed=False, selected=False, firstEvidence=False, evidence=False,
                     fact=False, cited=False, interpretation=False)
        self.assertEqual(read(retry, dict(rows[0], attempt=2), rows[1])[1][0]["attempt"], 2)
        for items in ([retry, dict(retry, attempt=2), dict(retry, attempt=3), rows[1]],
                      [retry, header, dict(rows[0], attempt=2), rows[1]],
                      [retry, dict(retry, attempt=2), dict(retry, attempt=3), dict(rows[0], attempt=4), rows[1]],
                      [rows[0]], rows[::-1], rows * 2, [dict(rows[0], evidence=False), rows[1]],
                      [rows[0], dict(header, fingerprint="b" * 64), rows[1]]):
            with self.assertRaises(ValueError):
                read(*items)
