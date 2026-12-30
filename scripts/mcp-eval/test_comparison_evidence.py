"""Synthetic negative and positive controls. No model or service needed."""
from copy import deepcopy
import json
from pathlib import Path
import unittest
from urllib.parse import quote

from comparison_evidence import FILERS, LEADERS, OTHER_CHECKS, START, OTHER, YEARS, direct_years, grouped_totals, missing
from comparison_review import HOST, citations, review, review_attempt


def result(kind, **data):
    return {"ok": True, "kind": kind, **data}


def company(year):
    groups = []
    for county, (value, n) in YEARS["annual"]["TURNOVER"][year].items():
        groups.append({"key": county, "metric": {"unit": "RON", "metric": "TURNOVER",
                                                 "sum": str(value), "contributors": str(n)}})
    return result("company_analysis_breakdown", item={
        "scope": {"fiscalYear": year}, "fiscalYear": year, "release": {"releaseId": "7"},
        "metric": "TURNOVER", "dimension": "COUNTY", "groups": groups,
    }, link=HOST + "companies/analytics?editie=7")


def purchase(year, supplier, count):
    return result("analysis_breakdown",
                  query={"scope": {"year": year, "authorityCui": "91005678", "grain": "direct_acquisition"}},
                  items=[{"dimension": "supplier", "grain": "direct_acquisition", "rankedBy": "count",
                          "meta": {"buildId": "42", "answerability": "served"},
                          "buckets": [{"key": supplier, "kind": "top", "recordCount": str(count)}]}])


def budget():
    def side(year):
        return {"entityCui": START, "year": year}

    def cutoff():
        return {"earliestEndMonth": 12, "latestEndMonth": 12}

    return result("budget_comparison",
                  query={"from": side(2023), "to": side(2024), "functionalPrefix": "65",
                         "reportType": "EXECUTION_DETAILED", "accountCategory": "EXPENSE",
                         "order": "absolute", "groupBy": "economic", "excludeTransfers": True},
                  meta={"from": cutoff(), "to": cutoff(), "comparedGroups": 106,
                        "allGroupsPaired": False, "reason": None, "unit": "RON", "inflationAdjusted": False},
                  items=[{"economicCode": "20.01", "fromRon": "20.00", "toRon": "770", "changeRon": "750"},
                         {"economicCode": "20.02", "fromRon": "500", "toRon": "0", "changeRon": "-500"}])


def page(year, code=START):
    filters = {"entity_cuis": [code], "functional_prefixes": ["65"], "account_category": "ch",
               "report_period": {"type": "YEAR", "selection": {"dates": [str(year)]}},
               "exclude": {"economic_prefixes": ["51.01", "51.02"]},
               "report_type": "Executie bugetara detaliata", "currency": "RON",
               "normalization": "total", "inflation_adjusted": False}
    return HOST + "entity-analytics?view=line-items&filter=" + quote(json.dumps(filters))


class ComparisonEvidenceTests(unittest.TestCase):
    def test_scored_attempts_recompute_scope_after_errors(self):
        def call(reply):
            return {"observation": {"code": "ok", "content": reply}}
        failed = {"observation": {"code": "INVALID_INPUT", "content": {"ok": False}}}
        first, last = purchase(2023, "92000102", 9), purchase(2024, "92000101", 8)
        trace = {"calls": [call(first), failed, call(first)], "answer": "Test"}
        partial = review_attempt("supplier", trace)
        self.assertTrue(partial["success_after_error"])
        self.assertEqual(partial["evidence"]["missing"], ["2024"])
        trace["calls"][-1] = call(last)
        retried = review_attempt("supplier", trace)
        self.assertEqual(retried["errors"], 1)
        self.assertEqual(retried["evidence"], review("supplier", [first, last], "Test"))
        timeout = review_attempt("supplier", {"status": "timeout", "calls": [{}]})
        self.assertEqual(timeout["evidence"]["missing"], ["2023", "2024"])
        self.assertEqual(timeout["state"], "timeout")

    def test_prompts_and_missing_evidence(self):
        path = Path(__file__).resolve().parents[2] / "tests/fixtures/mcp-eval/comparisons.json"
        cases = json.loads(path.read_text())
        self.assertEqual(set(cases), YEARS.keys() | LEADERS.keys() | OTHER_CHECKS.keys())
        for key, q in cases.items():
            with self.subTest(key=key):
                self.assertTrue(q["ro"] and q["en"] and q["tools"] and q["check"])
                self.assertTrue(missing(key, []))
                self.assertEqual(missing(key, []), missing(key, [None, {}, {"ok": False}, result("other")]))

    def test_counties_require_each_period_and_release(self):
        a, b = company(2023), company(2024)
        self.assertFalse(missing("annual", [a, b]))
        self.assertTrue(missing("annual", [a, a]))
        for field, altered in (("release", {"releaseId": "9"}), ("scope", {"fiscalYear": 2023}),
                               ("scope", {"fiscalYear": 2024, "activity": ["6201"]})):
            bad = deepcopy(b)
            bad["item"][field] = altered
            self.assertTrue(missing("annual", [a, bad]))
        b["item"]["groups"][0]["metric"]["sum"] = None
        self.assertEqual(len(missing("annual", [a, b])), 1)

    def test_complete_record_list_can_support_both_county_rankings(self):
        def row(cui, county, revenue, people):
            values = [{"metric": name, "status": "REPORTED" if v is not None else None, "value": v}
                      for name, v in (("EMPLOYEES", people), ("TURNOVER", revenue))]
            return {"node": {"cui": cui, "county": {"code": county},
                             "filed": people is not None, "values": values}}

        scope = {"county": {"in": ["CJ", "IS"]}, "fiscalYear": 2023}
        edges = [row("91000101", "CJ", "120000.00", "4"), row("91000102", "CJ", "60000", "2"),
                 row("91000103", "CJ", None, None), row("91000104", "IS", "160000", "4"),
                 row("91000105", "IS", "42000", "1")]
        r = result("company_analysis_records",
                   item={"fiscalYear": 2023, "release": {"releaseId": "7"}, "scope": scope,
                         "edges": edges, "pageInfo": {"hasNextPage": False}, "totalCount": "5"})
        self.assertFalse(missing("profile", [r]))
        self.assertTrue(missing("fixed", [r]))
        for field, value in [("totalCount", "6"), ("pageInfo", {"hasNextPage": True}),
                             ("scope", {"fiscalYear": 2024}), ("release", {"releaseId": "8"})]:
            changed = deepcopy(r)
            changed["item"][field] = value
            self.assertTrue(missing("profile", [changed]))
        bad = deepcopy(r)
        bad["item"]["edges"][0]["node"]["cui"] = "91000102"
        self.assertTrue(missing("profile", [bad]))
        bad = deepcopy(r)
        values = bad["item"]["edges"][0]["node"]["values"]
        values.append(values[0])
        self.assertTrue(missing("profile", [bad]))
        edges[0]["node"]["values"][1]["status"] = "MISSING"
        self.assertEqual(missing("profile", [r]), {"TURNOVER/CJ/2023"})

    def test_leaders_require_buyers_and_distinct_years(self):
        a = purchase(2023, "92000102", 9)
        b = purchase(2024, "92000101", 8)
        self.assertFalse(missing("supplier", [a, b]))
        self.assertTrue(missing("value", [a, b]))
        for key, x in (("authorityCui", None), ("year", 2023), ("grain", "contract")):
            bad = deepcopy(b)
            bad["query"]["scope"][key] = x
            self.assertEqual(missing("supplier", [a, bad]), {"2024"})
        b["items"][0]["meta"]["answerability"] = "unavailable"
        self.assertTrue(missing("supplier", [a, b]))

    def test_budget_filter_amount_and_order(self):
        r = budget()
        self.assertFalse(missing("hidden", [r]))
        for field, value in (("excludeTransfers", False), ("reportType", "AGGREGATE"),
                             ("order", "increase"), ("minAmount", 1), ("economicPrefix", "20")):
            wrong = deepcopy(r)
            wrong["query"][field] = value
            self.assertTrue(missing("hidden", [wrong]))
        r["items"][1]["toRon"] = None
        self.assertEqual(missing("hidden", [r]), {"20.02"})
        r["items"][1]["toRon"] = "0"
        r["items"][1]["changeRon"] = "500"
        self.assertEqual(missing("hidden", [r]), {"20.02"})
        r["meta"]["from"]["earliestEndMonth"] = 11
        self.assertEqual(len(missing("hidden", [r])), 2)

    def test_citations_require_both_scoped_selections(self):
        r = budget()
        a, b = page(2023), page(2024)
        r["meta"].update(fromLink=a, toLink=b)
        self.assertEqual(review("hidden", [r], f"[A]({a}) [B]({b})")["missingLinks"], 0)
        self.assertEqual(citations("hidden", [r], a)["missingLinks"], 1)
        wrong = page(2024, OTHER)
        r["meta"]["toLink"] = wrong
        self.assertEqual(citations("hidden", [r], a + " " + wrong)["missingLinks"], 1)
        self.assertEqual(citations("hidden", [r], a + " " + b)["extraLinks"], 1)
        r["meta"]["toLink"] = HOST + "entity-analytics?filter=broken"
        self.assertEqual(citations("hidden", [r], a)["missingLinks"], 1)

    def test_only_links_returned_as_links_are_evidence(self):
        a = company(2023)
        a["summary"] = "https://example.invalid"
        self.assertEqual(citations("annual", [a], a["summary"])["extraLinks"], 1)
        a["ok"] = False
        self.assertEqual(citations("annual", [a], a["link"])["missingLinks"], 1)

    def test_amendment_needs_a_verified_relation_and_division(self):
        key = "cdep:901102"
        act = result("lineage", item={"actId": "90331", "votes": [{"role": "amendment", "voteKey": key}]})
        vote = result("vote", item={"voteKey": key, "tally": {"pentru": 2, "impotriva": 1},
                                    "sourceUrl": "https://www.cdep.ro/pls/steno/eVot.Nominal?idv=901102",
                                    "groupBreakdown": [{"groupName": "Nord", "pentru": 1,
                                                        "impotriva": 1, "nuAVotat": 0}]})
        self.assertEqual(missing("division", [act]), {"division"})
        self.assertEqual(missing("division", [vote]), {"amendment"})
        self.assertFalse(missing("division", [vote, act]))
        act["item"]["votes"][0]["role"] = "final"
        self.assertTrue(missing("division", [vote, act]))

    def test_missing_vote_totals_differ_from_reported_zero(self):
        r = result("vote", item={"voteKey": "senat:902-AAA", "voteDate": "2032-05-01",
                                 "tally": {"pentru": None, "impotriva": None}, "outcome": None,
                                 "sourceUrl": None, "groupBreakdown": []})
        self.assertFalse(missing("unknownVote", [r]))
        r["item"]["tally"]["pentru"] = 0
        self.assertTrue(missing("unknownVote", [r]))

    def test_verified_lower_bound_is_positive_only(self):
        r = result("legal_search", query={"channel": "docs", "q": "tuneluri", "includeHistorical": False,
                                          "filter": {"status": {"in": ["modificat"]}}},
                   meta={"actsTotal": None, "totalsExhaustive": False}, item={"sections": []},
                   items=[{"act": {"actId": "93101", "displayCitation": "Legea nr. 93101/2030",
                                   "status": "modificat"}}])
        self.assertEqual(missing("lawMore", [r]), {"another"})
        r["meta"]["moreVerifiedActs"] = True
        self.assertFalse(missing("lawMore", [r]))
        r["query"]["channel"] = "sections"
        self.assertTrue(missing("lawMore", [r]))

    def test_ambiguous_last_day_and_missing_baseline(self):
        def row(day, p, f):
            return {"projectKey": "PR12", "projectKeyVersion": "project_key_v1", "snapshotDate": day,
                    "physicalProgressRatio": p, "financialProgressRatio": f}
        r = result("project_history", query={"key": "PR12", "releaseId": "demo-17"},
                   items=[row("2030-01-09", "0.30", None), row("2031-02-11", "0.67", "0.08"),
                          row("2031-02-11", "0.71", "0.10")])
        self.assertFalse(missing("sameDay", [r]))
        self.assertTrue(missing("sameDay", [{**r, "items": r["items"][:2]}]))
        self.assertTrue(missing("sameDay", [{**r, "meta": {"limitReached": True}}]))
        r["items"][0]["financialProgressRatio"] = 0
        self.assertTrue(missing("sameDay", [r]))

    def test_explicit_zero_receipt_and_unknown_are_distinct(self):
        def row(day, p, f, amount):
            return {"projectKey": "PR32", "projectKeyVersion": "project_key_v1", "snapshotDate": day,
                    "physicalPercent": p, "financialPercent": f, "receivedAmountRon": amount}
        r = result("project_history", query={"key": "PR32", "releaseId": "demo-17", "view": "progress"},
                   items=[row("2030-06-08", "44", "28", None), row("2031-01-08", "100", "49", "0.00")])
        self.assertFalse(missing("receiptZero", [r]))
        r["items"][-1]["receivedAmountRon"] = None
        self.assertTrue(missing("receiptZero", [r]))


    def test_direct_purchase_alternative_needs_buyer_period_and_complete_groups(self):
        def grouped(year, first, second):
            def group(supplier, count, value):
                return {"party": {"fiscalCode": supplier}, "purchaseCount": str(count),
                        "countedValue": str(value)}

            return result("procurement_da_totals",
                          query={"page": 1, "filter": {"buyerFiscalCode": "91005678",
                                                       "finalizationFrom": f"{year}-01-01",
                                                       "finalizationTo": f"{year}-12-31"}},
                          item={"groupBy": "supplier", "hasMore": False,
                                "countedValueBasis": "RON excluding VAT",
                                "dataAsOf": "2026-11-18T03:10:00Z",
                                "groups": [group("92000101", *first), group("92000102", *second)]})
        a, b = grouped(2023, (6, 600), (9, 720)), grouped(2024, (8, 820), (5, 520))
        self.assertFalse(missing("buy", [a, b]))
        self.assertFalse(missing("buy", [a, purchase(2024, "92000101", 8)]))
        # Selecting only counted rows can establish a counted-value leader.
        # It cannot establish how many purchases the buyer made in total.
        a["query"]["filter"]["counted"] = True
        self.assertFalse(missing("buy", [a, b]))
        self.assertEqual(missing("supplier", [a, b]), {"2023"})
        b["query"]["filter"]["counted"] = True
        self.assertEqual(missing("buy", [a, b]), {"count"})
        self.assertFalse(missing("value", [a, b]))
        for invalid in [False, 1, None, "true"]:
            a["query"]["filter"]["counted"] = invalid
            self.assertEqual(missing("value", [a, b]), {"2023"})
        del a["query"]["filter"]["counted"], b["query"]["filter"]["counted"]
        b["item"]["hasMore"] = True
        self.assertTrue(missing("buy", [a, b]))
        b["item"]["hasMore"] = False
        del b["query"]["filter"]["buyerFiscalCode"]
        self.assertTrue(missing("buy", [a, b]))

    def test_filtered_counts_need_compatible_coverage(self):
        both = {"chamber": "camera_deputatilor", "from": "2025-01-01", "to": "2025-04-02"}
        scope = {"totalEstimated": False, "population": "CANONICAL_PREFERRED"}
        matches = result("speeches", query=dict(both, q="educație"),
                         meta=dict(scope, total=2, searchDepth="FULL_TEXT"))
        total = result("speeches", query=both, meta=dict(scope, total=4, searchDepth=None))
        self.assertFalse(missing("lexical", [matches, total]))
        for field, value in (("totalEstimated", True), ("searchDepth", "TITLE_SUMMARY")):
            wrong = deepcopy(matches)
            wrong["meta"][field] = value
            self.assertTrue(missing("lexical", [wrong, total]))
        wrong = deepcopy(total)
        wrong["query"]["chamber"] = "senat"
        self.assertTrue(missing("lexical", [matches, wrong]))
        wrong = deepcopy(total)
        wrong["meta"]["population"] = "LEGACY"
        self.assertTrue(missing("lexical", [matches, wrong]))

    def test_empty_groups_and_name_changes_do_not_imply_zero(self):
        r = result("budget_comparison",
                   query={"from": {"entityCui": START, "year": 2024},
                          "to": {"entityCui": OTHER, "year": 2024},
                          "groupBy": "economic", "accountCategory": "EXPENSE", "functionalPrefix": "81",
                          "reportType": "EXECUTION_DETAILED"},
                   items=[{"economicCode": "20.10", "changeRon": "-200"}],
                   meta={"from": {"groups": 6}, "to": {"groups": 7},
                         "uncertainLabels": 1, "comparedGroups": 3,
                         "withoutCodeFrom": 1, "withoutCodeTo": 1,
                         "fromOnly": {"count": 1, "examples": [{"economicCode": "20.31"}]},
                         "toOnly": {"count": 2, "examples": [{"economicCode": "20.32"},
                                                             {"economicCode": "20.33"}]}})
        self.assertFalse(missing("mixedCodes", [r]))
        wrong = deepcopy(r)
        wrong["query"]["to"]["year"] = 2023
        self.assertEqual(missing("mixedCodes", [wrong]), {START, OTHER})
        wrong = deepcopy(r)
        wrong["query"]["groupBy"] = "pair"
        self.assertEqual(missing("mixedCodes", [wrong]), {START, OTHER})
        r["meta"]["withoutCodeTo"] = 0
        self.assertEqual(missing("mixedCodes", [r]), {OTHER})


    def test_pairs_sum_by_code_and_duplicates_are_rejected(self):
        rows = [{"functionalCode": "81.01", "economicCode": "20.10", "amount": "500"},
                {"functionalCode": "81.02", "economicCode": "20.10", "amount": "700"}]
        self.assertEqual(grouped_totals(rows, "economicCode", "pair"), {"20.10": 1200})
        self.assertIsNone(grouped_totals(rows, "economicCode", "economic"))
        self.assertIsNone(grouped_totals(rows + rows[:1], "economicCode", "pair"))

    def test_missing_value_in_a_complete_list_cannot_depend_on_order(self):
        def filings(year):
            records = []
            for cui, (county, first, last) in FILERS.items():
                value = first if year == 2022 else last
                if value is not None:
                    records.append({"node": {"cui": cui, "county": {"code": county}, "filed": True,
                                              "values": [{"metric": "TURNOVER", "status": "REPORTED",
                                                          "value": str(value)}]}})
            return result("company_analysis_records", item={"fiscalYear": year, "release": {"releaseId": "7"},
                          "scope": {"filing": "FILED", "fiscalYear": year}, "pageInfo": {"hasNextPage": False},
                          "edges": records, "totalCount": str(len(records))})
        a, b = filings(2022), filings(2024)
        self.assertFalse(missing("fixed", [a, b]))
        b["item"]["edges"].append({"node": {"cui": "91000102", "filed": True, "values": []}})
        b["item"]["totalCount"] = "7"
        for _ in range(2):
            self.assertTrue(missing("fixed", [a, b]))
            b["item"]["edges"].reverse()

    def test_omitted_list_bounds_and_nulls_are_equivalent(self):
        rows = [{"buyer": {"fiscalCode": "91005678"}, "supplier": {"fiscalCode": code},
                 "purchaseId": code + str(i), "counted": True, "countedValue": value,
                 "finalizationDay": "2023-02-01"}
                for code, n, value in [("92000101", 6, "100"), ("92000102", 9, "80")]
                for i in range(n)]
        r = result("procurement_da_purchases", query={"page": 1, "filter": {"buyerFiscalCode": "91005678"}},
                   items=rows, meta={"total": 15, "hasMore": False, "totalCapped": False,
                   "countedValueBasis": "RON excluding VAT", "dataAsOf": "2026-11-18T03:10:00Z"})
        self.assertEqual(list(direct_years(r)), ["2023"])
        r["query"]["filter"].update(finalizationFrom=None, finalizationTo=None)
        self.assertEqual(list(direct_years(r)), ["2023"])
        r["query"]["filter"]["counted"] = True
        self.assertEqual(missing("value", [r]), {"2024"})
        self.assertEqual(missing("supplier", [r]), {"2023", "2024"})
        r["meta"]["hasMore"] = True
        self.assertEqual(missing("value", [r]), {"2023", "2024"})
        del r["query"]["filter"]["counted"]
        self.assertEqual(list(direct_years(r)), [])


if __name__ == "__main__":
    unittest.main()
