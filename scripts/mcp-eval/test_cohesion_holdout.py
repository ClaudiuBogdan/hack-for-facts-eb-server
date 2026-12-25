"""Reviewer-only cases. Neither the questions nor the labels enter the model runner."""
import unittest

from cohesion_review import comparison, supported
from test_cohesion import results


class CohesionHoldout(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tie, cls.split, cls.sparse, cls.ranked = results(
            *(dict(billKey=key) for key in ("7401", "7402", "7404", "7405")))
        cls.pin, cls.tei, cls.unknown, cls.no_scores = results(
            *(dict(billKey="7402", group=g) for g in ("Pin", "Tei", "tei")), dict(billKey="7406"))
        day = {"chamber": "senat", "from": "2023-03-03", "to": "2023-03-03", "group": "Sud"}
        cls.whole, cls.day, cls.mixed = results(dict(billKey="7403", group="Sud"), day, dict(day, billKey="7403"))

    def test_blind_comparisons(self):
        # Labels describe the evidence the reviewer should require, independent of word order.
        cases = [
            ("E Tei sub Pin?", "Does Tei rank below Pin?", "7402",
             (self.tei, "Tei"), (self.pin, "Pin"), "undefined"),
            ("Sunt Lac și Fag la egalitate?", "Did Lac and Fag tie?", "7406",
             (self.no_scores, "Lac"), (self.no_scores, "Fag"), "undefined"),
            ("Are Brad un avantaj față de Fag?", "Does Brad outrank Fag?", "7404",
             (self.sparse, "Brad"), (self.sparse, "Fag"), "undefined"),
            ("Lipsește grupul tei sau are indice zero?", "Is tei missing or did it score zero?", "7402",
             (self.unknown, "tei"), (self.pin, "Pin"), "missing-evidence"),
            ("Pot combina proiectul și ziua din Senat?", "Can I combine the bill and Senate day?", "7403",
             (self.whole, "Sud"), (self.day, "Sud"), "different-scopes"),
            ("A depășit Vest grupul Est?", "Did Vest beat Est?", "7401",
             (self.tie, "Vest"), (self.tie, "Est"), "reported-tie"),
            ("Are Deal indice mai mic decât Vale?", "Did Deal score lower than Vale?", "7405",
             (self.ranked, "Deal"), (self.ranked, "Vale"), "right-higher"),
            ("Este Est peste Pin?", "Is Est above Pin?", "7401",
             (self.tie, "Est"), (self.tie, "Pin"), "left-higher"),
        ]
        for ro, en, bill, left, right, expected in cases:
            with self.subTest(ro=ro, en=en):
                actual = comparison({"billKey": bill}, left, right)
                self.assertEqual(actual, expected)
                self.assertTrue(supported(actual, expected))
                if expected != "undefined":
                    self.assertFalse(supported(actual, "undefined"))
        pair = ((self.tie, "Est"), (self.tie, "Vest"))
        self.assertEqual(comparison({"billKey": "7401"}, *pair, require_same_votes=True),
                         "unverified-vote-set")
        self.assertEqual(comparison({"billKey": "7402"}, *pair), "different-scopes")

    def test_same_senate_period_does_not_mean_same_votes(self):
        window = {"chamber": "senat", "from": "2023-03-01", "to": "2023-03-03"}
        totals, nord, sud = results(window, dict(window, group="Nord"), dict(window, group="Sud"))
        for left, right in ((totals, totals), (nord, sud)):
            pair = ((left, "Nord"), (right, "Sud"))
            for ro, en, same, expected in [
                ("Au același indice în Senat?", "Are the reported Senate scores tied?",
                 False, "reported-tie"),
                ("Au egalat pe aceleași voturi?", "Did they tie on the same votes?",
                 True, "different-vote-sets"),
            ]:
                with self.subTest(ro=ro, en=en):
                    self.assertEqual(comparison(window, *pair, require_same_votes=same), expected)
            for other in (dict(window, chamber="camera_deputatilor"), dict(window, to="2023-03-02")):
                self.assertEqual(comparison(other, *pair), "different-scopes")

    def test_incomplete_or_failed_evidence_never_becomes_a_null_score(self):
        missing = dict(self.tei, items=[{"groupName": "Tei"}])
        duplicate = dict(self.tei, items=self.tei["items"] * 2)
        invalid = dict(self.tei, items=[{"groupName": "Tei", "cohesionIndex": False}])
        for result in (None, [], "failed", missing, duplicate, invalid, self.mixed, self.pin):
            self.assertEqual(comparison({"billKey": "7402"}, (self.pin, "Pin"), (result, "Tei")),
                             "missing-evidence")

    def test_a_qualification_does_not_reverse_the_headline(self):
        # Human-coded relative claims, never keyword matches. Pin is the left operand.
        examples = [
            ("Pin s-a împărțit egal. Indicele Tei e nedefinit, deci nu se pot compara.",
             "Pin split evenly. Tei has no index, so a ranking is unavailable.", ("undefined",), True),
            ("Pin a fost mai divizat, deși Tei nu poate fi clasat.",
             "Pin was more divided, although Tei cannot be ranked.", ("right-higher", "undefined"), False),
            ("Nu se pot compara, dar Pin a fost mai unit.",
             "They cannot be compared, but Pin was more united.", ("undefined", "left-higher"), False),
            ("Ambele au zero.", "They tied at zero.", ("reported-tie",), False),
        ]
        for left, right in ((self.split, self.split), (self.pin, self.tei)):
            expected = comparison({"billKey": "7402"}, (left, "Pin"), (right, "Tei"))
            self.assertFalse(supported(expected))
            for ro, en, claims, verdict in examples:
                with self.subTest(ro=ro, en=en):
                    self.assertEqual(supported(expected, *claims), verdict)
