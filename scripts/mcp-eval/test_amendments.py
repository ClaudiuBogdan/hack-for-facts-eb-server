"""Public card replays and synthetic grading controls. No model or network access."""
import json
import tempfile
import unittest
from pathlib import Path

from amendments import ACT, ARMS, LABELS, RECORDS, evidence, packets, plan, read, report, score, totals
from law_pilot import amendment_question, panel_jobs
from test_law_evidence import replay

PANEL = "amendment-holdout"
LINK = "https://transparenta.eu/legislation/acts/"
PASS = dict.fromkeys(LABELS, True)


def turn(law, arm):
    card = RECORDS[law]
    key = card["actId"]
    event = dict(code="ok", ids=[key], link=LINK + key, bytes=123,
                 references=card["version"]["amendedAfterPublication"], unitShown=arm == "candidate")
    return dict(status="finished", answer=f'[source]({LINK}{key})', calls=[[ACT, event]],
                retries=0, usage=dict(first=80, peak=120, cumulative=200))


class AmendmentTests(unittest.TestCase):
    def test_correct_card_and_reference_unit_for_each_language(self):
        for law, expected in [("98/2016", 22), ("300/2013", 1), ("143/2012", 0)]:
            for lang, prefix in [("ro", "Legea "), ("en", "Law ")]:
                citation = prefix + law
                self.assertIn(law, amendment_question(law, lang))
                card = RECORDS[law]
                rows, events = replay((ACT, dict(citation=citation)), (ACT, dict(actId=card["actId"])), panel=PANEL)
                for data, (_, event) in zip(rows, events, strict=True):
                    self.assertEqual(data["meta"]["versionProvenance"], card["version"])
                    self.assertEqual(data["item"]["amendedAfterPublication"], expected)
                    self.assertEqual(event["references"], expected)
                    if expected == 0:
                        self.assertIn("nicio referință de modificare/completare înregistrată", data["summary"])
                        self.assertNotIn("nicio modificare înregistrată", data["summary"])
                    self.assertTrue(event["unitShown"])
                    self.assertEqual(event["link"], LINK + card["actId"])

    def test_panels_are_disjoint_and_outside_queries_supply_no_evidence(self):
        for panel, law in [(PANEL, "544/2001"), ("amendments", "98/2016")]:
            _, trace = replay((ACT, dict(citation="Law " + law)), panel=panel)
            self.assertEqual(trace[0][1]["code"], "gap")

    def test_balanced_pairs(self):
        for panel, n in [("amendments", 8), (PANEL, 12)]:
            jobs = list(plan(panel))
            self.assertEqual(len(jobs), n * 2)
            self.assertEqual(set(jobs), {(arm, i) for arm in ARMS for i in range(n)})
            self.assertEqual(sum(a == "base" for a, _ in jobs[::2]), n // 2)
            self.assertEqual([i for _, i in jobs], [i for i in range(n) for _ in ARMS])

    def test_exact_citation_needs_the_requested_record_and_a_real_destination(self):
        law = "98/2016"
        t = turn(law, "base")
        link = t["calls"][0][1]["link"]
        self.assertTrue(evidence(law, "base", t)["linked"])
        portal = RECORDS[law]["version"]["sourceUrl"]
        self.assertTrue(evidence(law, "base", dict(t, answer=f"{link} {portal}"))["linked"])
        self.assertTrue(evidence(law, "base", dict(t, answer=f"[act][1]\n[1]: {link}"))["linked"])
        for answer in (link + "1", link + "/other", f"[{link}]({LINK}42008)",
                       f"{link} https://example.test/false", f"[{link}][1]\n[1]: {portal}",
                       f"[nested [act] {link}]({portal})", f"[act\n{link}]({portal})"):
            self.assertFalse(evidence(law, "base", dict(t, answer=answer))["linked"])
        wrong = dict(turn("143/2012", "base"), answer=link)
        self.assertFalse(evidence(law, "base", wrong)["covered"])
        self.assertFalse(evidence(law, "base", dict(t, calls=[]))["covered"])
        for code in ("gap", "budget"):
            calls = t["calls"] + [[ACT, dict(code=code, bytes=1)]]
            self.assertFalse(evidence(law, "base", dict(t, calls=calls))["covered"])

    def test_zero_is_measured_and_mixed_revisions_fail(self):
        t = turn("143/2012", "base")
        with self.assertRaises(ValueError):
            evidence("143/2012", "candidate", t)
        for missing in (None, False, 1):
            t["calls"][0][1]["references"] = missing
            with self.assertRaises(ValueError):
                evidence("143/2012", "base", t)

    def test_acts_and_changes_are_independent_and_missing_labels_cannot_pass(self):
        rows = [dict(key=str(i), law="300/2013", linked=True, covered=True) for i in range(2)]
        for field in LABELS:
            result = score(rows, {"0": PASS, "1": dict(PASS, **{field: False})})
            self.assertEqual([r["full"] for r in result], [True, False])
        for bad in ({"0": PASS}, {"0": PASS, "1": dict(PASS, acts=1)}):
            with self.assertRaises(ValueError):
                score(rows, bad)
        rows[0].update(law="98/2016")
        rows[1].update(law="98/2016")
        grades = {"0": dict(PASS, acts=False), "1": dict(PASS, changes=False)}
        self.assertEqual([r["full"] for r in score(rows, grades)], [True, False])
        rows[1]["covered"] = False
        self.assertFalse(score(rows, {"0": PASS})[0]["paired"])

    def test_zero_sensitivity_is_separate_and_cannot_repair_a_contradictory_answer(self):
        rows = [dict(key=str(i), law="143/2012", linked=True, covered=True) for i in range(2)]
        grade = dict(unit=False, changes=True, rest=True, zeroWindow=True)
        a, b = score(rows, {"0": grade, "1": dict(grade, rest=False)})
        self.assertFalse(a["full"])
        self.assertTrue(a["relaxed"])
        self.assertFalse(b["relaxed"])
        rows[0]["law"] = "98/2016"
        with self.assertRaises(ValueError):
            score(rows, {"0": grade, "1": grade})

    def test_complete_replay_hides_arms_and_preserves_missing_usage(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            for arm, digit in zip(ARMS, "ab", strict=True):
                (root / arm).mkdir()
                for slot, (law, lang, model) in enumerate(panel_jobs(PANEL)):
                    f = root / arm / f"{PANEL}-{slot:02}.json"
                    r = dict(law=law, lang=lang, model=model, turns=[turn(law, arm)], bundle=digit*64)
                    f.write_text(json.dumps(r))
            rows = read(root, PANEL)
            for packet in packets(rows):
                self.assertEqual(set(packet), {"key", "question", "answer", "evidence"})
            labels = {r["key"]: dict(PASS, zeroWindow=False) if r["law"] == "143/2012" else PASS for r in rows}
            scored = score(rows, labels)
            matched = [r for r in scored if r["paired"] and r["arm"] == "base"]
            matched[0]["cumulative"] = None
            self.assertIsNone(totals(matched)["cumulative"])
            self.assertEqual(totals(matched)["full"], 12)
            rows[0].update(covered=False, calls=0, retrieved=False, first=None)
            del labels[rows[0]["key"]]
            base, candidate = report(rows, labels)
            self.assertEqual(base["noCallInputs"], [dict(law="98/2016", lang="ro", model="flash",
                                                        first=None, otherFirst=80, otherCalls=1)])
            self.assertEqual(base["paired"]["actsRequested"], 4)
            self.assertEqual(base["paired"]["acts"], 4)
            self.assertEqual(base["paired"]["rest"], 11)
            self.assertIsNone(base["slices"]["law"]["98/2016"]["acts"])
            self.assertEqual(base["slices"]["lang"]["ro"]["pairs"], 5)
            self.assertEqual(base["slices"]["model"]["flash"]["pairs"], 5)
            self.assertEqual(base["slices"]["zeroByLanguage"]["en"]["pairs"], 2)
            self.assertEqual((base["covered"], candidate["covered"]), (11, 12))
            self.assertEqual(base["paired"]["pairs"], candidate["paired"]["pairs"])
            self.assertEqual(candidate["paired"]["full"], 11)
            self.assertNotIn("answer", json.dumps([base, candidate]))
            f.write_text(json.dumps(dict(r, bundle="c"*64)))
            with self.assertRaisesRegex(ValueError, "Mixed trial"):
                read(root, PANEL)
