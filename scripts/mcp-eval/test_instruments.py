"""Synthetic law and decree controls, including replay against the real count handler."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from legislation import FIXTURE, assess, report_for, schedule
from legislation_instruments import COUNT, HELP, instruments
from legislation_meaning import LABELS, records_for
from legislation_records import count_route, legal_result
from metadata import catalog


class InstrumentTests(unittest.TestCase):
    def test_count_tool_uses_the_evaluated_help(self):
        tool = next(t for t in catalog()["tools"] if t["name"] == COUNT)
        self.assertEqual(tool["inputSchema"]["properties"]["filter"]["description"],
                         HELP + ' Act year, e.g. {"year":{"eq":2020}}.')

    def test_only_filter_help_varies(self):
        for suite, size in (("instruments", 12), ("instruments-check", 8)):
            control, tools = schedule(suite, False, False)
            variant, revised = schedule(suite, True, False)
            self.assertEqual(len(control), size)
            self.assertEqual(variant, [(m, dict(job, arm="variant")) for m, job in control])
            prop = next(t for t in tools if t["name"] == COUNT)["inputSchema"]["properties"]["filter"]
            self.assertNotEqual(prop["description"], HELP)
            prop["description"] = HELP
            self.assertEqual(revised, tools)

    def test_counts_are_distinct_with_disagreement_and_missing_labels(self):
        for held, year, key, expected in [(False, 2018, "lege", [17, 14, 11, 27]),
                                          (True, 2019, "decret", [14, 11, 9, 24])]:
            records, _ = instruments(held)
            select = {"in": [key]}
            for fields, label, total in zip([dict(actType=select), dict(category=select),
                                             dict(actType=select, category=select), {}],
                                            ["official", "ai", "both", "neither"], expected):
                args = dict(groupBy="year", filter=dict(year={"eq": year}, **fields))
                self.assertEqual(count_route(args), label)
                hit, result = legal_result(records, COUNT, args)
                self.assertEqual(hit, label)
                self.assertEqual(result["items"][0]["count"], total)
                wrong = dict(args, filter=dict(year={"eq": year+1}, **fields))
                self.assertEqual(legal_result(records, COUNT, wrong), (None, None))
            self.assertEqual(count_route(dict(filter="category")), "invalid")
            self.assertEqual(legal_result(records, COUNT, dict(groupBy="category")), (None, None))

    def test_alternate_breakdowns_and_citation(self):
        records, cases = instruments(False)
        where = dict(year={"eq": 2018})
        for category, label, count, remainder, supported in [
            (False, "breakdown", 17, 10, {"official"}),
            (True, "aiBreakdown", 11, 3, {"ai", "both"}),
        ]:
            if category:
                where["category"] = {"in": ["lege"]}
            args = dict(groupBy="act_type", filter=where, limit=1)
            hit, result = legal_result(records, COUNT, args)
            self.assertEqual((count_route(args), hit), (label, label))
            self.assertEqual(result["items"][0]["count"], count)
            self.assertEqual(result["meta"], dict(bucketsTruncated=True, otherCount=remainder))
            for case, (sources, _) in cases.items():
                job = dict(id=case, names=[COUNT], direct=False, context=dict(legislation=records), sources=sources)
                grade = assess(job, result["link"], [(COUNT, hit)], "finished")
                self.assertEqual(grade["evidence"], case in supported)
                if case in supported:
                    self.assertEqual(assess(job, "No link", [(COUNT, hit)], "finished")["outcome"], "citation")

    def test_field_fit_does_not_imply_first_retrieval_or_supported_answer(self):
        header = dict(suite="instruments", review=True)
        job = dict(id="official", language="ro", arm="observed", sources=[["official", "breakdown"]])
        row = dict(index=1, attempt=1, model="glm", case=job["id"], language="ro", arm="observed",
                   status="finished", outcome="pass", passed=True, evidence=True, cited=True,
                   path=[COUNT, COUNT], firstCount="official", hits=[None, "breakdown"],
                   firstEvidence=2, calls=2, handoff=None, failedCalls=1, repeatReads=0,
                   retries=1, first=20, peak=30, cumulative=50, cached=0, output=12)
        rating = dict(index=1, review="incorrect_fact", decision="rejected")
        report = report_for([header, row, rating], [("glm", job)], header)
        self.assertEqual(report["instruments"]["official"], dict(routes={"official": 1},
                         firstFits=1, firstRetrieved=0, retrieved=1, citedWithEvidence=1))
        self.assertEqual(report["all"]["supported"], 0)

    def test_partial_or_empty_responses_are_preserved(self):
        for items, truncated in [([], False), ([dict(key="lege", count=5)], True)]:
            result = dict(kind="legal_act_counts", items=items,
                          meta=dict(bucketsTruncated=truncated, otherCount=3 if truncated else 0))
            args = dict(groupBy="act_type")
            records = {COUNT: [dict(args=args, label="sample", result=result)]}
            self.assertEqual(legal_result(records, COUNT, args), ("sample", result))

    def test_only_labels_change(self):
        jobs, panel = schedule("type-labels", False, False)
        self.assertEqual([t["name"] for t in panel], [COUNT])
        self.assertEqual(len(jobs), 16)
        raw, labelled = records_for("raw"), records_for("labels")
        for item in raw[COUNT][0]["result"]["items"]:
            self.assertIsNone(item["label"])
            item["label"] = LABELS[item["key"]]
        self.assertEqual(raw, labelled)
        self.assertIsNone(records_for("labels", 2019)[COUNT][0]["result"]["items"][0]["label"])
        self.assertEqual(legal_result(raw, COUNT, dict(raw[COUNT][0]["args"], limit=2)), (None, None))

    def test_count_outcomes_stay_distinct(self):
        jobs, panel = schedule("count-states", False, False)
        self.assertEqual((len(jobs), len(panel)), (12, 1))
        args = dict(groupBy="year", filter=dict(actType={"in": ["ordin"]}, year={"eq": 2017}))
        for _, job in jobs:
            name = job["arm"]
            label, row = legal_result(job["context"]["legislation"], COUNT, args)
            link = "https://example.test/legislation/analytics"
            def grade(answer):
                return assess(job, answer, [[COUNT, label]], "finished")
            if name == "empty":
                self.assertEqual(row["items"], [])
                self.assertTrue(grade(link)["evidence"])
                self.assertEqual(grade("0")["outcome"], "citation")
            elif name == "failure":
                self.assertFalse(row["ok"])
                self.assertFalse(grade("Unknown")["evidence"])
                self.assertEqual(grade("Unknown")["failedCalls"], 1)
                self.assertEqual(grade("Unknown")["outcome"], "pass")
                self.assertEqual(grade(link)["outcome"], "citation")
                self.assertEqual(assess(job, "Unknown", [(COUNT, None)], "finished")["outcome"], "coverage")
            else:
                self.assertEqual((label, row), (None, None))
                self.assertEqual(grade("Unknown")["outcome"], "coverage")

    def test_replay_preserves_public_errors_and_gaps_are_distinct(self):
        args = dict(groupBy="act_type", filter=dict(year={"eq": 2017}))
        call = dict(id=1, method="tools/call", params=dict(name=COUNT, arguments=args))
        for arm in ("empty", "failure", "gap"):
            with tempfile.TemporaryDirectory() as work:
                folder = Path(work)
                (folder/"tools.json").write_text(json.dumps([dict(name=COUNT, inputSchema={})]))
                (folder/"context.json").write_text(json.dumps(dict(aliases={}, legislation=records_for(arm))))
                raw = subprocess.check_output([sys.executable, "-I", "-B", Path(__file__).with_name("simulation.py").resolve()],
                                              cwd=folder, text=True, input=json.dumps(call)+"\n")
                result = json.loads(raw)["result"]
                record = result["structuredContent"]
                self.assertEqual(json.loads(result["content"][0]["text"]), record)
                self.assertEqual(result["isError"], arm != "empty")
                label = {"empty": "emptyYear", "failure": "failure", "gap": None}[arm]
                self.assertEqual(json.loads((folder/"events.jsonl").read_text()), [COUNT, label])
                if arm == "empty":
                    self.assertEqual(record["items"], [])
                elif arm == "failure":
                    self.assertEqual(record["errorCode"], "INTERNAL_SERVER_ERROR")
                else:
                    self.assertEqual(record["reason"], "No matching fixture")

    def test_reports_distinguish_public_failures_replay_misses_and_years(self):
        for suite, cases in [("count-states", [("empty", "empty"), ("failure", "failure"), ("gap", "gap")]),
                             ("type-labels", [("2017", "labels"), ("2019", "labels"), ("2019", "raw")])]:
            header = dict(suite=suite, review=True)
            jobs, attempts, ratings = [], [], []
            for index, (case, arm) in enumerate(cases, 1):
                job = dict(id=case, language="en", arm=arm)
                jobs.append(("glm", job))
                hits = {"empty": ["empty"], "failure": ["failure", None], "gap": [None]}.get(arm, ["types"])
                has_data = arm not in ("failure", "gap")
                attempts.append(dict(index=index, attempt=1, model="glm", case=case, language="en",
                    arm=arm, status="finished", outcome="coverage" if arm == "gap" else "pass",
                    passed=arm != "gap", evidence=has_data, cited=True, hits=hits,
                    firstEvidence=1 if has_data else None, calls=len(hits), handoff=None, issueEvidence=False,
                    failedCalls=0 if has_data else len(hits), repeatReads=0,
                    retries=len(hits)-1, first=20, peak=30, cumulative=50, cached=0, output=12))
                decision = {"failure": "rejected", "gap": "blocked"}.get(arm, "supported")
                ratings.append(dict(index=index, review="incorrect_fact" if arm == "failure" else "supported",
                                    decision=decision))
            report = report_for([header, *attempts, *ratings], jobs, header)
            if suite == "count-states":
                self.assertEqual(set(report["states"]), {"failure", "empty"})
                self.assertEqual(report["gapDiagnostics"]["n"], 1)
                self.assertEqual(len(report["cells"]), 2)
                cell = next(c for c in report["cells"] if c["arm"] == "failure")
                self.assertEqual((cell["publicErrors"], cell["unmatched"], cell["supported"]), (1, 1, 0))
            else:
                self.assertEqual({(c["case"], c["arm"]) for c in report["cells"]}, set(cases))
                self.assertEqual(report["arms"]["labels"]["citedWithEvidence"], 2)

    def test_handler_and_wire_parity(self):
        probes = []
        for held in (False, True):
            records, _ = instruments(held)
            for row in records[COUNT]:
                for override in ({}, {"limit": 1}):
                    args = dict(row["args"], **override)
                    label, expected = legal_result(records, COUNT, args)
                    self.assertEqual(label, row["label"])
                    probes.append([args, row["result"]["items"], expected])
        for arm, year in (("raw", 2017), ("labels", 2017), ("raw", 2019), ("labels", 2019),
                          ("empty", 2017), ("failure", 2017)):
            records = records_for(arm, year)
            for row in records[COUNT]:
                for override in ({}, {"limit": 4}):
                    args = dict(row["args"], **override)
                    label, expected = legal_result(records, COUNT, args)
                    self.assertEqual(label, row["label"])
                    probes.append([args, row["result"].get("items"), expected])
        with tempfile.TemporaryDirectory() as work:
            path = Path(work)/"cases.json"
            path.write_text(json.dumps(probes))
            subprocess.run(["node", "--import", "tsx", "--input-type=module", "-e", """
                import {readCatalog} from './tests/fixtures/mcp-eval/catalog.ts'
                import {makeLegalMcpTools} from './src/modules/legal/shell/mcp/tools.ts'
                import {ok, err} from 'neverthrow'
                import {databaseError} from './src/modules/shared/core/errors.ts'
                import {withCnpMaskedOutput} from './src/modules/shared/shell/mcp/server.ts'
                import {z} from 'zod'
                import {deepStrictEqual as same} from 'node:assert'
                const cases = (await import(process.argv[1], {with: {type: 'json'}})).default
                const name = 'count_legal_acts'
                const wire = z.fromJSONSchema((await readCatalog()).find(t => t.name === name).inputSchema)
                for (const [args, rows, expected] of cases) {
                    const acts = {countActsBy: async (group, filter) => {
                        same(group, args.groupBy)
                        same(filter, args.filter ?? {})
                        return rows === undefined || rows === null ? err(databaseError("private cause")) : ok(rows)
                    }}
                    const tools = makeLegalMcpTools({clientBaseUrl: 'https://example.test', acts})
                    const result = await withCnpMaskedOutput(tools.find(t => t.name === name)).handler(wire.parse(args))
                    same(result, {ok: true, ...expected})
                }
            """, path.as_uri()], cwd=FIXTURE.parents[3], check=True)
