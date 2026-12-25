"""Check the frozen replay against the archived pages and public lineage observations."""
import unittest
from law_evidence import ACT, LINEAGE, NODE, PUBLICATION, REFERENCES, SEARCH
from law_holdout import DATA, PORTAL, romanian
from law_pilot import questions, schedule
from test_law_evidence import replay

PANEL = "law-captures"


class CaptureTests(unittest.TestCase):
    def test_scoped_evidence_within_two_calls_per_turn(self):
        for case, (plx, senate) in zip(DATA["laws"], [("55", "5"), ("335", "308"), ("401", "472")], strict=True):
            citation = "Legea nr. " + case["law"]
            (card, search), _ = replay((ACT, dict(citation=citation)), (SEARCH, dict(q=citation)), panel=PANEL)
            law = card["item"]
            self.assertEqual(law["canonical"]["sourceUrl"], PORTAL + case["page"])
            self.assertEqual(law["canonical"]["publicationRaw"],
                             f"MONITORUL OFICIAL nr. {case['issue']} din {romanian(case['published'])}")
            self.assertEqual(card["meta"]["versionProvenance"]["versionKind"], "original")
            self.assertEqual(search["item"]["acts"][0]["act"]["actId"], law["actId"])
            ref = dict(actId=law["actId"])
            (linked, pub), events = replay((LINEAGE, ref), (PUBLICATION, ref), panel=PANEL)
            self.assertEqual(linked["item"]["actId"], law["actId"])
            self.assertIsNone(pub["item"]["issue"])
            self.assertEqual(events[1][1], dict(code="ok", id=law["actId"]))
            bills = linked["item"]["bills"]
            self.assertEqual([b["plxNumber"] for b in bills if b["plxNumber"]], [plx])
            self.assertEqual([b["senateNumber"] for b in bills if b["senateNumber"]], [senate])
            if case["law"] == "300/2013":
                vote, = linked["item"]["votes"]
                self.assertEqual((vote["chamber"], vote["voteDate"]), ("senat", "2013-09-30"))
                self.assertEqual([vote["tally"][k] for k in ("pentru", "impotriva", "abtinere")], [109, 3, 0])
                self.assertIn("/senat/senat%3A", vote["link"])
            else:
                self.assertEqual(linked["item"]["votes"], [])
                self.assertTrue(linked["item"]["caveats"])

    def test_gaps_do_not_repair_a_wrong_law_or_imply_no_vote(self):
        rows, trace = replay((ACT, dict(citation="Law 143/2012")), (ACT, dict(actId="52342")),
                             (LINEAGE, dict(actId="139986")), (ACT, dict(citation="Legea 57/2091")), panel=PANEL)
        self.assertEqual([e["code"] for _, e in trace], ["ok", "ok", "gap", "gap"])
        self.assertEqual(rows[1]["item"]["actNumber"], "300")

    def test_english_exact_lookup_does_not_discard_constraints(self):
        for case in DATA["laws"]:
            law = case["law"]
            rows, trace = replay((ACT, dict(citation="Law " + law)), (ACT, dict(citation="Law No. " + law)),
                                 (SEARCH, dict(q="Law " + law)), (ACT, dict(citation="Legea " + law)),
                                 panel=PANEL)
            self.assertEqual([e["code"] for _, e in trace], ["ok"] * 4)
            self.assertEqual({e["id"] for _, e in trace}, {rows[3]["item"]["actId"]})
            self.assertEqual(rows[0]["meta"]["versionProvenance"]["sourceUrl"], PORTAL + case["page"])
        _, trace = replay((ACT, dict(citation="Law 143/2012 art. 9")),
                          (SEARCH, dict(q="Law 143/2012", filter={"year": {"eq": 2013}})),
                          (SEARCH, dict(q="Law 143/2012", channel="sections")),
                          (ACT, dict(citation="Law 143/2012 and Law 300/2013")), panel=PANEL)
        self.assertTrue(all("id" not in e for _, e in trace))

    def test_locations_and_roles(self):
        rows, events = replay(*[(NODE, dict(documentId="f46143", path=p)) for p in ("r23", "r41")],
                         (REFERENCES, dict(actId="52342", direction="out")),
                         (LINEAGE, dict(actId="52342", roles=["all"], includeBallots=True)), panel=PANEL)
        self.assertEqual([e for _, e in events[:2]], [dict(code="ok", id="209228")] * 2)
        self.assertNotEqual(rows[0]["link"], rows[1]["link"])
        self.assertEqual(rows[2]["items"][0]["sourceDocumentId"], "153510")
        self.assertEqual(rows[3]["item"]["votes"][0]["ballotsTotal"], 112)

    def test_paired_schedule(self):
        jobs = list(schedule())
        self.assertEqual(len(set(jobs)), 24)
        self.assertEqual(sum(len(list(questions(law, lang, arm))) for law, lang, _, arm in jobs), 36)
        for i in range(0, 24, 2):
            self.assertEqual(jobs[i][:3], jobs[i+1][:3])
            self.assertNotEqual(jobs[i][3], jobs[i+1][3])

    def test_correct_links_require_the_matching_result_in_time(self):
        from law_review import summarize
        card = "https://transparenta.eu/legislation/acts/52342"
        def turn(answer, *calls):
            return dict(answer=answer, status="finished", usage=dict(peak=3, cumulative=5, output=1),
                        calls=calls, retries=0, elapsedMs=10)
        right = (ACT, dict(code="ok", id="52342"))
        other = (ACT, dict(code="ok", id="42008"))
        linked = (LINEAGE, dict(code="ok", id="52342", votes=1))
        record = dict(law="300/2013", split=True, turns=[turn(card, other), turn(card, right, linked)])
        result = summarize(record)
        self.assertFalse(result["editionLink"])
        self.assertFalse(result["fileLink"])
        self.assertFalse(result["voteLink"])
        self.assertEqual((result["peak"], result["cumulative"]), (3, 10))
        record["turns"][0] = turn(card + "1", right)
        self.assertFalse(summarize(record)["editionLink"])
        record["turns"][0] = turn(card, right)
        self.assertTrue(summarize(record)["editionLink"])
