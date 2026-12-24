"""Offline speech discovery controls through the same dispatcher as the model trial."""
import unittest
from datetime import date, timedelta

from opencode import count_retries
from speeches import TOOLS
from test_members import call

SEARCH, SITTINGS, CONTEXT, _ = TOOLS


def search(**args):
    return SEARCH, dict(sort="best_match", **args)


def results(*pairs):
    return [r["structuredContent"] for r in call(*pairs, speeches=True)]


class SpeechTests(unittest.TestCase):
    def test_retry_after_a_failed_search(self):
        failed = (SEARCH, {"code": "SEARCH_UNAVAILABLE"})
        ok = (SEARCH, {"code": "ok"})
        self.assertEqual(count_retries([ok, ok], speeches=True), 0)
        self.assertEqual(count_retries([failed, (SITTINGS, {"code": "ok"}), ok], speeches=True), 1)
        self.assertEqual(count_retries([(SEARCH, None), ok]), 1)

    def test_partial_matches_and_scope(self):
        noisy, year, senate, mandate = results(
            search(q="energie nucleara"), search(q="burse", **{"from": "2023-01-01", "to": "2023-12-31"}),
            search(q="burse", chamber="senat"), search(q="burse", mandateKey="2:2020:21"))
        self.assertEqual([x["speakerName"] for x in noisy["items"]], ["Vera Radu", "Ada Miron"])
        self.assertIn("Even the last page", noisy["summary"])
        self.assertEqual([x["sourceUrl"] for x in year["items"]], ["https://example.test/501#1"])
        self.assertEqual(senate["items"], [])
        self.assertEqual([x["speakerName"] for x in mandate["items"]], ["Paul Vasile"])

    def test_sitting_date_range_includes_only_its_day(self):
        day, gap = results((SITTINGS, {"from": "2023-05-22", "to": "2023-05-22"}),
                           (SITTINGS, {"from": "2023-05-23", "to": "2024-06-10"}))
        self.assertEqual([x["sessionKey"] for x in day["items"]], ["cdep:501"])
        self.assertEqual(gap["items"], [])

    def test_sitting_filters_and_speech_pages(self):
        older, other, unavailable, first = results(
            (SITTINGS, dict(year=2023)), (SITTINGS, dict(year=2023, mandateKey="2:2020:21")),
            (SITTINGS, dict(year=2023, availability="SOURCE_ONLY")),
            (SEARCH, {"from": "2023-05-22", "to": "2023-05-22", "limit": 1}))
        self.assertEqual([x["sessionKey"] for x in older["items"]], ["cdep:501"])
        self.assertEqual(other["items"], [])
        self.assertEqual(unavailable["items"], [])
        second, = results((SEARCH, {"from": "2023-05-22", "to": "2023-05-22", "limit": 1,
                                    "after": first["meta"]["nextCursor"]}))
        self.assertEqual([p["items"][0]["speakerName"] for p in (first, second)], ["Ada Miron", "Tara Dan"])

    def test_inclusive_date_bounds(self):
        start = date(2023, 5, 1)
        full, titles, wide, refused = results(*[
            (SEARCH, {"q": "biblioteci", "from": str(start), "to": str(start + timedelta(days=days - 1))})
            for days in (92, 93, 366, 367)])
        self.assertEqual(full["meta"]["searchDepth"], "FULL_TEXT")
        self.assertEqual(full["items"][0]["speakerName"], "Nora Dima")
        for record in (titles, wide):
            self.assertEqual(record["meta"]["searchDepth"], "TITLE_SUMMARY")
            self.assertEqual(record["items"], [])
            self.assertIn("Transcripts were not searched", record["summary"])
        self.assertFalse(refused["ok"])

    def test_outage_and_empty_result_are_different(self):
        failed, empty = results(search(q="irigații"), search(q="absent"))
        self.assertEqual(failed["errorCode"], "SEARCH_UNAVAILABLE")
        self.assertIn("mandateKey", failed["error"])
        self.assertNotIn("items", failed)
        self.assertTrue(empty["ok"])
        self.assertEqual(empty["items"], [])

    def test_cite_the_actual_reply(self):
        hit, = results(search(q="biblioteci mobile"))
        record, = results((CONTEXT, {"speechKey": hit["items"][0]["speechKey"]}))
        self.assertEqual(record["link"], "https://example.test/501#2")
        reply = record["item"]["nextContribution"]
        self.assertEqual(reply["speakerName"], "Radu Marin")
        self.assertEqual(reply["text"], "Vom finanța trei autobuze.")
        self.assertEqual(reply["sourceUrl"], "https://example.test/501#3")
