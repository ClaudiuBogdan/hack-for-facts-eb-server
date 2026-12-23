import json
import unittest

from arguments_eval import HELP, SHORT, jobs_for
from arguments_report import read_blocks, report
from routing import FIXTURES
from simulation import equivalent, recovery_hint


class ArgumentsTests(unittest.TestCase):
    def setUp(self):
        self.cases = json.loads((FIXTURES / "arguments.json").read_text())

    def test_controls(self):
        time, law, ins, buyer, judge, town = HELP
        for name, defaults, negatives in [
            (time, dict(normalization="TOTAL", reportType="EXECUTION_DETAILED", frequency="YEAR", metric="EXPENSE"),
             [dict(cui="999"), dict(metric="BALANCE"), dict(frequency="MONTH"),
              dict(normalization="TOTAL_EURO"), dict(reportType="EXECUTION_AGG_PRINCIPAL"), dict(currency="RON")]),
            (ins, dict(limit=200, offset=0, classificationValueCodes=["TOTAL"]),
             [dict(offset=1), dict(datasetCode="Y"), dict(sourcePins=[]), dict(hasValue=True)]),
            (buyer, dict(sort="awardDayDesc", page=1, pageSize=20),
             [dict(page=2), dict(page=True), dict(sort="amountDesc"), {"from": "2025-01-01"}]),
            (judge, dict(limit=None), [dict(dim="sourceSystem"), dict(limit=1)]),
            (town, dict(limit=10), [dict(dim="entity"), dict(limit=None)]),
        ]:
            args = self.cases[name][0]["args"]
            self.assertTrue(equivalent(name, args, {**args, **defaults}))
            for bad in negatives:
                self.assertFalse(equivalent(name, args, {**args, **bad}), (name, bad))
        args = self.cases[law][1]["args"]
        inner = {k: v[0] for k, v in args["input"].items()}
        self.assertTrue(equivalent(law, args, dict(input=dict(inner, unit="THOUSAND_LEI"))))
        for bad in [dict(unit="RON"), dict(measureYears=2024), dict(creditTypes="BUDGET_CREDITS"),
                    dict(funds="HEALTH_INSURANCE"), dict(unknown=None)]:
            self.assertFalse(equivalent(law, args, {"input": {**inner, **bad}}))
        self.assertFalse(equivalent(ins, dict(sourcePins=[]), dict(sourcePins=[], classificationValueCodes=["TOTAL"])))

    def test_sufficiency(self):
        for name, cases in self.cases.items():
            for case in cases:
                if isinstance(case["record"], list):
                    size = len(case["record"])
                    key = "pageSize" if name.startswith("list_") else "limit"
                    args = case["args"]
                    for n, ok in [(size, True), (size+1, True), (size-1, False), (1001, False), (True, False)]:
                        self.assertEqual(equivalent(name, args, dict(args, **{key: n}), size), ok)
                    self.assertFalse(equivalent(name, args, dict(args, **{key: size}, extra=1), size))

    def test_recovery_does_not_echo_values(self):
        schema = dict(properties={"dim": {"enum": ["status"]}}, required=["dim"])
        for args in ({}, {"dim": "private"}, {"private": "private", "dim": "status"}):
            self.assertNotIn("private", recovery_hint(schema, args))

    def test_report_requires_the_full_paired_schedule(self):
        name = "get_budget_timeseries"
        header = dict(tools=[name], models=["flash", "glm"], arms="A", jobs=12,
                      repeat=1, fingerprint="a"*64)
        rows = [dict(index=i+1, model=("flash","glm")[i%2], example=i//4+1, repeat=1,
                     language=("ro","en")[(i//2)%2], arm="A", case=name, attempt=1,
                     outcome="pass", passed=True, firstTargetHit=True, equivalentInput=False,
                     sufficientInput=False, status="finished", selected=True, firstEvidence=True,
                     evidence=True, cited=True, fact=True, interpretation=True, calls=1, retries=0,
                     first=50, peak=70, cumulative=120, cached=0, output=10) for i in range(12)]
        def summarize(values):
            return list(report(read_blocks(iter([header, *values]))))
        self.assertEqual(summarize(rows)[0]["primary"], 12)
        for bad in (rows[:-1], rows[::-1], rows * 2, [dict(rows[0], evidence=False), *rows[1:]],
                    [rows[0], dict(header, fingerprint="b"*64), *rows[1:]]):
            with self.assertRaises(ValueError):
                summarize(bad)

    def test_balanced(self):
        panels = json.loads((FIXTURES / "routing.json").read_text())
        tools = []
        for panel in panels.values():
            for name in panel["questions"]:
                fields = {k: {} for k in (*HELP.get(name, {}), *SHORT.get(name, {}))}
                if name == "get_budget_approved_totals":
                    fields = {"input": {"properties": fields}}
                tools.append(dict(name=name, description="Sort by date (newest first by default) or amount.", inputSchema=dict(properties=fields)))
        jobs = list(jobs_for(tools, self.cases, panels, HELP, 3, "ABCDE"))
        self.assertEqual(len(jobs), 540)
        for i in range(0, len(jobs), 5):
            block = jobs[i:i+5]
            self.assertEqual({job["arm"] for job, _ in block}, set("ABCDE"))
            self.assertEqual(len({job["question"] for job, _ in block}), 1)
            for job, _ in block:
                self.assertEqual(job["context"]["hints"], job["arm"] in "DE")
