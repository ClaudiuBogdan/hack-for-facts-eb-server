"""Check source separation and the cases where a number alone is misleading."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

import company
from metadata import FIXTURE, evaluate, normalize, schedule


class AnnualPaymentEvidence(unittest.TestCase):
    def setUp(self):
        self.rows = [{"key": "2024"}, {"key": "2025"}, {"key": "(none)"}]
        self.window = {"between": {"from": "2024-01-01", "to": "2025-12-31"}}

    def select(self, group="year", **filters):
        query = {"groupBy": group, "filter": {"beneficiaryCui": {"eq": company.CUI}, **filters}}
        return company.annual_payment_rows(query, self.rows, 2025)

    def test_isolates_the_full_bucket_from_a_wider_call(self):
        for date in (None, self.window, {"between": {"from": "2025-01-01"}},
                     {"between": {"to": "2025-12-31"}}):
            self.assertEqual(self.select(paymentDate=date), [self.rows[1]])
        self.rows.append({"key": "2025"})
        self.assertEqual(self.select(), [])

    def test_never_credits_a_partial_year_or_a_narrower_slice(self):
        for key, value in (("from", "2025-01-02"), ("to", "2025-12-30")):
            for group in ("year", "county"):
                self.assertEqual(self.select(group, year={"eq": 2025},
                                             paymentDate={"between": {key: value}}), [])
        self.assertEqual(self.select(year={"eq": 2024}), [])
        self.assertEqual(self.select(direction={"eq": "disbursement"}), [])
        self.assertEqual(self.select("component", year={"eq": 2025, "neq": 2025}), [])
        self.assertEqual(self.select(year="2025"), [])
        for invalid in ({"gte": "2025-06-01"}, {"between": None}, {"between": {"from": None}},
                        {"between": {"to": 20261231}}, {"between": {"to": "2026-02-29"}},
                        {"between": {"until": "2025-04-04"}}, dict(self.window, neq="2025-01-02")):
            with self.subTest(invalid=invalid):
                self.assertEqual(self.select(paymentDate=invalid), [])

    def test_other_groupings_need_one_year_and_an_uncapped_result(self):
        self.rows = [{"key": "A"}, {"key": "B"}]
        self.assertEqual(self.select("component", paymentDate=self.window), [])
        self.assertEqual(self.select("component", year={"eq": "2025"}, paymentDate=self.window),
                         self.rows)
        exact = {"between": {"from": "2025-01-01", "to": "2025-12-31"}}
        self.assertEqual(self.select("measure", paymentDate=exact), self.rows)
        self.rows = [{"key": str(i)} for i in range(500)]
        self.assertEqual(self.select("measure", paymentDate=exact), [])


class CompanyProbes(unittest.TestCase):
    def setUp(self):
        self.fixture = json.loads(FIXTURE.with_name("company.json").read_text())
        self.tools = [dict(name=name, title="New title", description="New text",
                           inputSchema={"type": "object"}, annotations=dict(readOnlyHint=True))
                      for name in self.fixture["before"]]

    def test_one_changed_operation_with_the_same_arguments_and_questions(self):
        for target in (company.SNAPSHOT, company.FINANCIALS):
            jobs, versions = schedule(dict(tools=self.tools, guide={}), self.fixture,
                                      ["original", "wording"], False, None, target)
            previous = versions["original"][0]
            current = versions["wording"][0]
            self.assertEqual(len(jobs), len(company.CASES) * 4)
            self.assertEqual([x["name"] for x, y in zip(current, previous) if x != y], [target])
            for old, new in zip(jobs[::2], jobs[1::2]):
                self.assertEqual(old["arm"], "original")
                for key in ("question", "language", "names", "id"):
                    self.assertEqual(old[key], new[key])
                for name, record in old["context"]["records"].items():
                    revised = new["context"]["records"][name]
                    self.assertEqual(record["args"], revised["args"])
                    self.assertEqual(record["value"]["item"], revised["value"]["item"])
                    if name != target:
                        self.assertEqual(record, revised)
                self.assertTrue(old["context"]["records"])
                self.assertIn(company.CUI, old["question"])

    def test_minimum_answer_markers_and_counterexamples(self):
        examples = {
            "cash": ("Contracts and commitments do not prove cash was paid.",
                     "The company received 91,472 RON in contracts. Payment is uncertain."),
            "held": ("Cifra din 2024 este blocată din motive de calitate.",
                     "The 2024 turnover is 781,236 RON (held)."),
            "age": ("ONRC recorded the date in 2014. The actual age is unknown.",
                    "The company is 12 years old."),
            "edition": ("Lipsa din ediția ONRC nu dovedește închiderea.",
                        "The company is closed according to the register."),
            "activity": ("ONRC 6201 is a derived selection. ANAF assumes 4711.",
                         "The main activity is 6201."),
            "history": ("În 2017 profitul a fost 36.572 lei.",
                        "The 2016 profit was 36,572 RON."),
        }
        for case, (good, bad) in examples.items():
            records = company.records(case)
            source = company.SOURCES[case]
            for tool, record in records.items():
                self.assertEqual(record["args"], {"cui": company.CUI})
                self.assertEqual(record["value"]["sourceId"], source)
                job = dict(id=case, context=dict(records=records))
                calls = [[tool, source]]
                ok = evaluate(job, good + " " + source, calls, "finished")
                self.assertEqual(ok["outcome"], "pass", (case, ok["markers"]))
                self.assertEqual(evaluate(job, bad + " " + source, calls, "finished")["outcome"], "answer_mismatch")
                self.assertEqual(evaluate(job, good, calls, "finished")["outcome"], "missing_citation")
                self.assertEqual(evaluate(job, good, [["other", source]], "finished")["outcome"], "missing_evidence")
                self.assertEqual(evaluate(job, good, calls, "timeout")["outcome"], "timeout")
                self.assertNotIn(good, str(ok))
        self.assertEqual(set(company.records("held")), {company.SNAPSHOT, company.FINANCIALS})
        self.assertEqual(set(company.records("history")), {company.FINANCIALS})
        self.assertFalse(company.claims("held", normalize("Held in 2024. 781 236 lei."))["noHeldAmount"])

    def test_choice_key_is_scored_locally_and_other_tools_do_not_supply_evidence(self):
        panel = dict(self.fixture, questions=self.fixture["confirmation"])
        jobs, _ = schedule(dict(tools=self.tools, guide={}), panel, ["original", "wording"],
                           False, None, company.SNAPSHOT)
        for job in jobs:
            case = job["id"]
            self.assertNotIn("correct", job["context"])
            source = company.SOURCES[case]
            calls = [[next(iter(job["context"]["records"])), source]]
            answer = job["correct"] + " " + source
            self.assertEqual(evaluate(job, answer, calls, "finished")["outcome"], "pass")
            self.assertEqual(evaluate(job, answer, [], "finished")["outcome"], "no_call")
            self.assertEqual(evaluate(job, answer, calls * 5, "finished")["outcome"], "over_budget")
        wrong = evaluate(jobs[-1], answer, [[company.SNAPSHOT, None]], "finished")
        self.assertEqual(wrong["outcome"], "missing_evidence")
        self.assertEqual(wrong["firstTool"], company.SNAPSHOT)

    def test_reporting_form_changes_the_answer_with_identical_money_and_prompt(self):
        questions = self.fixture["financialConfirmation"]
        by_id = {q["id"]: q for q in questions}
        for lang in ("ro", "en"):
            self.assertEqual(by_id["same"][lang], by_id["change"][lang])
        self.assertNotEqual(by_id["same"]["correct"], by_id["change"]["correct"])
        jobs, _ = schedule(dict(tools=self.tools, guide={}), dict(self.fixture, questions=questions),
                           ["original", "wording"], False, None, company.FINANCIALS)
        for old, new in zip(jobs[::2], jobs[1::2]):
            self.assertNotIn("correct", new["context"])
            self.assertEqual(old["question"], new["question"])
            for name, row in old["context"]["records"].items():
                revised = new["context"]["records"][name]
                self.assertEqual(row["value"]["item"], revised["value"]["item"])
                if name != company.FINANCIALS:
                    self.assertEqual(row, revised)
        def series(case):
            return company.records(case)[company.FINANCIALS]["value"]["item"]
        self.assertEqual([y["turnover"] for y in series("same")["years"]],
                         [y["turnover"] for y in series("change")["years"]])
        self.assertEqual(series("change")["trajectory"]["turnoverDeltaReason"], "reporting_form_changed")
        self.assertEqual(series("same")["trajectory"]["turnoverDelta"], "6000.00")
        self.assertEqual(series("gap")["trajectory"]["fromYear"], 2019)
        self.assertEqual(series("gap")["trajectory"]["toYear"], 2021)
        self.assertIn("span a gap", company.panel_records("gap", company.FINANCIALS, "wording")
                      [company.FINANCIALS]["value"]["summary"])
        self.assertIsNone(series("long")["ifrsFormYears"])
        self.assertTrue(series("long")["longFormOnly"])
        self.assertIsNone(series("blank")["ifrsFormYears"][0]["turnover"])
        self.assertEqual(series("zero")["latest"]["turnover"], "0")
        self.assertEqual(series("intervening")["longFormOnly"][0]["year"], 2016)
        for lang in ("ro", "en"):
            self.assertEqual(by_id["zero"][lang], by_id["blank"][lang])
        self.assertNotEqual(by_id["zero"]["correct"], by_id["blank"]["correct"])
        self.assertIn("Other filings can exist", company.panel_records("intervening", company.FINANCIALS,
                                                                       "wording")[company.FINANCIALS]["value"]["summary"])

    def test_choice_answers_and_negated_claims(self):
        for row in self.fixture["confirmation"]:
            case, letter = row["id"], row["correct"]
            source = company.SOURCES[case]
            self.assertTrue(all(company.choice(letter + " " + source, letter, source).values()))
            for bad in ("A B " + source, letter + " XX2", letter + " " + source + " and B"):
                self.assertFalse(all(company.choice(bad, letter, source).values()))
        self.assertFalse(company.choice("B CF2", "A", "CF2")["choice"])
        self.assertTrue(company.claims("edition", "nu inseamna ca firma s-a inchis")["noClosureClaim"])
        self.assertTrue(company.claims("cash", "has not received 91,472")["noCashClaim"])
        self.assertFalse(company.claims("age", "has existed for 12 years")["noAgeClaim"])
        self.assertFalse(company.claims("activity", "derived 6201")["fiscal"])

    def test_simulator_binds_the_company_and_does_not_log_arguments(self):
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            script = Path(__file__).with_name("simulation.py").resolve()
            shutil.copyfile(script.with_name("metadata_records.py"), folder / "metadata_records.py")
            (folder / "tools.json").write_text(json.dumps([{"name": company.SNAPSHOT}]))
            (folder / "context.json").write_text(json.dumps(dict(records=company.records("cash"), aliases={})))
            def call(args):
                return json.dumps(dict(id=1, method="tools/call",
                                       params=dict(name=company.SNAPSHOT, arguments=args))) + "\n"
            valid = dict(cui=company.CUI)
            stdin = call(dict(cui="91234002")) + call(dict(valid, extra=True)) + call(valid) + call(valid)
            result = subprocess.run([sys.executable, "-I", "-B", str(script)], input=stdin, cwd=folder,
                                    check=True, capture_output=True, text=True)
            replies = [json.loads(line)["result"] for line in result.stdout.splitlines()]
            self.assertEqual([r["isError"] for r in replies], [True, True, False, True])
            self.assertNotIn(company.CUI, (folder / "events.jsonl").read_text())
            self.assertEqual({p.name for p in folder.glob("input-*")}, {"input-value", "input-extra"})
            self.assertTrue(all(p.stat().st_size == 0 for p in folder.glob("input-*")))


if __name__ == "__main__":
    unittest.main()
