"""Check the staged route's arguments against the existing synthetic law projections."""
import json
import unittest
from pathlib import Path

from legislation_advanced import advanced
from legislation_cases import BASE, pilot
from legislation_records import legal_result

PLAN = json.loads((Path(__file__).resolve().parents[2] /
                   "tests/fixtures/mcp-eval/law-stages.json").read_text())


def verified_id(card, sections, node):
    """Fixture-specific evidence check. Neither the citation nor the article number is a join key."""
    law = card.get("item", {})
    key, doc = law.get("actId"), law.get("canonicalDocumentId")
    if (card.get("ok") is False or law.get("displayCitation") != PLAN["citation"]
            or not isinstance(key, str) or not key.isdecimal() or not doc):
        return None
    matches = [s for s in sections if s.get("actId") == key and s.get("documentId") == doc
               and s.get("nodePath") == node["path"] and s.get("nodeLabel") == "Art. 8 alin. (2)"]
    return key if len(matches) == 1 and node["documentId"] == doc else None


class LawStageTests(unittest.TestCase):
    def setUp(self):
        self.records, _ = pilot(False)
        advanced(self.records)
        card, search, self.node, self.edges = PLAN["article"]
        self.card = self.read(card, "law")
        self.sections = self.read(search, "section")["item"]["sections"]

    def read(self, call, expected):
        label, result = legal_result(self.records, *call)
        self.assertEqual(label, expected)
        return result

    def test_scoped_evidence_is_partial_even_when_all_six_calls_match(self):
        key = verified_id(self.card, self.sections, self.node[1])
        self.assertEqual(key, "991057")
        paragraph = self.read(self.node, "paragraph")
        self.assertEqual(paragraph["items"][0]["path"], self.node[1]["path"])
        self.assertNotIn("text", paragraph["items"][0])
        self.assertEqual(self.edges[1]["actId"], key)
        links = self.read(self.edges, "edges")
        self.assertIsNotNone(links["meta"]["next"])
        self.assertEqual([x["sourceActId"] for x in links["items"]], ["222", "222", None])
        publication, lineage = PLAN["followup"]
        for call in (publication, lineage):
            self.assertEqual(call[1], {"actId": key})
        gazette = self.read(publication, "publication")
        self.assertEqual(gazette["items"][0]["actId"], key)
        self.assertEqual(gazette["link"], BASE + key + "#act-publication-heading")
        self.assertTrue(gazette["item"]["coverage"]["gaps"])
        self.assertIsNone(gazette["item"].get("issue"))
        votes = self.read(lineage, "vote")
        self.assertEqual(votes["link"], BASE + key)
        self.assertEqual(votes["item"]["votes"][0]["role"], "final_adoption")

    def test_handoff_requires_a_single_matching_main_text_location(self):
        body, annex = self.sections
        for changes in ({"actId": "891006"}, {"documentId": "earlier"}, {"nodePath": annex["nodePath"]}):
            self.assertIsNone(verified_id(self.card, [dict(body, **changes)], self.node[1]))
        for hits in ([], [annex], [body, body]):
            self.assertIsNone(verified_id(self.card, hits, self.node[1]))
        for citation in ("Codul burselor", "Legea 58/2091", "Legea 57/2090"):
            _, card = legal_result(self.records, "get_legal_act", {"citation": citation})
            self.assertIsNotNone(card)
            self.assertIsNone(verified_id(card, self.sections, self.node[1]))
