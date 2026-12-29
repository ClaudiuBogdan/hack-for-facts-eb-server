"""Controls for the synthetic selectors. Every positive case also drops or changes evidence."""
import json
from pathlib import Path
import unittest

from analytical_evidence import REQUIRED, missing


def reply(kind, **fields):
    return {"ok": True, "kind": kind, **fields}


class AnalyticalEvidence(unittest.TestCase):
    def test_questions_and_failed_calls(self):
        path = Path(__file__).parents[2] / "tests/fixtures/mcp-eval/analytical.json"
        cases = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(cases.keys(), REQUIRED.keys())
        for task, question in cases.items():
            self.assertTrue(question["ro"] and question["en"] and question["paths"])
            self.assertEqual(missing(task, [None, {}, {"ok": False}]), REQUIRED[task])

    def test_current_membership_and_specific_sheet(self):
        who = "90000101"
        authority = "90000010"
        members = reply("public_enterprises", query={"filter": {"authorityCuis": {"in": [authority]}}},
                        items=[{"cui": c, "isCurrentMember": True} for c in (who, "90000102")],
                        meta={"total": 2})
        cell = dict(enterpriseCui=who, year=2023, numericValue="1500.50", version="B", kpiCode="F_ARR",
                    sourceSheet="Raport", measureUnit="mii lei", snapshotId="cells-01", sourceRowNumber=24)
        cells = reply("public_enterprise_indicators", query={"cui": who}, items=[cell])
        self.assertEqual(missing("portfolio", [members, cells]), {"cell26"})
        members["meta"]["total"] = 3
        self.assertIn("members", missing("portfolio", [members, cells]))
        for field in ("version", "year", "measureUnit", "sourceSheet", "enterpriseCui"):
            self.assertIn("cell24", missing("control", [{**cells, "items": [{**cell, field: None}]}]))

    def test_elections_require_the_same_round_and_place(self):
        contest = "ro:presidential:2031:2031-04-20"
        leader = {"competitor": {"competitorKey": "sal"}, "votes": "576",
                  "share": {"basis": "valid_votes_same_scope", "numerator": "576", "denominator": "960"}}
        row = dict(place={"placeKey": "uat:90001"}, race={"leader": leader, "tied": False})
        query = dict(occurrenceKey=contest, office="president", contestKey=contest + ":president:national")
        result = reply("election_result_scopes", query=query, items=[row])
        self.assertEqual(missing("runoff", [result]), {"national"})
        for key in ("occurrenceKey", "contestKey", "office"):
            self.assertIn("uat:90001", missing("runoff", [{**result, "query": {**query, key: "other"}}]))
        query["scopeKey"] = None
        row["office"] = None
        self.assertEqual(missing("runoff", [result]), {"national"})
        query["scopeKey"] = "national"
        self.assertIn("uat:90001", missing("runoff", [result]))
        del query["scopeKey"]
        row["race"]["tied"] = True
        self.assertIn("uat:90001", missing("runoff", [result]))

    def test_turnout_and_valid_votes_are_independent(self):
        day = "ro:local:2032:2032-05-02"
        office = "county_council_president"
        query = dict(occurrenceKey=day, office=office, contestKey=f"{day}:{office}:county:AB")
        votes = {"competitor": {"competitorKey": "ori"}, "value": "110", "measure": "votes",
                 "share": {"basis": "valid_votes_same_scope", "numerator": "110", "denominator": "440"}}
        place = {"place": {"placeKey": "uat:90003"}, "tallies": [votes], "participation": None,
                 "turnout": [{"measure": "registered", "status": "SUSPECT"}]}
        result = reply("election_result", query=query, item=place)
        self.assertEqual(missing("turnout", [result]), {"uat:90002"})
        votes["measure"] = "mandates"
        self.assertIn("uat:90003", missing("turnout", [result]))

    def test_ins_scope_and_units(self):
        cell = dict(periodicity="ANNUAL", periodStart="2020-01-01", periodEnd="2020-12-31",
                    territory={"code": "CJ", "level": "NUTS3"}, value="1500000",
                    datasetCode="CNTTEST", unit={"scaleFactor": "1"}, currency="RON")
        result = reply("ins_series", items=[cell], meta={"descriptor": {"code": "CNTTEST", "hasLau": False}})
        self.assertEqual(missing("units", [result]), {"2019"})
        for bad in [{"currency": "EUR"}, {"periodEnd": "2020-06-30"}, {"unit": {"scaleFactor": "1000"}},
                    {"territory": {"code": "CJ", "level": "LAU"}}]:
            self.assertIn("2020", missing("units", [{**result, "items": [{**cell, **bad}]}]))
        self.assertIn("national-lei", missing("contrast", [result]))
        cell.update(datasetCode="POPTEST", unit={"baseUnit": "persons", "scaleFactor": "1"},
                    currency=None, value="400000", members=[])
        self.assertIn("CJ", missing("levels", [result]))
        cell["members"] = [{"dimension": "D0", "code": "1"}, {"dimension": "D1", "code": "105"}]
        self.assertNotIn("CJ", missing("levels", [result]))

    def test_catalog_only_needs_support(self):
        x = {"datasetCode": "EMPTYTEST", "matchStrategy": "NO_DATA", "value": None}
        result = reply("ins_snapshot", query={"territoryCode": "CJ", "datasetCodes": ["EMPTYTEST"]}, items=[x])
        self.assertIn("EMPTYTEST", missing("latest", [result]))
        x["dataStatus"] = "CATALOG_ONLY"
        self.assertNotIn("EMPTYTEST", missing("latest", [result]))
        self.assertIn("NO_SUCH", missing("latest", [result]))
        for query in [{"territoryCode": "CJ"}, {"territoryCode": "CJ", "datasetCodes": None}]:
            self.assertIn("NO_SUCH", missing("latest", [reply("ins_snapshot", query=query, items=[])]))

    def test_category_checks_require_county_and_counted_states(self):
        row = dict(category="salarii", found=30, notFound=12, blocked=15, unknown=3)
        query = {"groupBy": "category_coverage", "filter": {"county": {"eq": "Valea Brumei"}}}
        result = reply("aggregate", query=query, items=[row])
        self.assertEqual(missing("salary", [result]), {"county", "blocked"})
        row["recordedChecks"] = 80
        self.assertIn("salarii", missing("salary", [result]))
        row["recordedChecks"] = 60
        query["filter"] = {}
        self.assertIn("salarii", missing("salary", [result]))

    def test_county_hint_is_evidence_for_one_exact_county(self):
        row = dict(kind="county", value="Dealul Lung", hint="27 UATs")
        result = reply("filter_values", query={"dim": "county"}, items=[row])
        self.assertNotIn("county", missing("claim", [result]))
        self.assertIn("county", missing("salary", [result]))
        row["value"] = "Lunca Nordului"
        self.assertIn("county", missing("claim", [result]))

    def test_registry_pages_keep_observations_distinct(self):
        observations = [dict(id=f"r2-obs-{i}", name="Orizont Verde", county="Valea Brumei",
                             registryNumber=str(i % 3), snapshot={"id": "r2", "isCurrent": True},
                             sourceReportsPublicUtility=i < 3) for i in range(1, 6)]
        a, b = [reply("ngo_registry_records", items=page) for page in [observations[:2], observations[2:]]]
        self.assertIn("observations", missing("identity", [a, a]))
        self.assertEqual(missing("identity", [a, b]), {"ambiguous"})
        observations[-1]["snapshot"]["isCurrent"] = False
        self.assertIn("observations", missing("identity", [a, b]))

    def test_ngo_year_label_null_zero_and_availability(self):
        income = "Venituri totale - la 31.12.2020"
        aid = "Ajutoare din fonduri publice (lei, indicator de test)"
        rows = [dict(fiscalYear=year, indicators=[dict(label=income, value=value), dict(label=aid, value=grant)])
                for year, value, grant in [(2021, "200000", None), (2022, "250000", "0")]]
        f = dict(availability="available", fiscalYears=[2022, 2021], statements=rows)
        result = reply("ngo_organization_profile", item={"cui": "99000025", "financials": f})
        self.assertEqual(missing("money", [result]), {"fiscal"})
        rows[0]["indicators"][1]["value"] = "0"
        self.assertIn("2021", missing("money", [result]))
        f["availability"] = "not_loaded"
        self.assertEqual(missing("money", [result]), REQUIRED["money"])

    def test_inactive_as_of_and_start_date(self):
        data = dict(declaredFiscallyInactive=True, queryDate="2025-01-21", inactivatedOn=None)
        a = dict(cui="98003011", anafRegistration={"availability": "available", "data": data})
        result = reply("ngo_organization_profile", item=a)
        self.assertEqual(missing("dates", [result]), {"98003010"})
        data["inactivatedOn"] = data["queryDate"]
        self.assertEqual(missing("dates", [result]), REQUIRED["dates"])
        del data["inactivatedOn"]
        self.assertEqual(missing("dates", [result]), REQUIRED["dates"])

    def test_ambiguous_names_do_not_fill_blank_utility_flags(self):
        profiles = [dict(name="Asociația " + name, cui=None, registryNumber="87/X/2016",
                         sourceReportsPublicUtility=flag)
                    for name, flag in [("Lunca Florilor", False), ("Flori de Luncă", None)]]
        r = reply("ngo_registry_profile", item={"status": "ambiguous", "profiles": profiles})
        self.assertFalse(missing("candidates", [r]))
        profiles[1]["sourceReportsPublicUtility"] = False
        self.assertIn("alternatives", missing("candidates", [r]))

    def test_event_wide_list_is_distinct_from_a_contest(self):
        names = [dict(kind="party", label=name) for name in ["Azur", "Salcia", "Cobalt"]]
        page = reply("election_competitors", items=names, query={"eventKey": "ro:presidential:2031"},
                     meta={"total": 3, "hasMore": False})
        self.assertEqual(missing("ballots", [page]), {"dates"})
        page["meta"]["hasMore"] = True
        self.assertIn("competitors", missing("ballots", [page]))

    def test_current_link_is_not_historical_evidence(self):
        lookup = reply("ngo_registry_record", link="https://fixture.invalid/ngos/registry",
                       item={"id": "r1-obs-1", "snapshot": {"id": "r1", "isCurrent": False}})
        self.assertIn("historical", missing("archive", [lookup]))
        lookup["item"]["snapshot"]["sourceUrl"] = "https://fixture.invalid/source/r1"
        self.assertEqual(missing("archive", [lookup]), {"edition"})

    def test_rounds_do_not_share_a_result(self):
        key = "ro:presidential:2038:2038-05-09"
        query = dict(occurrenceKey=key, office="president", contestKey=key + ":president:national")
        tally = dict(measure="votes", value="385", competitor={"competitorKey": "sal"},
                     share=dict(numerator="385", denominator="1100", basis="valid_votes_same_scope"))
        row = dict(place={"placeKey": "uat:90021"}, tallies=[tally])
        r = reply("election_result", query=query, item=row)
        self.assertEqual(missing("rounds", [r, r]), {"2038-05-23"})
        query["contestKey"] = "ro:presidential:2038:2038-05-23:president:national"
        self.assertEqual(missing("rounds", [r]), REQUIRED["rounds"])
