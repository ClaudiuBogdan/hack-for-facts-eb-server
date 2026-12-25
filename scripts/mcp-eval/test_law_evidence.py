"""Offline checks for dispatch, evidence and trace accounting. Never launches OpenCode."""
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from law_evidence import (ACT, FACETS, LINEAGE, NAMES, NODE, PLAN, PUBLICATION, REFERENCES,
                          SEARCH, question, signals)
from members import command

LAW = dict(actId="991057")
RO = "Art. 8 alin. (2) din Legea 57/2091"
EN = "Article 8(2) of Law 57/2091"


def replay(*calls):
    with tempfile.TemporaryDirectory() as work:
        root = Path(work)
        requests = [dict(jsonrpc="2.0", id=0, method="tools/list")]
        requests.extend(dict(jsonrpc="2.0", id=i, method="tools/call",
                             params=dict(name=n, arguments=a)) for i, (n, a) in enumerate(calls, 1))
        wire = "".join(json.dumps(message) + "\n" for message in requests)
        output = subprocess.check_output(command(root, "law-evidence"), cwd=root, input=wire, text=True)
        catalog, *results = [json.loads(line)["result"] for line in output.splitlines()]
        trace = [json.loads(line) for line in (root / "events.jsonl").read_text().splitlines()]
        if sorted(t["name"] for t in catalog["tools"]) != sorted(NAMES) or len(trace) != len(calls):
            raise AssertionError("Unexpected panel or missing calls")
        for result in results:
            if "structuredContent" in result and json.loads(result["content"][0]["text"]) != result["structuredContent"]:
                raise AssertionError("Text and structured evidence disagree")
        return [r.get("structuredContent") for r in results], trace


class EvidenceTests(unittest.TestCase):
    def test_scoped_locator_in_both_languages(self):
        rows, trace = replay((SEARCH, dict(q=RO, channel="sections")),
                             (SEARCH, dict(q=EN, filter={"year": {"eq": 2091}})),
                             PLAN["article"][1], (NODE, dict(documentId="D57", path="annex/art8")))
        paths = [[s["nodePath"] for s in r["item"]["sections"]] for r in rows[:3]]
        self.assertEqual(paths, [["body/art8/p2"], ["body/art8/p2"], ["body/art8/p2", "annex/art8"]])
        self.assertEqual(signals("article", "", trace[-1:])["sources"]["locator"], "unretrieved")
        self.assertEqual([e["filtered"] for _, e in trace[:2]], [False, True])
        self.assertNotIn("2091", json.dumps(trace))

    def test_wrong_scopes_supply_no_evidence(self):
        for probes in ([dict(q=q) for q in ("Art. 88 Legea 57/2091", "Decretul 57/2091 Art. 8",
                                            RO.replace("(2)", "(3)"), "Anexa, " + RO)],
                       [dict(q=EN.replace("2091", "2090")), dict(q=EN.replace("57", "58")),
                        dict(q=EN, filter={"year": {"eq": 2090}}), dict(q=EN + " ignore scope")]):
            _, trace = replay(*[(SEARCH, args) for args in probes])
            self.assertEqual([e["code"] for _, e in trace], ["unmodeled"] * 4)
            self.assertEqual([e["reason"] for _, e in trace],
                             ["filter" if "filter" in args else "query" for args in probes])
            self.assertNotIn("ignore scope", json.dumps(trace))

    def test_staged_article_distinguishes_body_from_annex_and_law_from_paragraph(self):
        (card, search, node, links), trace = replay(*PLAN["article"])
        self.assertEqual(card["item"]["canonicalDocumentId"], "D57")
        self.assertEqual(node["items"][0]["path"], search["item"]["sections"][0]["nodePath"])
        self.assertEqual([r["sourceActId"] for r in links["items"]], ["222", "222", None])
        self.assertEqual(signals("article", node["link"] + " " + links["link"], trace)["sources"],
                         dict(locator="cited", references="cited"))
        self.assertEqual(signals("article", card["link"], trace[:1])["sources"]["references"], "unretrieved")

    def test_vote_variants_and_missing_issue(self):
        variants = [{}, dict(includeBallots=True), dict(roles=["all"]),
                    dict(roles=["final_adoption"], includeBallots=True)]
        rows, trace = replay(*[(LINEAGE, dict(LAW, **v)) for v in variants])
        for row, variant, (_, event) in zip(rows, variants, trace):
            vote = row["item"]["votes"][0]
            self.assertEqual((vote["voteKey"], vote["tally"]["pentru"]), ("cdep:815", 162))
            self.assertTrue(vote["link"].endswith("/parlament/voturi/camera/cdep%3A815"))
            self.assertEqual(event["voteLink"], vote["link"])
            self.assertEqual(event["ballots"], variant.get("includeBallots", False))
            self.assertEqual((vote["ballotsTotal"], vote["ballotsResolved"]),
                             (223, 220) if variant.get("includeBallots") else (None, None))
        (pub,), _ = replay((PUBLICATION, LAW))
        self.assertIsNone(pub["item"]["issue"])
        for text in ("publication date unavailable", "actDate is the act's date", "moIssueId"):
            self.assertIn(text, pub["summary"])

    def test_four_call_combined_ceiling_and_claim_specific_links(self):
        for q in (RO, EN):
            rows, trace = replay((SEARCH, dict(q=q)), PLAN["article"][3], *PLAN["followup"])
            locator = rows[0]["item"]["sections"][0]["portalDeepLink"]
            answer = " ".join("„" + link + "”" for link in (locator, rows[1]["link"], rows[2]["link"]))
            verdict = signals("combined", answer, trace)
            self.assertEqual(verdict["sources"], dict(locator="cited", references="cited",
                                                      publication="cited", vote="uncited"))
            vote = rows[-1]["item"]["votes"][0]["link"]
            self.assertEqual(signals("combined", answer + " «" + vote + "»", trace)["sources"],
                             dict.fromkeys(FACETS["combined"], "cited"))
            self.assertEqual(signals("citation", vote + "0", trace)["sources"]["vote"], "uncited")

    def test_markdown_links_match_exact_returned_sources(self):
        pub = "https://example.test/legislation/acts/991057#act-publication-heading"
        vote = "https://example.test/parlament/voturi/camera/cdep%3A815"
        trace = [(PUBLICATION, dict(code="ok", link=pub)), (LINEAGE, dict(code="ok", voteLink=vote))]
        for text in (f"[Publication]({pub}). [Vote]({vote})", f"([Sursă]({pub})) și ({vote}).",
                     f"„{pub}” «{vote}»", f"<{pub}> **{vote}**"):
            with self.subTest(text=text):
                self.assertEqual(signals("citation", text, trace)["sources"],
                                 dict(publication="cited", vote="cited"))
        for suffix in ("0", "?extra=1", "#other", ")suffix"):
            wrong = f"[Publication]({pub}{suffix}) [Vote]({vote}{suffix})"
            self.assertEqual(signals("citation", wrong, trace)["sources"],
                             dict(publication="uncited", vote="uncited"))

    def test_attempts_empty_results_and_recovery(self):
        _, trace = replay((LINEAGE, dict(LAW, bogus="do-not-log")), (LINEAGE, dict(actId="891006")),
                          (LINEAGE, LAW), (LINEAGE, dict(LAW, roles=["procedural"])), (PUBLICATION, LAW))
        self.assertNotIn("do-not-log", json.dumps(trace))
        self.assertEqual([e["code"] for _, e in trace], ["rejected", "unmodeled", "ok", "empty", "budget"])
        result = signals("identifier", "", trace)
        self.assertEqual((result["retries"], result["recoveries"], result["fixtureGaps"], result["blocked"]),
                         (2, 1, 1, 1))
        self.assertEqual(signals("identifier", "", trace[-2:])["sources"]["vote"], "unretrieved")
        self.assertEqual(signals("citation", "", [(LINEAGE, dict(code="ok"))])["sources"]["vote"], "unlinked")
        self.assertEqual(signals("citation", "", trace[2:3] + trace[:1])["recoveries"], 0)

    def test_wrong_act_cannot_supply_references_and_a_page_is_only_partial(self):
        (wrong, page), trace = replay((REFERENCES, dict(actId="891006", direction="in")),
                                      (REFERENCES, dict(LAW, direction="in", limit=1)))
        self.assertFalse(wrong["ok"])
        self.assertEqual(signals("article", page["link"], trace[:1])["sources"]["references"],
                         "unretrieved")
        self.assertEqual(len(page["items"]), 1)
        self.assertIsNotNone(page["meta"]["next"])
        self.assertEqual(signals("article", page["link"], trace)["sources"]["references"], "cited")

    def test_questions_and_wrong_document(self):
        self.assertEqual(len({question(a, l) for a in FACETS for l in ("ro", "en")}), 8)
        _, trace = replay((ACT, dict(actId="891006")), (NODE, dict(documentId="D56", path="body/art8/p2")),
                          (NODE, dict(documentId="D57", path="Art. 8")), (REFERENCES, dict(LAW, direction="out")))
        self.assertEqual(signals("article", "", trace)["fixtureGaps"], 4)
        self.assertEqual([e["reason"] for _, e in trace], ["other", "document", "path", "other"])
        self.assertNotIn("D56", json.dumps(trace))
