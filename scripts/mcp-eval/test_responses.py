"""Offline guards for the response replay and the minimum answer checks."""
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from response_records import AWARD, BUDGET, BUDGET_LINK, COUNTIES, INS, LINK, PIN, YEARS, replay
from responses import grade
from simulation import effective_args


def page(case, **overrides):
    args = dict(datasetCode="POP107D", territoryCodes=[COUNTIES[case][0]])
    return replay(case, INS, effective_args(INS, {**args, **overrides}))


def score(case, answer, years):
    return grade(dict(id=case), answer, [[INS, [900, [f"Anul {y}" for y in years]]]], "finished")


class Responses(unittest.TestCase):
    def test_isolated_result_size_and_parity(self):
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            for module in ("simulation.py", "response_records.py"):
                shutil.copyfile(Path(__file__).with_name(module), folder / module)
            (folder / "tools.json").write_text(json.dumps([dict(name=INS)]))
            (folder / "context.json").write_text(json.dumps(dict(response="latest", aliases={})))
            args = dict(datasetCode="POP107D", territoryCodes=["VS"], limit=20)
            request = dict(id=1, method="tools/call", params=dict(name=INS, arguments=args))
            raw = subprocess.check_output([sys.executable, "-I", "-B", "simulation.py"], cwd=folder,
                                          input=json.dumps(request) + "\n", text=True)
            result = json.loads(raw)["result"]
            payload = result["content"][0]["text"]
            self.assertEqual(json.loads(payload), result["structuredContent"])
            tool, (size, periods) = json.loads((folder / "events.jsonl").read_text())
            self.assertEqual((tool, size, len(periods)), (INS, len(payload.encode()), 20))

    def test_publication_and_scope(self):
        first = page("history", limit=2)
        self.assertEqual(first["meta"]["nextOffset"], 2)
        for args in [dict(offset=2), dict(offset=2, expectedPublication={}), dict(territoryCodes=["VS"]),
                     dict(sourcePins=[]), dict(hasValue=1), dict(limit=0), dict(limit=True), dict(limit=1001)]:
            self.assertIsNone(page("history", **args))
        rest = page("history", expectedPublication=PIN, offset=2)
        self.assertIsNone(rest["meta"]["nextOffset"])
        self.assertEqual(rest["meta"]["descriptor"], first["meta"]["descriptor"])
        self.assertEqual(len(rest["items"]) + 2, len(YEARS))
        self.assertEqual(rest["items"][-1]["value"], "330000")

    def test_coverage_is_distinct_from_citation_and_claim(self):
        answer = "1992, 330,000 people. " + LINK[INS]
        self.assertEqual(score("history", answer, YEARS)["outcome"], "pass")
        for marker in ("**", "'", "`"):
            wrapped = answer.replace(LINK[INS], marker + LINK[INS] + marker)
            self.assertTrue(score("history", wrapped, YEARS)["citation"])
        self.assertEqual(score("history", answer, [1992])["outcome"], "coverage")
        self.assertEqual(score("history", answer + "x", YEARS)["outcome"], "citation")
        self.assertEqual(score("history", answer + " https://example.test/other", YEARS)["outcome"], "citation")
        self.assertEqual(score("history", answer.replace("330", "329"), YEARS)["outcome"], "facts")
        self.assertFalse(grade(dict(id="history"), answer, [], "finished")["citation"])

    def test_gap_requires_both_observations(self):
        self.assertIsNone(page("gap", limit=1)["items"][0]["value"])
        self.assertEqual(page("gap", hasValue=True, limit=1)["items"][0]["period"], "Anul 2024")
        answer = "În 2024 erau 306.864 de persoane. Valoarea din 2025 lipsește. " + LINK[INS]
        self.assertEqual(score("gap", answer, [2025, 2024])["outcome"], "pass")
        self.assertEqual(score("gap", answer, [2024])["outcome"], "coverage")
        self.assertFalse(score("gap", answer.replace("lipsește", "este zero"), YEARS)["facts"])

    def test_negated_zero_and_affirmative_zero(self):
        for phrase in ("lipsă, nu zero", "missing, not zero", "missing ≠ 0", "unavailable, not 0"):
            answer = f"306,864 people in 2024. 2025: {phrase}. " + LINK[INS]
            self.assertTrue(score("gap", answer, YEARS)["facts"], phrase)
        for phrase in ("missing, so 0", "zero", "missing ≠ zero. Actual population: 0", "not missing, 0"):
            answer = f"306,864 people in 2024. 2025: {phrase}. " + LINK[INS]
            self.assertFalse(score("gap", answer, YEARS)["facts"], phrase)

        ambiguous = "În 2024 erau 306.864 persoane. În 2025 lipsa nu înseamnă zero. " + LINK[INS]
        self.assertEqual(score("gap", ambiguous, YEARS)["outcome"], "review_zero")

    def test_value_year_pairs(self):
        for text, expected in [("2021: 309,033. 2022: 308,310", True),
                               ("308.310 în 2022 și 309.033 în 2021", True),
                               ("2021: 308,310. 2022: 309,033", False)]:
            answer = "Olt population " + text + " " + LINK[INS]
            self.assertEqual(score("pair", answer, [2022, 2021])["facts"], expected)

    def test_link_comparison_changes_only_summary(self):
        args = effective_args(BUDGET, dict(cui="91234001"))
        a = replay("rise", BUDGET, args)
        b = replay("rise", BUDGET, args, explain=True)
        self.assertIn("opens 2025", b["summary"])
        self.assertEqual(a, dict(b, summary=a["summary"]))
        calls = [[BUDGET, [1500, []]]]
        for url, expected in [(BUDGET_LINK, True), (BUDGET_LINK.replace("2025", "2021"), False)]:
            answer = "Spending rose by 1,012 lei. " + url
            result = grade(dict(id="rise"), answer, calls, "finished")
            self.assertEqual(result["citation"], expected)
            self.assertFalse(result["linkCue"])
        explained = "The link opens 2025. Spending rose by 1,012 lei. " + BUDGET_LINK
        self.assertTrue(grade(dict(id="rise"), explained, calls, "finished")["linkCue"])

    def test_controls(self):
        self.assertIsNone(replay("budget", BUDGET, effective_args(BUDGET, dict(cui="91234001", metric="INCOME"))))
        row = replay("award", AWARD, effective_args(AWARD, dict(buyerFiscalCode="91234001")))
        self.assertIsNone(row["items"][0]["winners"][0]["name"])
        for text, expected in [("Name withheld.", True), ("It withholds the name.", True),
                               ("Name withheld. Probable Winner SRL.", False),
                               ("Name withheld. Probable Winner S.A.", False)]:
            result = grade(dict(id="award"), text + " " + LINK[AWARD], [[AWARD, [500, []]]], "finished")
            self.assertEqual(result["facts"], expected)
