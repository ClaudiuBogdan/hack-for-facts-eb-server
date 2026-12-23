"""Offline controls. These require neither OpenCode nor network access."""
import hashlib
import json
import unittest

from answer_review import decision
from legislation import FIXTURE, TOOLS, assess, observed, report_for
from metadata import catalog
from legislation_advanced import advanced
from legislation_cases import BASE, PANEL, PILOT, pilot
from legislation_records import legal_result

CARD = "get_legal_act"
SEARCH = "search_legal_acts"
PUB = "find_act_publications"


class LegislationTests(unittest.TestCase):
    def setUp(self):
        self.records, self.cases = pilot(False)
        self.cases.update(advanced(self.records))

    def test_observed_panel(self):
        fixture = json.loads(FIXTURE.with_name("legislation.json").read_text())
        panel = observed(catalog()["tools"], fixture["observed"])
        rows = {tool["name"]: tool for tool in panel if tool["name"] in TOOLS}
        # Fingerprint of the 17 public definitions sampled on 23 December 2026.
        self.assertEqual(hashlib.sha256(json.dumps(rows, sort_keys=True).encode()).hexdigest(),
                         "6508ad49f63650d8d5cfca596ca26ec15c1a73dfc8cc30c5e59c0f61a0f6b2d3")
        self.assertEqual(set(fixture["variant"]), {PUB})

    def test_questions_and_evidence(self):
        fixture = json.loads(FIXTURE.with_name("legislation.json").read_text())
        self.assertEqual(len(self.cases), 18)
        self.assertEqual(set(self.cases), set(fixture["questions"]))
        self.assertEqual(set(PILOT), set(fixture["confirmation"]))
        self.assertEqual(set(TOOLS) - set(self.records), {"search_entities"})
        for fresh in (False, True):
            records, cases = pilot(True) if fresh else (self.records, self.cases)
            self.assertTrue(set(records).issubset((*PANEL, "browse_mo_issues") if fresh else TOOLS))
            labels = {row["label"] for rows in records.values() for row in rows}
            for key, (groups, _) in cases.items():
                self.assertTrue(all(set(group) <= labels for group in groups))
                pair = fixture["confirmation" if fresh else "questions"][key]
                self.assertEqual(len(set(pair)), 2)
                self.assertNotIn(BASE, str(pair))
                if fresh:
                    self.assertTrue(set(pair).isdisjoint(fixture["questions"][key]))

    def test_unsupported_is_not_a_negative_lookup(self):
        for name, args in [(CARD, dict(citation="law 571/2091")), (CARD, dict(actId=991057)),
                           (SEARCH, dict(q="Legea 57/2091", filter={"year": 2090})),
                           (SEARCH, dict(q="Order 17/2092", limit=1)), (PUB, dict(actId="991057", extra=True)),
                           ("get_legal_node", dict(documentId="D57"))]:
            self.assertEqual(legal_result(self.records, name, args), (None, None))
        self.assertEqual(legal_result(self.records, CARD, dict(citation="Law 58/2091"))[0], "missing")
        self.assertEqual(legal_result(self.records, SEARCH, dict(q="Law 58/2091"))[0], "near")

    def test_issue_identity(self):
        records, _ = pilot(True)
        _, publication = legal_result(records, PUB, dict(actId="887416"))
        _, issues = legal_result(records, "browse_mo_issues", dict(year=2087))
        event = publication["items"][0]
        self.assertNotIn("issueNumber", event)
        matching = [i for i in issues["items"] if i["moIssueId"] == event["moIssueId"]]
        self.assertEqual([i["issueNumber"] for i in matching], [263])
        self.assertNotEqual(matching[0]["issueDate"], event["actDate"])

    def test_scope_and_alternatives(self):
        for name, args, expected in [
            (CARD, dict(citation="Legea nr. 57/2091"), "law"),
            (CARD, dict(citation="Law 57 of 2091"), "law"),
            (CARD, dict(citation="Decretul 57/2091"), "decree"),
            (CARD, dict(citation="Law 57/2090"), "prior"),
            (CARD, dict(citation="57/2091"), "bare"),
            (SEARCH, dict(q="Codul burselor", includeHistorical=True), "aliases"),
            (SEARCH, dict(q="Scholarship Code"), "aliases"),
            (SEARCH, dict(q="burse", channel="sections"), "section"),
            (SEARCH, dict(q="Ordinul 17/2092", filter={"issuerSlug": {"in": ["educatie-test"]}}), "filtered"),
            ("get_legal_node", dict(documentId="D57", path="art. 8"), "noNode"),
            ("get_legal_node", dict(documentId="D57", path="body/art8/p2"), "paragraph"),
            ("get_legal_recent_changes", dict(undatedOnly=True), "undated"),
            ("get_legal_recent_changes", dict(since="2092-02-01", until="2092-02-29"), "feb"),
            (PUB, dict(actId="891004"), "decreePublication")
        ]:
            self.assertEqual(legal_result(self.records, name, args)[0], expected, args)

    def grade(self, case, calls, answer, steps=(), direct=True):
        job = dict(id=case, names=TOOLS, direct=direct, sources=self.cases[case][0],
                   context=dict(legislation=self.records),
                   operations=[("transparenta_"+n, i) for (n, _), i in zip(calls, steps)])
        return assess(job, answer, calls, "finished")

    def test_handoff_and_fragment(self):
        act = BASE+"991057"
        publication = act+"#act-publication-heading"
        calls = [(CARD, "law"), (PUB, "publication")]
        for steps, links, expected in [
            ([0, 1], act+" "+publication, "pass"),
            ([0, 0], act+" "+publication, "handoff"),
            ([0, 1], publication, "citation"),
            ([0, 1], act+" "+publication+" "+BASE+"891004", "citation")
        ]:
            result = self.grade("5a", calls, links, steps)
            self.assertEqual(result["outcome"], expected)
            self.assertEqual(decision(result["outcome"] == "pass", "unsupported_claim"),
                             "rejected" if expected == "pass" else "blocked")

    def test_only_returned_urls_and_markdown(self):
        link = BASE+"991057"
        for wrapped in ["**"+link+"**", "`"+link+"`", "[act]("+link+")", "<"+link+">"]:
            self.assertTrue(self.grade("1a", [(CARD, "law")], wrapped)["cited"])
        decoy, _ = legal_result(self.records, PUB, dict(actId="891004"))
        calls = [(CARD, "law"), (PUB, decoy)]
        self.assertFalse(self.grade("1a", calls, link+" "+BASE+"891006#act-publication-heading")["cited"])
        wrong = self.grade("2c", [(SEARCH, "orders"), (CARD, "other")], BASE+"992021", direct=False)
        self.assertFalse(wrong["cited"])

    def test_report_separates_seen_evidence_from_review(self):
        job = dict(id="1a", language="ro", arm="observed")
        row = dict(index=1, attempt=1, model="glm", case="1a", language="ro", arm="observed",
                   status="finished", outcome="pass", passed=True, evidence=True, cited=True,
                   firstEvidence=1, calls=1, hits=["law"], handoff=None, failedCalls=0, repeatReads=0,
                   retries=0, first=20, peak=30, cumulative=50, cached=0, output=12)
        header = dict(review=True)
        ratings = dict(index=1, review="incorrect_fact", decision="rejected")
        report = report_for([header, row, ratings], [("glm", job)], header)
        self.assertEqual(report["signals"]["evidence"], 1)
        self.assertEqual(report["all"]["supported"], 0)

    def test_review_and_identity(self):
        result = self.grade("2a", [], "Which issuer?")
        self.assertFalse(result["evidence"])
        self.assertEqual(result["outcome"], "pass")
        self.assertEqual(decision(True, None), "unresolved")
        wrong = self.grade("2c", [(SEARCH, "orders"), (CARD, "other")], BASE+"992021")
        self.assertEqual(wrong["outcome"], "citation")
        self.assertEqual(wrong["searchRank"], 2)
        self.assertEqual(self.grade("6a", [(CARD, "missing")], BASE+"991057")["outcome"], "citation")
        self.assertEqual(self.grade("1a", [(CARD, "law")], BASE+"9910579")["outcome"], "citation")
