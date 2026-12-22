"""Regression checks for the optional name, description and context comparison."""
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from metadata import ARMS, FIXTURE, checks, evaluate, schedule, variant
from metadata_records import SOURCE, TARGET, evidence
from summarize import summarize


class MetadataTests(unittest.TestCase):
    def setUp(self):
        self.fixture = json.loads(FIXTURE.read_text())
        self.before = self.fixture["before"]
        self.tools = [dict(name=name, title="New title", description="New text",
                           inputSchema={"type": "object"}, annotations=dict(readOnlyHint=True, title="New title"))
                      for name in self.before]

    def test_isolation(self):
        variants = {arm: variant(self.tools, self.before, arm) for arm in ARMS}
        for i, t in enumerate(self.tools):
            old = variants["original"][0][i]
            self.assertEqual(variants["description"][0][i], dict(old, description=t["description"]))
            renamed = variants["name"][0][i]
            self.assertEqual(dict(renamed, name=t["name"]), old)
            self.assertEqual(variants["name"][1][renamed["name"]], t["name"])
            for arm in ("wording", "guide", "prompt"):
                self.assertEqual(variants[arm][0][i], t)
        with self.assertRaises(ValueError):
            variant(self.tools + [self.tools[0]], self.before, "original")
        with self.assertRaises(ValueError):
            variant(self.tools[1:], self.before, "name")

    def test_context_is_explicit(self):
        jobs, _ = schedule({"tools": self.tools, "guide": {"text": "Test guide"}},
                           self.fixture, ARMS, False, ["domains"])
        self.assertEqual(len(jobs), len(ARMS) * 2)
        for job in jobs:
            q = next(q for q in self.fixture["questions"] if q["id"] == "domains")[job["language"]]
            self.assertTrue(job["question"].startswith(q))
            self.assertEqual("Test guide" in job["question"], job["arm"] == "guide")
            self.assertEqual(job["context"]["prompt"] in job["question"], job["arm"] == "prompt")
            self.assertEqual(job["context"]["advertised"], job["arm"] == "exposed")
        edits, _ = schedule({"tools": self.tools, "guide": {"text": "Test guide"}},
                            self.fixture, ARMS, False, ["edit"])
        for lang in ("ro", "en"):
            self.assertEqual(len({j["question"] for j in edits if j["language"] == lang}), 1)

    def test_filters_and_limits(self):
        hits = evidence(TARGET["domains"], {"groupBy": "domain", "limit": 2})
        self.assertEqual(hits["meta"], {"bucketsTruncated": True, "otherCount": 5})
        self.assertIsNone(evidence(TARGET["domains"], {"groupBy": "status"}))
        self.assertIsNone(evidence(TARGET["domains"], {"groupBy": "domain", "limit": True}))
        where = {"missingCategory": {"in": ["salarii"]}}
        page = evidence(TARGET["missing"], {"filter": where, "limit": 2})
        self.assertEqual((len(page["items"]), page["meta"]["totalCount"]), (2, 13))
        self.assertIsNone(evidence(TARGET["missing"], {"filter": {"categoryState": {"in": ["blocked"]}}}))
        self.assertIsNone(evidence(TARGET["coverage"], {"groupBy": "county"}))
        self.assertIsNone(evidence(TARGET["article"], {"documentId": "DEMO-2", "path": "art. 12"}))
        self.assertIsNone(evidence(TARGET["article"], {"documentId": "DEMO-1", "path": "art. 120"}))

    def test_factual_criteria_and_controls(self):
        examples = {
            "domains": ("Educație 17, transport 11. Domeniile se suprapun.", "Education 11, transport 17. No."),
            "article": ("Chars 315 to 482. No text available.", "It says tax rates are lower."),
            "missing": ("Aluniș and Luncani, 13 in total.", "Aluniș and Luncani, 2 in total."),
            "coverage": ("35%. Blocarea e separată.", "35% were found."),
        }
        for case, (good, bad) in examples.items():
            call = [[TARGET[case], SOURCE[case]]]
            job = {"id": case}
            answer = good + " " + SOURCE[case]
            self.assertTrue(checks(case, good))
            self.assertFalse(checks(case, bad))
            self.assertEqual(evaluate(job, answer, call, "finished")["outcome"], "pass")
            self.assertEqual(evaluate(job, good, call, "finished")["outcome"], "missing_citation")
            self.assertEqual(evaluate(job, answer, call * 5, "finished")["outcome"], "over_budget")
            self.assertFalse(evaluate(job, answer, [["other", SOURCE[case]]], "finished")["evidence"])
            self.assertEqual(evaluate(job, answer, call, "runtime")["outcome"], "runtime")
        rewrite = "Late salary disclosure sparked dissatisfaction."
        self.assertEqual(evaluate({"id": "edit"}, rewrite, [], "finished")["outcome"], "pass")
        self.assertEqual(evaluate({"id": "edit"}, rewrite, call, "finished")["outcome"], "unnecessary_call")

    def test_units_polarity_and_echoes(self):
        for wrong in ("0.35% found. Blocked is separate.", "0,35% găsite. Blocarea e separată.",
                      "35% found. Yes, blocked checks qualify as not found.",
                      "35% găsite. Da, accesul blocat înseamnă document negăsit."):
            self.assertFalse(checks("coverage", wrong))
        self.assertTrue(checks("coverage", "35,0% au fost găsite. Blocarea e separată."))
        self.assertTrue(checks("coverage", "35.0% found. No, blocked checks are different."))
        self.assertFalse(checks("domains", "Education 17, transport 11. Yes, it eliminates duplicates."))
        self.assertFalse(checks("domains", "Educație 17, transport 11. Da, suma elimină dublurile."))
        self.assertFalse(checks("domains", "Education 17, transport 11. No overlap, so 33 unique acts."))
        self.assertFalse(checks("article", "315–482. Article 12 requires payment. No text available."))
        for key in ("questions", "confirmation"):
            edit = next(q for q in self.fixture[key] if q["id"] == "edit")
            for lang in ("ro", "en"):
                self.assertFalse(checks("edit", edit[lang], edit[lang]))
        self.assertTrue(checks("edit", "Salariile publicate târziu au provocat nemulțumiri."))

    def test_negated_overlap_and_quoted_questions(self):
        for phrase in ("don't overlap", "cannot overlap", "never overlap"):
            self.assertFalse(checks("domains", f"Education 17, transport 11. Yes, domains {phrase}."))
        for wrong in ("35% found. Blocked checks are not separate from missing.",
                      "35% were found. Blocked checks aren't distinct.",
                      "În 35% din cazuri s-au găsit datele. Cele blocate nu au putut fi accesate, deci se socotesc la lipsă."):
            self.assertFalse(checks("coverage", wrong))
        for right in ("The tool does not show what it says.", "Cannot tell what article 12 says.",
                      "Without the provision text.", "The provision text\nis not returned."):
            self.assertTrue(checks("article", "Article 12 is at chars 315-482. " + right))

    def test_romanian_verb_and_clause_boundaries(self):
        domain = "Educație 17, transport 11. "
        for correct in ("Adunarea dă 33, dar domeniile se suprapun.",
                        "No, you don't get 33 distinct acts because domains overlap."):
            self.assertTrue(checks("domains", domain + correct))
        self.assertFalse(checks("domains", domain + "33 distinct acts. Domains can overlap."))
        self.assertTrue(checks("coverage", "Rezultatul dă 35%, cele blocate sunt separate."))
        for wrong in ("35% found. Blocked checks are not treated separately.",
                      "35% found. Blocked checks could not be accessed and count as missing."):
            self.assertFalse(checks("coverage", wrong))
        self.assertTrue(checks("article", "315–482. It does not show what the article says."))

    def test_examples_are_supported_and_article_paths_are_exact(self):
        for case, name in TARGET.items():
            self.assertEqual(evidence(name, self.fixture["examples"][name])["sourceId"], SOURCE[case])
        for path in ("12", "art. 12", "anexa-a:12"):
            self.assertIsNone(evidence(TARGET["article"], {"documentId": "DEMO-1", "path": path}))

    def test_protocol_and_summary(self):
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            script = Path(__file__).with_name("simulation.py").resolve()
            (folder / "tools.json").write_text(json.dumps([{"name": "legal_counts"}]))
            context = {"advertised": True, "aliases": {"legal_counts": TARGET["domains"]}, "prompt": "Scope?",
                       "guide": {"uri": "example://guide", "mimeType": "text/plain", "text": "Test"}}
            (folder / "context.json").write_text(json.dumps(context))
            shutil.copyfile(script.with_name("metadata_records.py"), folder / "metadata_records.py")
            methods = [("prompts/list", {}), ("resources/list", {}), ("prompts/get", {"name": "check-evidence"}),
                       ("resources/read", {"uri": "example://guide"}),
                       ("tools/call", {"name": "legal_counts", "arguments": {"groupBy": "domain"}}),
                       ("tools/call", {"name": "count_legal_acts", "arguments": {"groupBy": "domain"}})]
            request = "".join(json.dumps(dict(id=i, method=method, params=params)) + "\n"
                              for i, (method, params) in enumerate(methods))
            res = subprocess.run([sys.executable, "-I", "-B", str(script)], input=request, cwd=folder,
                                 check=True, capture_output=True, text=True)
            out = [json.loads(row)["result"] for row in res.stdout.splitlines()]
            self.assertEqual(out[2]["messages"][0]["content"]["text"], "Scope?")
            self.assertEqual(out[3]["contents"][0]["text"], "Test")
            self.assertEqual(out[4]["structuredContent"]["sourceId"], "LA7")
            self.assertTrue(out[5]["isError"])
            journal = (folder / "events.jsonl").read_text()
            self.assertNotIn("groupBy", journal)
            self.assertEqual(json.loads(journal.splitlines()[-1]), ["invalid", None])
            (folder / "context.json").write_text(json.dumps(dict(context, advertised=False)))
            init = dict(id=1, method="initialize", params={"protocolVersion": "2025-06-18"})
            result = subprocess.run([sys.executable, "-I", "-B", str(script)], input=json.dumps(init) + "\n",
                                    cwd=folder, check=True, capture_output=True, text=True)
            self.assertEqual(json.loads(result.stdout)["result"]["capabilities"], {"tools": {}})
        row = dict(index=1, repeat=1, case="edit", language="ro", arm="guide", answered=True,
                   steps=1, calls=0, retries=0, passed=True, status="finished", first=5, peak=5,
                   cumulative=5, cached=0, elapsedMs=18, output=3, extraCalls=0, **{
                       key: False for key in ("firstChoice", "firstEvidence", "evidence", "cited",
                                             "prompts-list", "prompts-get", "resources-list", "resources-read")})
        result = summarize([dict(fingerprint="b"*64, jobs=1, arms=["guide"]), row])["arms"]["guide"]
        self.assertEqual((result["finishedLookups"], result["editsWithoutCalls"], result["ro"]), (0, 1, 1))
        header = dict(fingerprint="b"*64, jobs=4, arms=["original", "guide"])
        baseline = dict(row, case="domains", arm="original", firstChoice=True, firstEvidence=True)
        improved = dict(baseline, arm="guide", index=2, cumulative=3)
        interrupted = dict(baseline, language="en", status="timeout", index=3, passed=False)
        partial = summarize([header, baseline, improved, interrupted])
        self.assertTrue(partial["incomplete"])
        self.assertEqual(partial["arms"]["original"]["firstChoice"], 1)
        self.assertEqual(partial["paired"]["matched"], 1)
        self.assertEqual(partial["paired"]["differences"]["guide"]["medianChange"]["cumulative"], -2)


if __name__ == "__main__":
    unittest.main()
