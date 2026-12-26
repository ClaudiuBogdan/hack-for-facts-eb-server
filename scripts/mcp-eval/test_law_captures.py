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

    def test_repeated_year_keeps_the_cited_record_and_source(self):
        for case in DATA["laws"]:
            law = case["law"]
            year = int(law.split("/")[1])
            filters = {"year": {"eq": year}}
            rows, trace = replay((ACT, dict(citation="Legea " + law)),
                                 (SEARCH, dict(q="Legea " + law, filter=filters, channel="docs")),
                                 (SEARCH, dict(q="Law " + law, filter=filters, channel="auto")),
                                 panel=PANEL)
            self.assertEqual([e["code"] for _, e in trace], ["ok"] * 3)
            for row in rows[1:]:
                self.assertEqual(row["query"]["filter"], filters)
                hit, = row["item"]["acts"]
                self.assertEqual(hit["act"]["actId"], rows[0]["item"]["actId"])
                self.assertEqual(hit["provenance"]["sourceUrl"], PORTAL + case["page"])
                self.assertEqual(row["meta"]["actsTotal"], 1)
                self.assertTrue(row["meta"]["totalsExhaustive"])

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


class YearFilterTests(unittest.TestCase):
    def test_reference_totals_in_both_languages(self):
        from law_pilot import amendment_question
        for lang, prefix in [("ro", "Legea "), ("en", "Law ")]:
            for law, count in [("544/2001", 8), ("52/2003", 6)]:
                citation = prefix + law
                self.assertIn(citation, amendment_question(law, lang))
                (detail,), trace = replay((ACT, dict(citation=citation)), panel="amendments")
                self.assertEqual(trace[0][1]["code"], "ok")
                self.assertEqual(detail["item"]["amendedAfterPublication"], count)
                self.assertEqual(detail["meta"]["versionProvenance"]["amendedAfterPublication"], count)
                self.assertIn("references across all dates", detail["meta"]["amendedAfterPublicationUnit"])

    def test_exact_identity_and_available_version_are_separate(self):
        from test_members import call
        for law, expected, latest, loaded in [("544/2001", "170805", "2024-05-10", True),
                                             ("52/2003", "52115", "2022-03-02", False)]:
            for prefix in ("Law ", "Legea "):
                query = dict(q=prefix + law, channel="docs", limit=3,
                             filter={"year": {"eq": int(law.split("/")[1])}})
                search, detail = call((SEARCH, query), (ACT, dict(actId=expected)), entry="year-search")
                hit, = search["structuredContent"]["items"]
                self.assertEqual(hit["act"]["actId"], expected)
                self.assertEqual(hit["provenance"]["latestConsolidationDate"], latest)
                self.assertIs(hit["provenance"]["latestConsolidationLoaded"], loaded)
                self.assertEqual(detail["structuredContent"]["link"], "https://transparenta.eu/legislation/acts/" + expected)

                source = PORTAL + "282142" if loaded else None
                self.assertEqual(hit["provenance"]["sourceUrl"], source)
                self.assertEqual(detail["structuredContent"]["meta"]["versionProvenance"]["sourceUrl"], source)
                for response in (search, detail):
                    self.assertNotIn("undefined", response["content"][0]["text"])

    def test_missing_year_and_uncovered_year_are_different(self):
        from test_members import call
        query = dict(q="Law 52/2003", channel="docs", limit=3)
        plain, conflict = call((SEARCH, query), (SEARCH, dict(query, filter={"year": {"eq": 2004}})),
                               entry="year-search")
        self.assertEqual(plain["structuredContent"]["items"][0]["act"]["actId"], "52115")
        self.assertFalse(conflict["structuredContent"]["ok"])
        self.assertNotIn("items", conflict["structuredContent"])

    def test_baseline_first_hits_can_be_checked_by_id(self):
        from test_members import call
        first = [("173519", "rectificare", "f149632"), ("185842", "lege", "f161091")]
        records = call(*[(ACT, dict(actId=key)) for key, _, _ in first], entry="year-search")
        for (key, kind, document), result in zip(first, records, strict=True):
            detail = result["structuredContent"]
            self.assertEqual(detail["item"]["actId"], key)
            self.assertEqual(detail["item"]["actType"], kind)
            self.assertEqual(detail["item"]["canonicalDocumentId"], document)
            self.assertEqual(detail["link"], "https://transparenta.eu/legislation/acts/" + key)
