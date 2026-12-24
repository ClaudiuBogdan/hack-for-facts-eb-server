"""Offline checks for the same synthetic aggregates used by both models."""
import unittest

from cohesion import TOOLS
from test_members import call


def results(*args):
    return [r["structuredContent"] for r in call(*[(TOOLS[0], a) for a in args], entry="cohesion")]


class CohesionTests(unittest.TestCase):
    def test_tied_leaders_with_opposite_support(self):
        row, = results(dict(billKey="7401"))
        self.assertEqual([(r["groupName"], r["cohesionIndex"], r["forPct"]) for r in row["items"]],
                         [("Est", 1, 100), ("Vest", 1, 0), ("Pin", 0, 50)])
        self.assertIn("tied", row["summary"])
        self.assertEqual(row["link"], "https://example.test/parlament/proiecte/7401/voturi")

    def test_split_undefined_and_missing_are_distinct(self):
        both, one, missing = results(dict(billKey="7402"), dict(billKey="7402", group="Tei"),
                                     dict(billKey="7402", group="tei"))
        self.assertEqual([r["cohesionIndex"] for r in both["items"]], [0, None])
        self.assertEqual(one["items"], both["items"][1:])
        self.assertEqual(one["query"]["group"], "Tei")
        self.assertIn("neither higher nor lower", both["summary"])
        self.assertIn("neither higher nor lower", one["summary"])
        self.assertIn("No matching group data", missing["summary"])
        self.assertNotIn("highest", one["summary"])
        self.assertEqual(missing["items"], [])
        self.assertNotIn("link", missing)

    def test_ranking_excludes_only_undefined_groups(self):
        sparse, ranked, unscored = results(dict(billKey="7404"), dict(billKey="7405"), dict(billKey="7406"))
        self.assertIn("neither higher nor lower", sparse["summary"])
        self.assertIn("absentPct means did not vote", sparse["summary"])
        self.assertEqual([(i["forPct"], i["absentPct"], i["cohesionIndex"]) for i in sparse["items"]],
                         [(1, 99, 1), (0, 0, None)])
        self.assertIn("neither higher nor lower", ranked["summary"])
        self.assertEqual([(i["groupName"], i["cohesionIndex"]) for i in ranked["items"]],
                         [("Vale", 0.6), ("Deal", 0), ("Lac", None)])
        self.assertIn("the index is null", unscored["summary"])
        self.assertNotIn("tied", unscored["summary"])
        self.assertEqual([i["cohesionIndex"] for i in unscored["items"]], [None, None])

    def test_two_nonempty_scopes_do_not_establish_their_intersection(self):
        bill = {"billKey": "7403", "group": "Sud"}
        window = {"chamber": "senat", "from": "2023-03-03", "to": "2023-03-03", "group": "Sud"}
        whole, day, mixed = results(bill, window, {**bill, **window})
        self.assertEqual([whole["query"], day["query"]], [bill, window])
        self.assertEqual([r["items"][0]["cohesionIndex"] for r in (whole, day)], [1, 0])
        self.assertNotIn("link", day)
        self.assertEqual(mixed["errorCode"], "INVALID_INPUT")
        self.assertNotIn("items", mixed)

    def test_pooled_zero_despite_two_unanimous_votes(self):
        first, last = "2023-03-01", "2023-03-02"
        days = [{"chamber": "senat", "group": "Nord", "from": a, "to": b}
                for a, b in [(first, first), (last, last), (first, last)]]
        rows = results(*days)
        self.assertEqual([r["query"] for r in rows], days)
        self.assertEqual([(i["voteCount"], i["forPct"], i["cohesionIndex"])
                          for r in rows for i in r["items"]], [(1, 100, 1), (1, 0, 1), (2, 50, 0)])
        self.assertIn("pooled", rows[-1]["summary"])
        self.assertNotIn("highest", rows[-1]["summary"])
        self.assertNotIn("link", rows[-1])

    def test_no_silent_broadening(self):
        for extra in ({"chamber": "senat"}, {"from": "2023-03-01"}, {"to": "2023-03-02"}):
            mixed, = results(dict(billKey="7403", **extra))
            self.assertEqual(mixed["errorCode"], "INVALID_INPUT")
            self.assertNotIn("items", mixed)
        for extra in ({"party": "Sud"}, {"year": 2023}, {"group": ""}, {"group": "  "}, {"from": ""}):
            row, = call((TOOLS[0], dict(billKey="7403", **extra)), entry="cohesion")
            self.assertTrue(row["isError"])
