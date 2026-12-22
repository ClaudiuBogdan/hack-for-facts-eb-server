"""The choice screen scores registered IDs. It makes no claim about factual answers."""
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from metadata import DIRECT, evaluate, schedule
from routing import FIXTURES, assess, batches, selections, summary
from simulation import input_miss, single_purchase_page


class DiscoveryProbes(unittest.TestCase):
    def test_purchase_page_is_bounded_and_still_requires_the_exact_code(self):
        fixture = json.loads((FIXTURES / "direct-purchases.json").read_text())
        name = "list_procurement_da_purchases"
        row = next(q["record"] for q in fixture if q["tool"] == name)
        args = row["args"]
        for fields in (dict(page=1), dict(pageSize=1), dict(page=1, pageSize=100)):
            self.assertTrue(single_purchase_page(name, row, dict(args, **fields)))
        for fields in (dict(page=True), dict(page=2), dict(pageSize=0), dict(pageSize=101),
                       dict(pageSize="10"), dict(pageSize=True), dict(page=1, counted=True),
                       dict(pageSize=2, code="different"), dict(page=1, nativeId="example")):
            self.assertFalse(single_purchase_page(name, row, dict(args, **fields)))
        self.assertFalse(single_purchase_page(name, row, dict(page=1)))
        self.assertFalse(single_purchase_page("another", row, dict(args, page=1)))
        row["value"]["meta"]["hasMore"] = True
        self.assertFalse(single_purchase_page(name, row, dict(args, page=1)))

    def test_paged_record_opt_in_is_local_and_does_not_change_default_scoring(self):
        name = "list_procurement_da_purchases"
        row = next(q["record"] for q in json.loads((FIXTURES / "direct-purchases.json").read_text())
                   if q["tool"] == name)
        request = dict(id=1, method="tools/call", params=dict(name=name, arguments=dict(row["args"], page=1)))
        script = Path(__file__).with_name("simulation.py").resolve()
        for enabled in (False, True):
            with tempfile.TemporaryDirectory() as work:
                folder = Path(work)
                shutil.copyfile(script.with_name("metadata_records.py"), folder / "metadata_records.py")
                (folder / "tools.json").write_text(json.dumps([{"name": name}]))
                context = dict(records={name: row}, aliases={}, firstPage=enabled)
                (folder / "context.json").write_text(json.dumps(context))
                result = subprocess.run([sys.executable, "-I", "-B", str(script)], input=json.dumps(request) + "\n",
                                        cwd=folder, check=True, capture_output=True, text=True)
                self.assertEqual(json.loads(result.stdout)["result"]["isError"], not enabled)
                self.assertEqual((folder / "matched-page").exists(), enabled)
                self.assertEqual((folder / "input-paging").exists(), not enabled)
                self.assertNotIn(row["args"]["code"], (folder / "events.jsonl").read_text())

    def test_exact_input_diagnostics_keep_no_model_text(self):
        source = {"code": "DA00000001"}
        self.assertIsNone(input_miss(source, dict(source)))
        self.assertEqual(input_miss(source, {"nativeId": "abc"}), "missing")
        self.assertEqual(input_miss(source, {"code": "other"}), "value")
        self.assertEqual(input_miss({"n": 1}, {"n": True}), "value")
        self.assertEqual(input_miss(source, dict(source, page=1, pageSize=2)), "paging")
        self.assertEqual(input_miss(source, dict(source, page=1, counted=True)), "extra")

    def setUp(self):
        self.tools = [dict(name=n, title="title", description="current", inputSchema={"type": "object"})
                      for n in ("primary", "neighbor")]
        self.panels = {
            "one": dict(questions={"primary": dict(ro="Cine?", en="Who?")}, neighbors=["neighbor"]),
            "two": dict(questions={"neighbor": dict(ro="Cât?", en="How much?")}, neighbors=["primary"])
        }
        self.before = {t["name"]: dict(title="old", description="before") for t in self.tools}
        self.jobs = batches(self.tools, self.panels, self.before, ["one"], 7)
        self.head = dict(model="zai-coding-plan/glm-5.4#high", jobs=4, routes=4, fingerprint="b" * 64)

    def test_paired_arms_and_no_keys_or_data_sent_to_the_simulator(self):
        self.assertEqual(len(self.jobs), 4)
        for job, definitions in self.jobs:
            self.assertEqual(job["context"], dict(aliases={}, records={}))
            self.assertNotIn("primary", job["question"])
            self.assertEqual(definitions[1], self.tools[1])
            self.assertEqual(definitions[0]["inputSchema"], self.tools[0]["inputSchema"])
            self.assertEqual(definitions[0]["description"], "current" if job["arm"] == "wording" else "before")
            paired = [r for r, _ in self.jobs if r["language"] == job["language"]]
            self.assertEqual(len(paired), 2)
            for key in ("question", "expected", "names"):
                self.assertEqual(paired[0][key], paired[1][key])

    def test_missing_duplicated_or_unknown_targets_fail_closed(self):
        for tools in [self.tools[:1], self.tools * 2, self.tools + [dict(name="unknown")]]:
            with self.assertRaises(ValueError):
                batches(tools, self.panels, self.before, None, 6)
        self.panels["two"]["questions"]["neighbor"]["ro"] = ""
        with self.assertRaises(ValueError):
            batches(self.tools, self.panels, self.before, None, 6)

    def test_single_operation_replay_keeps_pair_and_family_fixed(self):
        questions = json.loads((FIXTURES / "routing.json").read_text())
        previous = json.loads((FIXTURES / "previous-labels.json").read_text())
        previous.update(json.loads((FIXTURES / "company.json").read_text())["before"])
        tools = [dict(name=n, description="candidate", title="candidate") for n in previous]
        target = "get_entity_snapshot"
        paired = batches(tools, questions, previous, None, 6, only=target)
        self.assertEqual(len(paired), 4)
        for job, definitions in paired:
            self.assertIn(target, job["expected"])
            self.assertIn("search_entities", job["expected"])
            for t in definitions:
                changed = job["arm"] == "original" and t["name"] == target
                self.assertEqual(t["description"] != "candidate", changed)

    def test_strict_ids_and_calls(self):
        self.assertEqual(selections("1 primary\n2. transparenta_neighbor\n3 NONE", 3, ("primary", "neighbor")),
                         ["primary", "neighbor", "NONE"])
        self.assertEqual(selections("1 primary\n1 primary\n2 hidden\n3 private@example.com", 3, ("primary",)),
                         [None, None, None])
        job = self.jobs[0][0]
        answer = "\n".join(f"{i} {name}" for i, name in enumerate(job["expected"], 1))
        self.assertEqual(assess(job, answer, [], "finished")["outcome"], "pass")
        bad = assess(job, answer, [["primary", None]], "finished")
        self.assertEqual(bad["outcome"], "unexpected_call")
        self.assertFalse(any(bad["choices"].values()))
        self.assertNotIn("private", str(assess(job, "1 private", [], "finished")))

    def test_complete_real_fixture(self):
        questions = json.loads((FIXTURES / "routing.json").read_text())
        previous = json.loads((FIXTURES / "previous-labels.json").read_text())
        company = json.loads((FIXTURES / "company.json").read_text())["before"]
        self.assertFalse(previous.keys() & company.keys())
        previous.update(company)
        tools = [dict(name=n, **label) for n, label in previous.items()]
        jobs = batches(tools, questions, previous, None, 8)
        self.assertEqual(len(jobs), len(questions) * 4)
        self.assertEqual(sum(len(job["expected"]) - 1 for job, _ in jobs), len(previous) * 4)

    def test_holdout_changes_the_full_standard_catalog_with_independent_questions(self):
        questions = json.loads((FIXTURES / "routing.json").read_text())
        previous = json.loads((FIXTURES / "previous-labels.json").read_text())
        previous.update(json.loads((FIXTURES / "company.json").read_text())["before"])
        held = json.loads((FIXTURES / "routing-holdout.json").read_text())
        originals = {n: q for group in questions.values() for n, q in group["questions"].items()}
        self.assertTrue(all(q != originals[n] for n, q in held.items()))
        tools = [dict(name=n, description="candidate", title="candidate") for n in previous]
        jobs = batches(tools, questions, previous, None, 6, held)
        self.assertEqual(len(jobs), 4)
        for job, definitions in jobs:
            self.assertEqual(set(job["expected"]), set(held) | {"NONE"})
            self.assertEqual(len(definitions), len(tools) - 2)
            self.assertTrue(all((t["description"] == "candidate") == (job["arm"] == "wording")
                                for t in definitions))
            self.assertNotIn("search_procurement_contracts", job["names"])

    def test_direct_purchase_requires_evidence_and_changes_one_descriptor_at_a_time(self):
        questions = json.loads((FIXTURES / "direct-purchases.json").read_text())
        previous = json.loads((FIXTURES / "previous-labels.json").read_text())
        tools = [dict(name=n, description="candidate", title="candidate") for n in DIRECT]
        for target in DIRECT:
            screen = dict(questions=[q for q in questions if q["tool"] == target], before=previous)
            jobs, versions = schedule(dict(tools=tools, guide={}), screen, ["original", "wording"],
                                      False, None, target)
            self.assertTrue(jobs)
            pairs = zip(versions["original"][0], versions["wording"][0], strict=True)
            self.assertEqual([x["name"] for x, y in pairs if x != y], [target])
            for job in jobs:
                self.assertNotIn("correct", job["context"])
                answer = job["correct"] + " " + job["source"]
                calls = [[target, job["source"]]]
                self.assertEqual(evaluate(job, answer, calls, "finished")["outcome"], "pass")
                self.assertEqual(evaluate(job, answer, [], "finished")["outcome"], "no_call")
                self.assertEqual(evaluate(job, answer, [["other", job["source"]]], "finished")["outcome"],
                                 "missing_evidence")
        price, counted = questions[:2]
        for lang in ("ro", "en"):
            self.assertEqual(price[lang], counted[lang])
        self.assertNotEqual(price["correct"], counted["correct"])

    def test_summary_separates_controls_and_rejects_replaced_or_incomplete_rows(self):
        rows = [dict(index=i, attempt=1, case="one", arm=job["arm"], language=job["language"],
                     calls=0, retries=0, status="finished", answered=True, catalogRequested=True,
                     steps=1, choices=dict(primary="neighbor" if job["arm"] == "original" else "primary",
                                           NONE="NONE"),
                     first=50, peak=50, cumulative=50, output=8, cached=0, elapsedMs=18)
                for i, (job, _) in enumerate(self.jobs, 1)]
        result = summary([self.head, *rows], self.panels)
        isolated = summary([dict(self.head, only="primary"), *rows], self.panels)
        self.assertEqual(isolated["only"], "primary")
        self.assertEqual(isolated["panels"], ["one"])
        with self.assertRaises(ValueError):
            summary([dict(self.head, only="neighbor"), *rows], self.panels)
        # opencode.trial sets missing_catalog before invoking assess.
        missing = assess(self.jobs[0][0], "1 NONE", [], "missing_catalog")
        first = dict(rows[0], catalogRequested=False, status="missing_catalog", **missing)
        excluded = summary([self.head, first, *rows[1:]], self.panels)
        self.assertEqual(excluded["changes"]["unscored"], 1)
        self.assertEqual(result["changes"]["wins"], 2)
        self.assertEqual(result["arms"]["original"]["ro"], 0)
        self.assertEqual(result["arms"]["original"]["controls"], 2)
        for invalid in [rows[:-1], [*rows, rows[0]], [*rows, dict(self.head, fingerprint="c" * 64)],
                        [*rows[1:], dict(rows[0], choices={"NONE": "NONE", "primary": "unregistered"})]]:
            with self.assertRaises(ValueError):
                summary([self.head, *invalid], self.panels)


if __name__ == "__main__":
    unittest.main()
