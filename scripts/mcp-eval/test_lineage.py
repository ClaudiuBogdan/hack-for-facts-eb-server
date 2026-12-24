"""Law-to-vote evidence through the same kernel dispatcher used by the models."""
import unittest

from lineage import TOOLS
from test_members import call


def results(*args):
    return [r["structuredContent"] for r in call(*[(TOOLS[0], a) for a in args], entry="lineage")]


class LineageTests(unittest.TestCase):
    def test_vote_pages_keep_each_chambers_bill_and_tally(self):
        both, = results(dict(actId="91001", includeBallots=True))
        self.assertEqual(both["link"], "https://example.test/legislation/acts/91001")
        self.assertIn("2 distinct votes", both["summary"])
        self.assertNotIn("7100", both["summary"])
        senate, chamber = both["item"]["votes"]
        self.assertEqual((senate["billKey"], senate["tally"]["pentru"]), ("senat:73-2023", 61))
        self.assertEqual((chamber["billKey"], chamber["tally"]["pentru"]), ("7100", 168))
        self.assertEqual(senate["link"], "https://example.test/parlament/voturi/senat/senat%3A812")
        self.assertEqual(chamber["link"], "https://example.test/parlament/voturi/camera/cdep%3A813")
        self.assertEqual((senate["ballotsResolved"], senate["ballotsTotal"]), (75, 77))

    def test_role_filter_is_different_from_missing_mapping(self):
        finals, all_roles, unknown = results(dict(actId="91002"), dict(actId="91002", roles=["all"]),
                                           dict(actId="91003"))
        self.assertEqual(finals["item"]["votes"], [])
        self.assertIn("none match", finals["summary"])
        self.assertIn("procedural cdep:814", all_roles["summary"])
        self.assertIn("unreported for / 0 against", all_roles["summary"])
        self.assertIsNone(all_roles["item"]["votes"][0]["ballotsTotal"])
        self.assertNotIn("item", unknown)
        self.assertNotIn("link", unknown)
        self.assertIn("unknown", unknown["summary"])

    def test_repeated_vote_preserves_both_edges(self):
        row, = results(dict(actId="91004"))
        self.assertEqual(len(row["item"]["bills"]), 2)
        self.assertEqual([x["voteKey"] for x in row["item"]["votes"]], ["cdep:815", "cdep:815"])
        self.assertIn("2 links to 1 distinct vote.", row["summary"])

    def test_rejects_misplaced_chamber(self):
        response, = call((TOOLS[0], dict(actId="91001", chamber="senat")), entry="lineage")
        self.assertTrue(response["isError"])
