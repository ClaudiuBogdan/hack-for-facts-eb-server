"""Fixed bilingual cells plus operational failures. No model or database required."""
import unittest
from copy import deepcopy
from decimal import Decimal

from period_evidence import cited_periods
from trial_evidence import assess_attempt, balance_table, displayed_ron

KEY = [("810001", "-140000", "0"), ("810002", "20000", "120000")]
SITE = "https://fixture.invalid"


def reply(cui, start, end):
    def link(year):
        return (f"{SITE}/entities/{cui}?period=YEAR&year={year}&report_type=DETAILED"
                "&normalization=total&currency=RON&inflation_adjusted=false&show_period_growth=false")
    return dict(ok=True, kind="timeseries", link=link(2025),
                meta=dict(unit="RON", fromLink=link(2023), linkPeriod="2025"),
                query=dict(cui=cui, yearFrom=2023, yearTo=2025, frequency="YEAR",
                           metric="BALANCE", normalization="TOTAL", reportType="EXECUTION_DETAILED"),
                items=[dict(period=dict(year=y), periodLabel=str(y), amount=a)
                       for y, a in [(2023, start), (2025, end)]])


def table(lang, first, second):
    a, b = first["meta"]["fromLink"], first["link"]
    c, d = second["meta"]["fromLink"], second["link"]
    if lang == "en":
        return f"""| Rank | CUI | 2023 balance (lei) | 2025 balance (lei) | Increase (lei) |
|---|---|---:|---:|---:|
| 1 | 810001 | [−140,000]({a}) | [0]({b}) | +140,000 |
| 2 | 810002 | [20,000]({c}) | [120,000]({d}) | +100,000 |"""
    return f"""| Loc | CUI | Sold 2023 (lei) | Sold 2025 (lei) | Variație 2025 − 2023 (lei) |
|---|---|---:|---:|---:|
| 1 | 810001 | [−140.000]({a}) | [0]({b}) | +140.000 |
| 2 | 810002 | [20.000]({c}) | [120.000]({d}) | +100.000 |"""


class ClaimsTest(unittest.TestCase):
    def setUp(self):
        self.rows = [reply(*key) for key in KEY]

    def test_separators_and_precision(self):
        for lang, valid, invalid in [
            ("en", ["20,000", "20,000.00", "20 000", "20\u202f000", "20000"], "20.000"),
            ("ro", ["20.000", "20.000,00", "20\u00a0000", "20 000", "20000"], "20,000")
        ]:
            for literal in valid:
                self.assertEqual(displayed_ron(literal, lang), 20000)
            self.assertIsNone(displayed_ron(invalid, lang))
            for bad in ["2 00 00", "1_000", "1e2", "1 000\u202f000", "NaN", "١٢", None, True]:
                self.assertIsNone(displayed_ron(bad, lang))
        self.assertEqual(displayed_ron("−9.007.199.254.740.992,01", "ro"), Decimal("-9007199254740992.01"))
        self.assertIsNone(displayed_ron("20.000", "unknown"))

    def test_cell_amount_and_link_are_independent(self):
        for lang, printed, wrong in [("en", "20,000", "200.00"), ("ro", "20.000", "200,00")]:
            def assess(text):
                return balance_table(text, lang, KEY, self.rows)
            text = table(lang, *self.rows)
            self.assertEqual(assess(text.replace("&", "&amp;"))["result"], "pass")
            altered = assess(text.replace("[" + printed + "]", "[" + wrong + "]"))
            self.assertEqual((altered["result"], altered["correct_destinations"],
                              altered["supported_cells"]), ("fail", 4, 3))
            self.assertEqual(assess(text.replace("[0]", "[1]"))["result"], "fail")
            self.assertEqual(assess(text.replace("810002 |", "810003 |"))["result"], "fail")
            self.assertEqual(assess(text.replace("+100", "-100"))["result"], "fail")
            a, b = self.rows[1]["link"], self.rows[1]["meta"]["fromLink"]
            swapped = text.replace(a, "_TEMP_").replace(b, a).replace("_TEMP_", b)
            self.assertEqual(cited_periods(self.rows[1], swapped, SITE), {"2023", "2025"})
            self.assertEqual(assess(swapped), dict(result="fail", correct_amounts=4, correct_deltas=2,
                                                   correct_destinations=2, supported_cells=2, correct_ranks=2))
            for bad in ["prose", text.replace("(lei)", "(EUR)"), text.replace(printed, "1 00 00")]:
                self.assertEqual(assess(bad), {"result": "needs_review"})

    def test_rank_is_independent_of_grounding_and_a_cui_counts_only_once(self):
        for language in ("ro", "en"):
            header, divider, first, last = table(language, *self.rows).splitlines()
            switched = last.replace("| 2 |", "| 1 |"), first.replace("| 1 |", "| 2 |")
            answer = "\n".join((header, divider, *switched))
            self.assertEqual(balance_table(answer, language, KEY, self.rows), dict(
                result="fail", correct_amounts=4, correct_deltas=2, correct_destinations=4,
                supported_cells=4, correct_ranks=0))
            repeated = "\n".join((header, divider, first, switched[1]))
            result = balance_table(repeated, language, KEY, self.rows)
            self.assertEqual((result["result"], result["supported_cells"]), ("fail", 2))

    def test_malformed_rows_always_need_review(self):
        for lang in ("ro", "en"):
            text = table(lang, *self.rows)
            header, divider, first, last = text.splitlines()
            malformed = first.replace("[0]", "[?]")
            for a, b in [(first, malformed), (malformed, first),
                         (first, malformed.replace("810001", "800000"))]:
                result = balance_table("\n".join((header, divider, a, b)), lang, KEY, self.rows)
                self.assertEqual(result, {"result": "needs_review"})
            self.assertEqual(balance_table(None, lang, KEY, self.rows), {"result": "needs_review"})
            with self.assertRaises(ValueError):
                balance_table(text, lang, [KEY[0], KEY[0]], self.rows)

    def test_scope_and_cross_call_evidence(self):
        text = table("en", *self.rows)
        for field in [dict(metric="EXPENSE"), dict(mainCreditorCui="100"), dict(excludeTransfers=True)]:
            other = deepcopy(self.rows)
            other[1]["query"].update(field)
            self.assertEqual(balance_table(text, "en", KEY, other)["supported_cells"], 2)
        conflicting = reply("810002", "20000", "119999")
        self.assertEqual(balance_table(text, "en", KEY, self.rows + [conflicting])["supported_cells"], 3)
        self.assertEqual(balance_table(text, "en", KEY, [])["supported_cells"], 0)


class AttemptsTest(unittest.TestCase):
    def test_absence_is_distinct_from_malformed_input(self):
        for invalid in [None, dict(calls={}), dict(answer=False)]:
            with self.assertRaises(ValueError):
                assess_attempt(invalid, lambda calls, answer: None)
        row = assess_attempt(dict(calls=None, answer=None), lambda calls, answer: None)
        self.assertEqual(row["state"], "no_call")

    def test_keep_every_slot_and_recompute_only_from_usable_calls(self):
        response = dict(observation=dict(code="ok", content=reply(*KEY[0])))
        failed = dict(observation=dict(code="INVALID_INPUT", content={"ok": False}))
        cases = [
            (dict(started=False), "no_start", 0, False),
            (dict(status="timeout", calls=[{}]), "timeout", 1, False),
            (dict(status="runtime"), "runtime", 0, False),
            (dict(interrupted=True, calls=[response]), "interrupted", 0, False),
            (dict(listed=False), "missing_catalog", 0, False),
            (dict(over_limit=1), "over_limit", 0, False),
            (dict(answer="No tool"), "no_call", 0, False),
            (dict(calls=[failed, None]), "all_failed", 2, False),
            (dict(calls=[response, failed]), "no_answer", 1, False),
            (dict(calls=[failed, response], answer="Returned"), "delivered", 1, True),
        ]
        for trace, state, errors, after in cases:
            with self.subTest(state=state):
                row = assess_attempt(trace, lambda calls, _: [c["observation"]["content"]["kind"] for c in calls])
                self.assertEqual((row["state"], row["errors"], row["success_after_error"]), (state, errors, after))
                self.assertEqual(row["evidence"], ["timeseries"] if response in trace.get("calls", []) else [])
                self.assertEqual(row["calls"], row["successes"] + row["errors"])
                self.assertNotIn("recovered", row)
