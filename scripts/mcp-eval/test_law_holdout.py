"""Offline adversarial review controls. No model or sibling checkout required."""
import unittest

from answer_review import decision
from law_holdout import DATA, check, expected, prompts
from law_evidence import PLAN

LAWS = DATA["laws"]


def reviewed(case):
    return dict(expected(case), citedPage=case["page"])


class HoldoutTests(unittest.TestCase):
    def test_questions_share_the_same_tasks_and_do_not_supply_answers(self):
        self.assertEqual(len(LAWS), 3)
        self.assertEqual(len({case["page"] for case in LAWS}), 3)
        for case in LAWS:
            self.assertNotIn(case["law"], PLAN["citation"])
            self.assertEqual(len(bytes.fromhex(case["sha256"])), 32)
            for lang in ("ro", "en"):
                q = prompts(case, lang)
                self.assertEqual(q["combined"], q["first"] + " " + q["followup"])
                self.assertIn(case["law"], q["first"])
                self.assertNotIn(case["law"], q["followup"])
                for key in ("issue", "page", "published", "target", "sha256"):
                    self.assertNotIn(case[key], q["combined"])

    def test_missing_edition_or_wrong_provision_cannot_pass_on_a_correct_link(self):
        for case in LAWS:
            good = reviewed(case)
            self.assertEqual(check(case, "combined", good), [])
            self.assertEqual(check(case, "first", good), [])
            self.assertEqual(check(case, "followup", good, previous=good), [])
            for version in (None, "current", "amended"):
                self.assertIn("edition", check(case, "first", dict(good, edition=version)))
            self.assertIn("target", check(case, "first", dict(good, target=case["law"])))
            self.assertIn("citation", check(case, "first", dict(good, citedPage=None)))

    def test_wrong_law_handoff_and_missing_first_stage_are_blocked(self):
        a, b = map(reviewed, LAWS[:2])
        for prior in (None, b):
            self.assertIn("handoff", check(LAWS[0], "followup", a, previous=prior))
        self.assertIn("page", check(LAWS[0], "followup", b, previous=a))
        missed = check(LAWS[0], "first", dict(a, edition=None))
        self.assertEqual(decision(not missed, "supported"), "blocked")
        self.assertEqual(decision(True, None), "unresolved")

    def test_law_date_and_quoted_issue_are_not_publication_metadata(self):
        for case in LAWS[:2]:
            good = reviewed(case)
            swap = dict(good, issue=good["citedIssue"], published=good["citedDate"],
                        citedIssue=good["issue"], citedDate=good["published"])
            self.assertEqual(check(case, "combined", swap), ["citedDate", "citedIssue", "issue", "published"])
            self.assertEqual(check(case, "combined", dict(good, published=case["date"])), ["published"])

    def test_repeated_definition_requires_two_distinct_occurrences(self):
        case = LAWS[2]
        good = reviewed(case)
        left, right = good["locations"]
        self.assertNotEqual(left, right)
        self.assertEqual(check(case, "first", dict(good, locations=[right, left])), [])
        for locators in ([left], [right], [left, left], [left, "id_artA11"]):
            self.assertEqual(check(case, "first", dict(good, locations=locators)), ["locations"])

    def test_adoption_is_neither_a_tally_nor_proof_of_no_vote(self):
        vote = DATA["voteControl"]
        for case in LAWS:
            good = reviewed(case)
            for tally in ("no_vote", 0, vote["for"], vote["bill"]):
                self.assertIn("chamberTally", check(case, "followup", dict(good, chamberTally=tally), good))
        annex = LAWS[2]
        self.assertIn("unrelatedVote", check(annex, "combined", dict(reviewed(annex), unrelatedVote="linked")))
