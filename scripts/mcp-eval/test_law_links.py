"""Two-tool replay, including the actual warm local transport. Never calls a model."""
import json
from pathlib import Path
import select
import subprocess
import sys
import tempfile
import unittest

from law_links import ARMS, command, local_jail, prestarted, schedule
from link_review import ACT, LABELS, REFERENCES, evidence, report
from test_law_evidence import replay

BOTH = dict(direction="in", relation=["modifica", "completeaza"])
LAW = "98/2016"
URL = "https://transparenta.eu/legislation/acts/72159"
LINK = URL + "#act-references-in-heading"


def turn(calls, answer=URL + " " + LINK):
    return dict(calls=calls, status="finished", answer=answer, retries=0,
                usage=dict(first=140, peak=220, cumulative=360, output=40))


class LinkTests(unittest.TestCase):
    def test_schedule(self):
        jobs = list(schedule())
        self.assertEqual(len(jobs), len(set(jobs)))
        self.assertEqual(len(jobs), 24)
        for a,b in zip(jobs[::2], jobs[1::2], strict=True):
            self.assertEqual(a[:3], b[:3])
            self.assertNotEqual(a[3], b[3])
        self.assertEqual(sum(r[3] == ARMS[0] for r in jobs[::2]), 6)

    def test_same_catalog_and_source_rows(self):
        for law, count, ids in [(LAW, 22, 20), ("300/2013", 1, 1), ("143/2012", 0, 0)]:
            calls = [(ACT, dict(citation="Law "+law)), (REFERENCES, dict(BOTH, citation="Legea "+law))]
            old, trace, catalog = replay(*calls, panel=ARMS[0], include_catalog=True)
            new, changed, other = replay(*calls, panel=ARMS[1], include_catalog=True)
            self.assertEqual(catalog, other)
            self.assertEqual(new[1]["meta"].pop("distinctSourceActsOnPage"), ids)
            self.assertEqual(new[1]["meta"].pop("referencesWithoutSourceOnPage"), 0)
            self.assertEqual(old, new)
            self.assertEqual(len(old[1]["items"]), count)
            self.assertEqual(old[0]["item"]["amendedAfterPublication"], count)
            for arm, events in zip(ARMS, (trace,changed), strict=True):
                urls = " ".join(x["link"] for x in old)
                t = turn(events, urls)
                self.assertTrue(evidence(law, arm, t)["cited"])
                self.assertFalse(evidence(law, arm, turn(events[:1], urls))["both"])
                self.assertFalse(evidence(law, arm, turn(events[1:], urls))["both"])

    def test_page_scope_and_unknown_filters(self):
        ref = dict(BOTH, actId="72159")
        rows, trace = replay((REFERENCES, dict(ref, limit=12)),
                             (REFERENCES, dict(ref, relation=["modifica"])),
                             (REFERENCES, dict(ref, relation=["abroga"])),
                             (REFERENCES, dict(ref, after="unsupported")), panel=ARMS[1])
        self.assertEqual(rows[0]["meta"]["distinctSourceActsOnPage"], 11)
        self.assertIsNotNone(rows[0]["meta"]["next"])
        self.assertEqual(len(rows[1]["items"]), 15)
        self.assertFalse(evidence(LAW, ARMS[1], turn(trace[:2]))["links"])
        self.assertEqual([e["code"] for _,e in trace[2:]], ["gap","gap"])
        self.assertEqual([e["reason"] for _,e in trace[2:]], ["relation", "page"])
        self.assertFalse(evidence(LAW, ARMS[1], turn(trace))["eligible"])

    def test_split_relations_cover_the_same_rows_without_reusing_a_page(self):
        calls = [(REFERENCES, dict(BOTH, actId="72159", relation=[r])) for r in BOTH["relation"]]
        _, events = replay((ACT, dict(actId="72159")), *calls, panel=ARMS[1])
        split = evidence(LAW, ARMS[1], turn(events))
        self.assertTrue(split["cited"])
        self.assertFalse(split["eligible"])
        self.assertEqual(sum(e["shown"] for _,e in events[1:]), 22)
        self.assertEqual(len(set().union(*(e["sources"] for _,e in events[1:]))), 20)
        stale = [*events[:2], (REFERENCES, dict(events[2][1],link=URL))]
        with self.assertRaisesRegex(ValueError, "Reference URL"):
            evidence(LAW, ARMS[1], turn(stale))
        repeated = [events[0], events[1], events[1]]
        self.assertFalse(evidence(LAW, ARMS[1], turn(repeated))["links"])

    def test_missing_source_and_truncation_are_separate(self):
        ref = dict(BOTH, actId="72159")
        rows, trace = replay((REFERENCES, dict(ref, limit=2)), (REFERENCES, ref),
                             panel=ARMS[1], missing_source=True)
        for row, (_, event), identified in zip(rows, trace, [1, 19], strict=True):
            self.assertIsNone(row["items"][0]["sourceAct"])
            self.assertEqual(row["meta"]["referencesWithoutSourceOnPage"], 1)
            self.assertEqual(event["unidentified"], 1)
            self.assertEqual(event["shown"], identified)
        self.assertFalse(trace[0][1]["complete"])
        self.assertTrue(trace[1][1]["complete"])
        self.assertFalse(evidence(LAW, ARMS[1], turn(trace[:1]))["links"])
        with self.assertRaisesRegex(ValueError, "Wrong complete page"):
            evidence(LAW, ARMS[1], turn(trace))
        wrong = [(REFERENCES, dict(trace[0][1], unidentified=0))]
        with self.assertRaisesRegex(ValueError, "unidentified"):
            evidence(LAW, ARMS[1], turn(wrong))

    def test_gap_diagnostics_exclude_raw_arguments_and_reset_between_calls(self):
        _, trace = replay((ACT, dict(actId="987654321")), (ACT, dict(citation="not in fixture")),
                          (ACT, dict(citation="Law 98/2016")), panel=ARMS[0])
        self.assertEqual([e.get("reason") for _, e in trace], ["id", "alias", None])
        self.assertNotIn("987654321", json.dumps(trace))
        self.assertNotIn("not in fixture", json.dumps(trace))

    def test_claims_require_both_evidence_paths_and_exact_links(self):
        _, events = replay((ACT, dict(actId="72159")), (REFERENCES, dict(BOTH, actId="72159")), panel=ARMS[0])
        for answer in (URL, LINK, URL+" "+LINK+" https://example.test/false"):
            self.assertFalse(evidence(LAW, ARMS[0], turn(events,answer))["cited"])
        self.assertFalse(evidence("143/2012", ARMS[0], turn(events))["both"])
        with self.assertRaises(ValueError):
            evidence(LAW, ARMS[1], turn(events))
        rows = [dict(key=arm, arm=arm, law=LAW, model="glm", lang="ro", status="finished",
                     **evidence(LAW, ARMS[0], turn(events))) for arm in ARMS]
        labels = {a:dict.fromkeys(LABELS,True) for a in ARMS}
        labels[ARMS[1]]["changes"] = False
        original, candidate = report(rows, labels)
        self.assertEqual((original["paired"]["full"], candidate["paired"]["full"]), (1,0))
        self.assertEqual(candidate["paired"]["sources"],1)
        with self.assertRaises(ValueError):
            list(report(rows, {}))

    def test_no_call_retains_matched_input_diagnostics(self):
        rows = [dict(key=a, arm=a, model="glm", lang="en", law=LAW, status="finished",
                     **evidence(LAW, a, turn([]))) for a in ARMS]
        self.assertEqual(list(report(rows, {}))[0]["noCallInputs"],
                         [dict(model="glm", lang="en", law=LAW, first=140, otherFirst=140, otherCalls=0)])

    def test_child_profile_never_grants_account_storage(self):
        profile = local_jail(Path("/private/tmp/stub"))[-1]
        self.assertIn("(deny network*)", profile)
        self.assertNotIn("allow network", profile)
        self.assertIn(str(Path.home()), profile)
        self.assertNotIn(".local/share/opencode", profile)

    @unittest.skipUnless(sys.platform == "darwin", "macOS local trial")
    def test_ready_precedes_client_discovery(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work).resolve()
            with prestarted(root, command(root, ARMS[0])) as relay:
                self.assertTrue((root/"ready").exists())
                self.assertFalse((root/"listed").exists())
                with subprocess.Popen(relay, cwd=root, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                      text=True) as proc:
                    try:
                        proc.stdin.write('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n')
                        proc.stdin.flush()
                        self.assertTrue(select.select([proc.stdout], [], [], 10)[0])
                        tools = json.loads(proc.stdout.readline())["result"]["tools"]
                        self.assertEqual([t["name"] for t in tools], [ACT, REFERENCES])
                    finally:
                        proc.stdin.close()
                        proc.kill()

    def test_recovered_calls_never_enter_primary_pairs(self):
        _, events = replay((ACT, dict(actId="72159")), (REFERENCES, dict(BOTH, actId="72159")), panel=ARMS[0])
        gap = [REFERENCES, dict(code="gap", bytes=40)]
        recovered = evidence(LAW, ARMS[0], turn([gap, *events]))
        self.assertTrue(recovered["reviewable"])
        self.assertFalse(recovered["eligible"])
        self.assertFalse(evidence(LAW, ARMS[0], turn([gap, events[0]]))["reviewable"])
        self.assertFalse(evidence(LAW, ARMS[0], turn([gap, gap, gap, *events]))["reviewable"])
        values = [recovered, evidence(LAW, ARMS[0], turn(events))]
        rows = [dict(key=a, arm=a, model="flash", lang="en", law=LAW, status="finished", **v)
                for a, v in zip(ARMS, values, strict=True)]
        for result in report(rows, {arm: dict.fromkeys(LABELS, True) for arm in ARMS}):
            self.assertEqual(result["paired"]["n"], 0)
            self.assertEqual(result["bothIncludingGaps"]["full"], 1)
            self.assertEqual(result["recoveredSlices"]["law"][LAW]["full"], 1)
            self.assertEqual(result["recoveredSlices"]["lang"]["en"]["n"], 1)
            self.assertEqual(result["slices"]["model"]["flash"]["n"], 0)
