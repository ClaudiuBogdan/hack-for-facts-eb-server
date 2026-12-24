"""No provider calls. Compare both modes at the real legal MCP boundary."""
import unittest

from legislation import assess, report_for, schedule
from simulation import LEGAL_MISSES
from legislation_scope import CASES, SCOPES, probe


class ScopeTests(unittest.TestCase):
    def test_only_top_level_validation_changes(self):
        for name in CASES:
            base = CASES[name][0]
            args = [base, dict(base, filter={"year": {"eq": 2021}}),
                    dict(base, filter={"yearFrom": {"gte": 2021}, "yearTo": {"lte": 2021}}),
                    dict(base, filter={"year": {"unknown": 2021}})]
            first, control, before, _ = probe(name, "strip", args)
            second, candidate, after, _ = probe(name, "strict", args)
            self.assertIs(second[0]["inputSchema"].pop("additionalProperties"), False)
            self.assertEqual(first, second)
            self.assertEqual(control, candidate)
            self.assertEqual(before, after)
            self.assertEqual([v for _, v in after], ["other", "target", "target", None])
            broad, exact = [r["structuredContent"] for r in candidate[:2]]
            self.assertEqual(broad["link"], exact["link"])
            self.assertNotEqual(broad["items"], exact["items"])
            self.assertTrue(candidate[-1]["isError"])

    def test_fresh_count_only_changes_validation_and_filter_help(self):
        jobs, (strip, strict) = schedule("count-scope", True, False)
        self.assertTrue(all("2023" in j["question"] for _, j in jobs))
        self.assertFalse(strict["inputSchema"].pop("additionalProperties"))
        prop = strict["inputSchema"]["properties"]["filter"]
        self.assertIn("filter.year.eq", prop["description"])
        prop["description"] = strip["inputSchema"]["properties"]["filter"]["description"]
        self.assertEqual(strict, strip)

    def test_example_does_not_contain_the_target_year(self):
        jobs, (strip, strict) = schedule("count-example", False, False)
        self.assertTrue(all("2016" in j["question"] for _, j in jobs))
        self.assertNotIn("2016", str(strict["inputSchema"]))
        self.assertIn('{"year":{"eq":2020}}', strict["inputSchema"]["properties"]["filter"]["description"])
        self.assertNotIn("2020", strip["inputSchema"]["properties"]["filter"]["description"])

    def test_a_link_cannot_substitute_for_scope(self):
        for suite, name in SCOPES.items():
            jobs, _ = schedule(suite, False, False)
            self.assertEqual(len(jobs), 16)
            for _, job in jobs:
                url = job["context"]["legislation"][name][0]["result"]["link"]
                for label in (None, "dropped", "other"):
                    self.assertFalse(assess(job, url, [[name, label]], "finished")["evidence"])
                self.assertEqual(assess(job, "", [[name, "target"]], "finished")["outcome"], "empty")
                self.assertEqual(assess(job, "answer", [[name, "target"]], "finished")["outcome"], "citation")
                self.assertEqual(assess(job, url, [[name, None], [name, "target"]], "finished")["firstEvidence"], 2)

    def test_report_adds_both_languages_and_keeps_misses_separate(self):
        self.assertTrue({"extra", "unmodeled"}.issubset(LEGAL_MISSES))
        header = dict(suite="count-scope", review=True)
        jobs, attempts, ratings = [], [], []
        for i, lang in enumerate(("ro", "en"), 1):
            job = dict(id="natural", language=lang, arm="strip")
            jobs.append(("flash", job))
            attempts.append(dict(index=i, attempt=1, model="flash", case="natural", language=lang,
                arm="strip", status="finished", outcome="coverage", passed=False,
                evidence=False, cited=False, hits=["dropped"] if i == 1 else [None],
                inputMisses=["extra"] if i == 1 else ["unmodeled", "validation"], firstEvidence=None,
                calls=1, handoff=None, issueEvidence=False, failedCalls=i-1, repeatReads=0,
                retries=0, first=20, peak=30, cumulative=50, cached=0, output=12))
            ratings.append(dict(index=i, review="incorrect_fact", decision="blocked"))
        report = report_for([header, *attempts, *ratings], jobs, header)
        cell, = report["cells"]
        self.assertEqual(cell["validation"], 1)
        self.assertEqual((cell["n"], cell["extra"], cell["unmodeled"], cell["dropped"]), (2, 1, 1, 1))

    def test_fixture_miss_and_rejection_have_distinct_markers(self):
        for name, (base, _, _) in CASES.items():
            miss = dict(base, filter={"year": {"eq": 1998}})
            misplaced = dict(base, year=2021)
            for args, expected in (([miss], {"input-unmodeled"}),
                                   ([misplaced], {"input-validation", "input-extra"}),
                                   ([miss, misplaced], {"input-unmodeled", "input-validation", "input-extra"})):
                _, results, _, markers = probe(name, "strict", args)
                self.assertEqual(markers, expected)
                self.assertTrue(all(result["isError"] for result in results))

    def test_dropped_year_and_wrong_container(self):
        for name in CASES:
            base = CASES[name][0]
            args = [dict(base, year=2021), dict(base, filters={"year": {"eq": 2021}})]
            _, old, before, _ = probe(name, "strip", args)
            _, new, after, _ = probe(name, "strict", args)
            self.assertEqual(before, [[name, "dropped"]]*2)
            self.assertEqual(after, [[name, None]]*2)
            for result in old:
                self.assertEqual(result["structuredContent"]["query"]["filter"], {})
            for result in new:
                self.assertTrue(result["isError"])
                self.assertIn("Unrecognized key", result["content"][0]["text"])
                self.assertNotIn("2021", result["content"][0]["text"])
