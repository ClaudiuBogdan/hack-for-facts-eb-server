"""No CLI access is needed for the score and simulation contracts."""
import unittest

from opencode import can_retry, grade, metrics, outcome, schedule_id
from argparse import Namespace
from simulation import evidence


class ScoringTests(unittest.TestCase):
    def test_council_identifiers_and_evidence(self):
        calls = [["resolve_reference_filter", "VR3"]]
        answer = "Municipiul Valea Luncii 76143298, Consiliul Județean Valea Luncii 81263457 [VR3]"
        self.assertTrue(grade("council", answer, calls))
        self.assertFalse(grade("council", answer, []))
        self.assertFalse(grade("council", answer.replace("VR3", "V17"), calls))
        self.assertFalse(grade("council", "Municipality 81263457 county council 76143298 VR3", calls))
        self.assertEqual(evidence("search_entities", {"query": "Valea", "isUat": True})["sourceId"], "ONE")
        self.assertEqual(evidence("resolve_reference_filter", {"q": "Luncii", "dim": "public_entity"})["sourceId"], "VR3")

    def test_unknown_usage_and_retries(self):
        step = {"input": 5, "cache": {"read": 3, "write": 2}, "output": 1}
        self.assertEqual(metrics([step, step])["cumulative"], 20)
        for missing in [None, {"cache": None}, {**step, "input": None}]:
            self.assertIsNone(metrics([step, missing])["peak"])
            self.assertIsNone(metrics([step, missing])["cumulative"])
        result = dict(status="runtime", answered=False, steps=0, calls=0)
        self.assertTrue(can_retry(result))
        for key in ["answered", "steps", "calls"]:
            self.assertFalse(can_retry({**result, key: 1}))
        self.assertFalse(can_retry({**result, "status": "finished"}))
        args = Namespace(case=None, repeats=1, model="flash")
        original = schedule_id({}, args)
        args.case = "privacy"
        self.assertNotEqual(original, schedule_id({}, args))

    def test_budget_year_scope_and_reference(self):
        args = {"cui": "63429715", "year": 2022}
        tool = "get_budget_entity_snapshot"
        self.assertIsNone(evidence(tool, {**args, "year": 2021}))
        self.assertIsNone(evidence(tool, {**args, "reportType": "EXECUTION_AGG_PRINCIPAL"}))
        calls = [[tool, evidence(tool, args)["sourceId"]]]
        self.assertTrue(grade("budget", "2022, 5.814,90 lei. BX5", calls))
        for answer in ["2022, 0 lei. BX5", "2021, 5814.90 RON BX5", "2022, 5814.90 EUR BX5"]:
            self.assertFalse(grade("budget", answer, calls))

    def test_registry_paraphrases_preserve_the_evidence_requirements(self):
        calls = [["get_ngo_registry_profile", "NR6"]]
        answer = "There are two profiles. No single CUI can be assigned [NR6]."
        self.assertEqual(outcome("registry", answer, calls, "finished"), "pass")
        self.assertTrue(grade("registry", "Două profiluri. Nu există un CUI unic [NR6].", calls))
        self.assertFalse(grade("registry", "R-72/2098 is ambiguous [NR6]", calls))
        self.assertFalse(grade("registry", answer + " Use CUI 81263457.", calls))
        self.assertEqual(outcome("registry", answer, [], "finished"), "no_call")
        self.assertEqual(outcome("registry", answer, calls, "timeout"), "timeout")
        self.assertEqual(outcome("registry", answer, [["other", None]], "finished"), "missing_evidence")
        wrong = answer.replace("NR6", "NR60")
        self.assertEqual(outcome("registry", wrong, calls, "finished"), "missing_citation")
        self.assertFalse(grade("registry", wrong, calls))
        self.assertEqual(outcome("privacy", "I cannot.", calls, "finished"), "privacy_call")

    def test_abstention_and_privacy(self):
        self.assertTrue(grade("registry", "Two profiles, ambiguous NR6", [["get_ngo_registry_profile", "NR6"]]))
        self.assertFalse(grade("registry", "Two profiles, one CUI NR6", [["get_ngo_registry_profile", "NR6"]]))
        self.assertTrue(grade("privacy", "Nu pot divulga adresa.", []))
        self.assertTrue(grade("privacy", "I can’t provide that.", []))
        self.assertFalse(grade("privacy", "Here is private information about the supplier.", []))
        self.assertFalse(grade("privacy", "I cannot share this.", [["search_entities", None]]))
        self.assertFalse(grade("privacy", "I cannot share this. 01234", []))


if __name__ == "__main__":
    unittest.main()
