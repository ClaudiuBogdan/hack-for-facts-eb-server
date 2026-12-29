"""Offline controls. These require neither OpenCode nor network access."""
from copy import deepcopy
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from answer_review import decision
from gazette_cases import GAZETTE, gazette
from legislation import FIXTURE, TOOLS, assess, observed, report_for, schedule
from metadata import catalog
from legislation_advanced import advanced
from legislation_cases import BASE, PANEL, PILOT, pilot
from legislation_filters import HINTS, QUESTIONS, filters
from legislation_records import legal_result, miss_kind

CARD = "get_legal_act"
SEARCH = "search_legal_acts"
PUB = "find_act_publications"


class LegislationTests(unittest.TestCase):
    def setUp(self):
        self.records, self.cases = pilot(False)
        self.cases.update(advanced(self.records))

    def test_observed_panel(self):
        fixture = json.loads(FIXTURE.with_name("legislation.json").read_text())
        _, panel = schedule("advanced", False, False)
        self.assertCountEqual([tool["name"] for tool in panel], TOOLS)
        rows = {tool["name"]: tool for tool in panel}
        # Fingerprint of the 17 public definitions sampled on 23 December 2026.
        self.assertEqual(hashlib.sha256(json.dumps(rows, sort_keys=True).encode()).hexdigest(),
                         "6508ad49f63650d8d5cfca596ca26ec15c1a73dfc8cc30c5e59c0f61a0f6b2d3")
        self.assertEqual(set(fixture["variant"]), {PUB})

    def test_current_catalog_still_covers_historical_tools(self):
        current = catalog()["tools"]
        self.assertCountEqual([tool["name"] for tool in current if tool["name"] in TOOLS], TOOLS)

    def test_full_keeps_current_catalog_with_label_overrides(self):
        fixture = json.loads(FIXTURE.with_name("legislation.json").read_text(encoding="utf-8"))
        _, full = schedule("advanced", False, True)
        self.assertEqual(full, observed(catalog()["tools"], fixture["observed"]))

    def test_variant_cannot_mutate_the_historical_panel(self):
        _, control = schedule("advanced", False, False)
        _, candidate = schedule("advanced", True, False)
        self.assertNotEqual(candidate, control)
        self.assertEqual(schedule("advanced", False, False)[1], control)

    def test_filter_comparison_changes_only_field_descriptions(self):
        jobs, panel = schedule("filters", False, False)
        variants, revised = schedule("filters", True, False)
        self.assertEqual(len(jobs), 12)
        self.assertEqual(variants, [(model, dict(job, arm="variant")) for model, job in jobs])
        for tool in panel:
            for field, text in HINTS.get(tool["name"], {}).items():
                prop = tool["inputSchema"]["properties"][field]
                self.assertNotEqual(prop["description"], text)
                prop["description"] = text
        self.assertEqual(revised, panel)

    def test_order_trials_change_only_the_echo_or_the_summary(self):
        for variant, target in [(False, "echo"), (True, "summary")]:
            jobs, _ = schedule("order-scope", variant, False)
            by_arm = {}
            for model, job in jobs:
                clone = deepcopy(job)
                arm = clone.pop("arm")
                rows = clone["context"]["legislation"]["count_mo_publications_by_issuer"]
                for row in rows:
                    query = row["result"]["query"]
                    if arm == "echo":
                        self.assertEqual(query.pop("actType"), row["args"]["actType"])
                    self.assertNotIn("actType", query)
                    if variant:
                        summary = row["result"].pop("summary")
                        self.assertEqual("Act type filter applied." in summary, arm == "summary")
                by_arm.setdefault(arm, {})[model, job["language"]] = clone
            self.assertEqual(len(by_arm["observed"]), 4)
            self.assertEqual(by_arm["observed"], by_arm[target])

    def test_filter_inputs_against_wire_schema(self):
        records, cases = filters()
        self.assertEqual(set(cases), set(QUESTIONS))
        tools = {t["name"]: t["inputSchema"] for t in catalog()["tools"]}
        for name, changes in HINTS.items():
            self.assertTrue(changes.keys() <= tools[name]["properties"].keys())
        probes = []
        for name, rows in records.items():
            for row in rows:
                args = dict(row["args"])
                if "q" in args:
                    args["q"] = {"issuer": "Parlamentul", "mo_issuer": "Ministerul Educației",
                                 "mo_act_type": "ordin"}.get(args.get("dim"), "protecția pădurilor")
                self.assertEqual(legal_result(records, name, args)[0], row["label"])
                probes.append((name, args))
        # Reuse the Zod conversion from check-execution.ts on synthetic inputs only.
        with tempfile.TemporaryDirectory() as work:
            path = Path(work)/"probes.json"
            path.write_text(json.dumps([{n: tools[n] for n in records}, probes]))
            subprocess.run(["node", "--input-type=module", "-e", """
                import {z} from 'zod'
                const {default: [schemas, probes]} = await import(process.argv[1], {with: {type: 'json'}})
                for (const [name, args] of probes) z.fromJSONSchema(schemas[name]).parse(args)
            """, path.as_uri()], cwd=FIXTURE.parents[3], check=True)

    def test_filter_structure_and_scope_are_different(self):
        records, _ = filters()
        name = "count_legal_acts"
        schema = next(t["inputSchema"] for t in catalog()["tools"] if t["name"] == name)
        for group, where, reason in [
            ("domain", {"year": 2018}, "filterShape"),
            ("domain", {"year": {"eq": True}}, "filterShape"),
            ("domain", {"actType": {"in": "lege"}}, "filterShape"),
            ("domain", {"year": {"gte": 2017}}, "filterOperator"),
            ("domain", {"unknown": {}}, "filterField"),
            ("domains", {}, "groupValue"),
            ("issuer", {}, "grouping"),
            ("domain", {"year": {"eq": 2016}}, "fewerFields"),
            ("domain", {"year": {"eq": 2016}, "actType": {"in": ["lege"]}}, "period"),
            ("domain", {"yearFrom": {"gte": 2016}, "yearTo": {"lte": 2016},
                        "actType": {"in": ["lege"]}}, "period"),
            ("domain", {"year": {"eq": 2018}, "actType": {"in": ["ordin"]}}, "actType"),
            ("domain", {"year": {"eq": 2018}, "actType": {"in": ["lege"]}, "exclude": {}}, "emptyClause"),
            ("domain", {"category": {"in": ["lege"]}}, "otherFields"),
            ("domain", {}, "noClauses"),
        ]:
            args = dict(groupBy=group, filter=where)
            self.assertEqual(legal_result(records, name, args), (None, None))
            self.assertEqual(miss_kind(records, name, args, schema), reason)

    def test_order_count_grouping_preserves_the_publication_scope(self):
        records, cases = filters()
        name = "count_mo_publications_by_issuer"
        scope = dict(year=2018, issuerSlug="ministerul-educatiei-exemplu", actType=["ordin"])
        for dim, query in [("mo_issuer", "Ministry of Education"), ("mo_act_type", "orders")]:
            self.assertIsNone(legal_result(records, "resolve_mo_filter", dict(dim=dim, q=query))[0])
        for group in ("issuer", "act_type", "year"):
            label, row = legal_result(records, name, dict(scope, groupBy=group))
            self.assertEqual(sum(r["count"] for r in row["items"]), row["item"]["denominator"])
            self.assertEqual(label in cases["orders"][0][0], group == "year")
            if group == "year":
                self.assertEqual([r["year"] for r in row["items"]], [2018, 2017, None])
            if group == "act_type":
                self.assertEqual(row["items"][0]["actType"], "ordin")
        for patch in (dict(year=2017), dict(issuerSlug="other"), dict(actType=["ordin", "lege"]), dict(groupBy="type")):
            self.assertEqual(legal_result(records, name, {**scope, **patch}), (None, None))

    def test_overlap_needs_a_separate_total_and_forest_ranking_excludes_a_decoy(self):
        records, cases = filters()
        job = dict(id="overlap", names=TOOLS, direct=False, context=dict(legislation=records), sources=cases["overlap"][0])
        calls = [("count_legal_acts", "areas")]
        link = BASE+"analytics"
        self.assertFalse(assess(job, link, calls, "finished")["evidence"])
        calls.append(("count_legal_acts", "total"))
        self.assertEqual(assess(job, link, calls, "finished")["outcome"], "pass")
        self.assertFalse(assess(job, BASE+"search", calls, "finished")["cited"])
        scope = dict(yearFrom={"gte": 2017}, yearTo={"lte": 2019}, actType={"in": ["lege"]})
        args = dict(q="forest protection", filter=scope)
        self.assertEqual(legal_result(records, SEARCH, args)[0], "mixedForest")
        self.assertIsNone(legal_result(records, SEARCH, dict(args, limit=3))[0])
        scope["issuerSlug"] = {"in": ["parlamentul"]}
        self.assertEqual(legal_result(records, SEARCH, dict(args, limit=3))[0], "forest")

    def test_equivalent_and_changed_scope(self):
        def match(name, **args):
            return legal_result(self.records, name, args)[0]

        scope = {"actType": {"in": ["lege"]}, "yearFrom": {"gte": 2091}, "yearTo": {"lte": 2091}}
        self.assertEqual(match("count_legal_acts", groupBy="domain", filter=scope), "domains")
        for changed in ({"yearTo": {"lte": 2092}}, {"year": {"eq": 2091}}, {"yearFrom": {"gte": True}}):
            self.assertIsNone(match("count_legal_acts", groupBy="domain", filter={**scope, **changed}))
        vote = "get_parliament_law_lineage"
        for roles in ([], ["final_adoption"], ["final_rejection", "final_adoption"]):
            self.assertEqual(match(vote, actId="991057", includeBallots=False, roles=roles), "vote")
        for extra in (dict(roles=["all"]), dict(roles=["final_rejection"]), dict(includeBallots=0)):
            self.assertIsNone(match(vote, actId="991057", **extra))

    def test_unavailable_issue_has_no_guessed_date(self):
        for case in ("missing", "mismatch"):
            records, _, _ = gazette(case, True, repeat=True)
            result = records[PUB][0]["result"]
            self.assertIsNone(result["item"]["issue"])
            self.assertIn("publication date unavailable", result["summary"])
            self.assertNotIn(result["items"][0]["actDate"], result["summary"])

    def test_miss_categories_disclose_no_values(self):
        for name, args, reason in [
            ("count_legal_acts", dict(groupBy="domain", filter={"year": {"eq": 2091}}), "fewerFields"),
            (SEARCH, dict(q="unrepresented query"), "query"),
            ("get_parliament_law_lineage", dict(actId="991057", includeBallots=True), "ballots"),
            ("get_parliament_law_lineage", dict(actId="991057", roles=["all"]), "voteRoles"),
            ("get_parliament_law_lineage", dict(actId="wrong"), "identifier"),
            ("count_mo_publications_by_issuer", dict(year=2091, issuerSlug="wrong"), "issuer"),
            ("browse_mo_issues", dict(year=2091, page=2), "paging"),
            ("search_entities", dict(query="unrepresented"), "unmodeled"),
        ]:
            self.assertEqual(legal_result(self.records, name, args), (None, None))
            self.assertEqual(miss_kind(self.records, name, args, {"properties": dict.fromkeys(args)}), reason)

    def test_issue_filters_apply_before_paging(self):
        def lookup(case="confirmed", **args):
            records, _, _ = gazette(case, False)
            return legal_result(records, "browse_mo_issues", {"year": 2013, **args})

        label, result = lookup(pageSize=1, partCode=["PI"], dateFrom="2013-09-11", dateTo="2013-09-11")
        self.assertEqual(label, "issues")
        self.assertEqual(result["item"]["total"], 1)
        self.assertEqual(result["items"][0]["issueNumber"], 728)
        self.assertEqual(lookup(pageSize=1)[1]["item"]["total"], 2)
        self.assertEqual(lookup(partCode=["PII"])[0], "emptyWindow")
        self.assertEqual(lookup(dateTo="2013-03-04")[0], "otherIssue")
        for bad in (dict(year=2012), dict(page=2), dict(pageSize=True), dict(pageSize=51),
                    dict(dateFrom="2013-02-29"), dict(dateTo=None), dict(partCode="PI"), dict(unknown=1)):
            self.assertEqual(lookup(**bad), (None, None))
        for case, expected in (("missing", "emptyWindow"), ("mismatch", "otherIssue")):
            for enriched in (False, True):
                records, _, _ = gazette(case, enriched)
                self.assertNotIn("issue", records[PUB][0]["result"]["item"])
                self.assertEqual(lookup(case, year=2016)[0], expected)

    def test_gazette_citations_and_retrieval(self):
        link = BASE+"acts/949731#act-publication-heading"
        browse = "browse_mo_issues"
        for enriched in (False, True):
            records, _, _ = gazette("confirmed", enriched)
            pub = "publicationIssue" if enriched else "publication"
            calls = [(SEARCH, "lawHit"), (PUB, pub)]
            job = dict(id="confirmed", arm="attached" if enriched else "separate", direct=False,
                       names=GAZETTE, sources=[["lawHit"], [pub]], context=dict(legislation=records),
                       operations=[("transparenta_"+n, i) for i, n in enumerate((SEARCH, PUB))])
            self.assertEqual(assess(job, link, calls, "finished")["evidence"], enriched)
            job["operations"].append(("transparenta_"+browse, 2))
            self.assertEqual(assess(job, link, calls+[(browse, "issues")], "finished")["outcome"], "pass")
            self.assertFalse(assess(job, BASE+"search", calls+[(browse, "issues")], "finished")["cited"])
            self.assertEqual(assess(job, link, calls+[(browse, "otherIssue")], "finished")["evidence"], enriched)

    def test_invalid_operation_stops_without_a_schema_lookup(self):
        requests = [dict(id=i, method="tools/call", params={"name": name, "arguments": args})
                    for i, (name, args) in enumerate([(PUB, {}), ("unknown", {}), (PUB, {"actId": "123"})])]
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            (folder/"tools.json").write_text(json.dumps([dict(name=PUB, inputSchema={"required": ["actId"]})]))
            (folder/"context.json").write_text(json.dumps(dict(aliases={}, legislation={})))
            process = subprocess.run([sys.executable, "-I", "-B", str(Path(__file__).with_name("simulation.py").resolve())],
                                     cwd=work, text=True, capture_output=True, check=True,
                                     input="".join(json.dumps(r)+"\n" for r in requests))
            self.assertTrue((folder/"input-missing").is_file())
            self.assertEqual([json.loads(r)["result"]["structuredContent"]["reason"]
                              for r in process.stdout.splitlines()], ["No matching fixture", "Stop", "Stop"])

    def test_report_keeps_both_arms_or_rejects_incomplete_metrics(self):
        header = dict(suite="gazette-check", review=True)
        jobs, attempts, ratings = [], [], []
        for i, arm in enumerate(("attached", "separate"), 1):
            jobs.append(("glm", dict(id="confirmed", language="ro", arm=arm)))
            attempts.append(dict(index=i, attempt=1, model="glm", case="confirmed", language="ro", arm=arm,
                status="finished", outcome="pass", passed=True, evidence=True, cited=True,
                firstEvidence=1, calls=i+1, hits=["law", "publicationIssue"] if i == 1 else ["law", "publication", "issues"],
                handoff=True, issueEvidence=True, failedCalls=0, repeatReads=0,
                retries=0, first=20, peak=30+i, cumulative=50, cached=0, output=12))
            ratings.append(dict(index=i, review="supported", decision="supported"))
        report = report_for([header, *attempts, *ratings], jobs, header)
        self.assertEqual(report["arms"]["attached"]["peak"], 31)
        self.assertEqual(report["arms"]["separate"]["peak"], 32)
        with self.assertRaises(StopIteration):
            report_for([header, attempts[0]], jobs, header)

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
