"""Synthetic response mutations for the offline, case-specific diagnostics."""
import unittest
from copy import deepcopy
from decimal import Decimal

from bulletin_evidence import ITEM, SPEC, review


def example(task):
    month = SPEC["cases"][task]["month"]
    snapshot = "fixture"
    restored = task == "revert"

    def record(kind, **fields):
        body = dict(kind="budget_execution_" + kind, ok=True, item=dict(snapshot=snapshot, **fields))
        return {"observation": {"code": "ok", "content": body}}

    def entry(number, sid, prior):
        doc = {"url": f"https://fixture.invalid/bulletins/{month}/file-{number}.xlsx"}
        source = dict(releaseId=f"r{number}", families=[dict(family="BGC", document=doc)])
        position = (3 if restored else 2) if sid == "now" else (2 if restored and sid == "prior" else 1)
        return dict(selectionId=sid, previousSelectionId=prior, release=source, chainPosition=position)

    before, after = ((2, 1) if restored else (1, 2))
    changes = [entry(after, "now", "prior"), entry(before, "prior", "root" if restored else None)]
    if restored:
        changes.append(entry(1, "root", None))
    head = dict(month=month, status="SELECTED", revisions=changes, current=deepcopy(changes[0]))
    calls = [record("releases", months=[head])]
    links = []
    for i, row in enumerate(changes[:2]):
        source = row["release"]
        document = source["families"][0]["document"]
        links.append(document["url"])
        start = "2025-02-01" if task == "scope" and not i else "2025-01-01"
        end = "28" if task == "revert" else "30" if task in ("blank", "evidence") else "31"
        period = {"start": start, "end": month + "-" + end}
        value = SPEC["cases"][task]["previousRon" if i else "currentRon"]
        cell = "D18" if task == "evidence" and i == 0 else "C12"
        sheet = "xl/worksheets/sheet1.xml"
        node = dict(id=f"n{i}", releaseId=source["releaseId"], document=document, input="BGC",
                    month=month, periodRole="CURRENT", measure="AMOUNT", unit="RON", value=value,
                    lineItem="venituri totale", section="REVENUE", coverageKind="REPORT_PERIOD",
                    referenceYear=2025, comparisonPeriod=None,
                    catalogItem={"itemId": ITEM}, observationKey=sheet + "!" + cell,
                    locator=dict(kind="cell", sheet=sheet, cell=cell),
                    fiscalPeriod=period, reportPeriod=None if value is None else period,
                    component="general_consolidated_budget", executionStatus="ACTUAL",
                    finality="FINAL" if cell == "D18" else "OPERATIVE",
                    disposition="BLANK" if value is None else "FACT")
        edge = dict(selectionId=row["selectionId"], node=node)
        call = record("observations", edges=[edge], pageInfo={"hasNextPage": False})
        call["observation"]["content"]["query"] = {"expectedSnapshot": snapshot}
        calls.append(call)
    return dict(calls=calls, answer=" ".join(links))


def body(attempt, index):
    return attempt["calls"][index]["observation"]["content"]["item"]


class BulletinTest(unittest.TestCase):
    def test_six_reference_checks_and_exact_decimal_controls(self):
        for task, case in SPEC["cases"].items():
            with self.subTest(task=task):
                result = review(task, example(task))["evidence"]
                self.assertEqual(result, dict(chain=True, observations=2, files=2, locators=2,
                                              workbook_keys=2, snapshot_preconditions=True,
                                              more=False, conflict=False))
                if case["changeRon"] is not None:
                    self.assertEqual(Decimal(case["currentRon"]) - Decimal(case["previousRon"]),
                                     Decimal(case["changeRon"]))
                else:
                    self.assertIn(task, ("blank", "scope"))

    def test_same_month_requires_the_direct_predecessor_and_rollback_evidence(self):
        data = example("revert")
        month = body(data, 0)["months"][0]
        month["revisions"].pop()
        self.assertFalse(review("revert", data)["evidence"]["chain"])
        data = example("zero")
        month = body(data, 0)["months"][0]
        month["revisions"].pop()
        self.assertEqual(review("zero", data)["evidence"]["observations"], 2)
        month["current"]["previousSelectionId"] = "elsewhere"
        self.assertFalse(review("zero", data)["evidence"]["chain"])

    def test_later_calls_cannot_erase_same_snapshot_proof_or_rescue_a_moved_snapshot(self):
        for other_month in (True, False):
            with self.subTest(other_month=other_month):
                data = example("revert")
                data["calls"].append(deepcopy(data["calls"][0]))
                last = body(data, -1)
                row = last["months"][0]
                if other_month:
                    row["month"] = "2025-01"
                else:
                    row["revisions"] = row["revisions"][:1]
                    row["revisionsTruncated"] = True
                self.assertEqual(review("revert", data)["evidence"]["observations"], 2)
                last["snapshot"] = "moved"
                self.assertFalse(review("revert", data)["evidence"]["chain"])

    def test_a_conflicting_prior_or_missing_ancestor_does_not_prove_a_rollback(self):
        data = example("revert")
        revisions = body(data, 0)["months"][0]["revisions"]
        revisions[1]["previousSelectionId"] = revisions[2]["selectionId"] = None
        self.assertFalse(review("revert", data)["evidence"]["chain"])
        data = example("zero")
        body(data, 0)["months"][0]["revisions"][1]["selectionId"] = "other"
        self.assertFalse(review("zero", data)["evidence"]["chain"])

    def test_conflicting_prefixes_on_one_snapshot_require_review(self):
        data = example("precise")
        data["calls"].append(deepcopy(data["calls"][0]))
        body(data, -1)["months"][0]["revisions"][1]["selectionId"] = "elsewhere"
        check = review("precise", data)["evidence"]
        self.assertTrue(check["conflict"])
        self.assertFalse(check["chain"])

    def test_quoted_links_and_no_answer(self):
        data = example("blank")
        data["answer"] = ' '.join('"' + u + '"' for u in data["answer"].split())
        self.assertEqual(review("blank", data)["evidence"]["files"], 2)
        data["answer"] = None
        check = review("blank", data)["evidence"]
        self.assertEqual((check["observations"], check["files"]), (2, 0))

    def test_missing_blank_zero_unit_and_partial_filter_are_distinct(self):
        for change in ({"value": "0"}, {"unit": "FRACTION"}, {"periodRole": "COMPARISON"},
                       {"catalogItem": None}, {"releaseId": "unrelated"},
                       {"reportPeriod": {}}, {"disposition": "UNRESOLVED"}):
            with self.subTest(change=change):
                data = example("blank")
                body(data, 1)["edges"][0]["node"].update(change)
                self.assertEqual(review("blank", data)["evidence"]["observations"], 1)
        data = example("blank")
        body(data, 1)["edges"] = []
        self.assertEqual(review("blank", data)["evidence"]["observations"], 1)

    def test_qualifications_are_separate_from_retrieval(self):
        data = example("evidence")
        data["calls"][2]["observation"]["content"].pop("query")
        body(data, 2)["edges"][0]["node"]["locator"] = None
        data["answer"] = "https://fixture.invalid/unrelated"
        check = review("evidence", data)["evidence"]
        self.assertEqual((check["files"], check["locators"], check["workbook_keys"]), (0, 1, 2))
        self.assertFalse(check["snapshot_preconditions"])
        body(data, 2)["snapshot"] = "other"
        self.assertEqual(review("evidence", data)["evidence"]["observations"], 1)

    def test_a_second_read_can_supply_a_missing_locator_but_not_change_the_source(self):
        data = example("precise")
        data["calls"].append(deepcopy(data["calls"][1]))
        body(data, 1)["edges"][0]["node"]["locator"] = None
        check = review("precise", data)["evidence"]
        self.assertEqual((check["observations"], check["locators"]), (2, 2))
        body(data, 3)["edges"][0]["node"]["document"]["url"] = "https://fixture.invalid/unrelated"
        check = review("precise", data)["evidence"]
        self.assertTrue(check["conflict"])
        self.assertEqual(check["observations"], 1)

    def test_later_pages_conflicts_and_failed_attempts(self):
        data = example("scope")
        source = body(data, 1)
        source["pageInfo"]["hasNextPage"] = True
        source["edges"].append(deepcopy(source["edges"][0]))
        source["edges"][1]["node"]["id"] = "other"
        data["status"] = "timeout"
        result = review("scope", data)
        self.assertEqual(result["state"], "timeout")
        self.assertTrue(result["evidence"]["more"])
        self.assertTrue(result["evidence"]["conflict"])
        self.assertEqual(result["evidence"]["observations"], 1)
        self.assertEqual(review("blank", {})["evidence"]["observations"], 0)
