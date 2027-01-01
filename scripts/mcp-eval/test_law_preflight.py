"""Offline reachability for the pinned law panels. Run directly for a JSONL gap report."""
import json
import unittest
from urllib.parse import parse_qs, urlsplit

from law_evidence import ACT, LINEAGE, NODE, PLAN, PUBLICATION, REFERENCES, SEARCH
from law_holdout import DATA, prompts, require
from legislation_advanced import advanced
from legislation_cases import pilot
from legislation_records import legal_result
from test_law_evidence import replay

PANELS = ("law-evidence", "law-control", "law-paths")


def fixture_gap(row, event):
    """Stop for review on a new hit, rejection, empty result or ambiguous response."""
    require(event["code"] == "unmodeled" and row["ok"] is False
            and row["errorCode"] == "INVALID_INPUT" and not {"item", "items", "link"} & row.keys(),
            "Replay coverage changed. Recheck the returned evidence before scoring.")
    return event["code"]


def entry_points(case):
    citation = "Legea " + case["law"]
    return {
        "docs": (SEARCH, dict(q=citation, channel="docs")),
        "card": (ACT, dict(citation=citation)),
        "sections_ro": (SEARCH, dict(q=prompts(case, "ro")["first"], channel="sections")),
        "sections_en": (SEARCH, dict(q=prompts(case, "en")["first"], channel="sections")),
        "out": (REFERENCES, dict(citation=citation, direction="out")),
    }


def preflight(panel):
    laws = DATA["laws"]
    # Separate batches keep every replay within the original four-call limit.
    plans = [entry_points(case) for case in laws]
    docs, doc_trace = replay(*(plan.pop("docs") for plan in plans), panel=panel)
    for case, calls, doc, (tool, doc_event) in zip(laws, plans, docs, doc_trace, strict=True):
        require(tool == SEARCH, "Unexpected document probe")
        rows, trace, catalog = replay(*calls.values(), panel=panel, include_catalog=True)
        probes = {"docs": fixture_gap(doc, doc_event)}
        for key, row, (name, event) in zip(calls, rows, trace, strict=True):
            require(name == calls[key][0], "Unexpected trace order")
            probes[key] = fixture_gap(row, event)
        schemas = {tool["name"]: tool["inputSchema"] for tool in catalog["tools"]}
        blocked = {name: sorted(schemas[name]["required"]) for name in (NODE, PUBLICATION, LINEAGE)}
        # Neither selector can identify the edition. The holdout never returned
        # a documentId, even for an article whose number the reader knows.
        require(blocked == {NODE: ["documentId"], PUBLICATION: ["actId"], LINEAGE: ["actId"]},
                "Check whether a downstream tool can now accept a citation directly.")
        require({"path", "articleNumber"} <= schemas[NODE]["properties"].keys(),
                "Recheck the node selectors before scoring the holdout.")
        yield dict(panel=panel, law=case["law"], probes=probes, missingInputs=blocked,
                   stages=dict.fromkeys(("first", "followup", "combined"), "not_scorable"))


class PreflightTests(unittest.TestCase):
    def test_real_cases_have_no_scoring_path(self):
        for panel in PANELS:
            with self.subTest(panel=panel):
                report = list(preflight(panel))
                self.assertEqual(len(report), 3)
                for case in report:
                    self.assertEqual(case["missingInputs"][NODE], ["documentId"])
                    self.assertEqual(list(case["probes"].values()), ["unmodeled"] * 5)
                    self.assertEqual(list(case["stages"].values()), ["not_scorable"] * 3)

    def test_older_response_projections_have_no_holdout_matches(self):
        records, _ = pilot(False)
        advanced(records)
        for case in DATA["laws"]:
            for name, args in entry_points(case).values():
                with self.subTest(law=case["law"], tool=name):
                    self.assertEqual(legal_result(records, name, args), (None, None))

    def test_positive_controls_are_separate_from_holdout_evidence(self):
        for panel in PANELS:
            with self.subTest(panel=panel):
                (card, search, node, links), trace = replay(*PLAN["article"], panel=panel)
                (publication, lineage, outgoing), follow = replay(
                    *PLAN["followup"], (REFERENCES, dict(actId=card["item"]["actId"], direction="out")),
                    panel=panel)
                self.assertEqual([event["code"] for _, event in trace + follow[:2]], ["ok"] * 6)
                with self.assertRaises(ValueError):
                    fixture_gap(card, trace[0][1])
                self.assertEqual(fixture_gap(outgoing, follow[2][1]), "unmodeled")
                body, annex = search["item"]["sections"]
                self.assertNotEqual(body["nodePath"], annex["nodePath"])
                self.assertEqual(body["actId"], card["item"]["actId"])
                self.assertEqual(body["documentId"], card["item"]["canonicalDocumentId"])
                self.assertIsNone(body["snippet"])
                self.assertEqual(body["portalDeepLink"], card["link"])
                self.assertEqual(node["items"][0]["path"], body["nodePath"])
                self.assertNotIn("text", node["items"][0])
                self.assertEqual(urlsplit(node["link"]).path, urlsplit(card["link"]).path)
                self.assertEqual(parse_qs(urlsplit(node["link"]).query),
                                 dict(doc=[json.dumps(body["documentId"])], nod=[json.dumps(body["nodePath"])]))
                self.assertEqual(links["link"], card["link"] + "#act-references-in-heading")
                self.assertEqual(publication["link"], card["link"] + "#act-publication-heading")
                self.assertIsNone(publication["item"]["issue"])
                self.assertEqual(lineage["item"]["actId"], card["item"]["actId"])
                vote, = lineage["item"]["votes"]
                self.assertEqual(vote["resolutionStatus"], "linked")
                self.assertTrue(vote["link"].endswith("/camera/cdep%3A815"))


if __name__ == "__main__":
    for panel in PANELS:
        for record in preflight(panel):
            print(json.dumps(record))
