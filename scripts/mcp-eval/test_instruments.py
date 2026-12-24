"""Synthetic law and decree controls, including replay against the real count handler."""
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from legislation import FIXTURE, assess, report_for, schedule
from legislation_instruments import COUNT, HELP, instruments
from legislation_records import count_route, legal_result
from metadata import catalog


class InstrumentTests(unittest.TestCase):
    def test_count_tool_uses_the_evaluated_help(self):
        tool = next(t for t in catalog()["tools"] if t["name"] == COUNT)
        self.assertEqual(tool["inputSchema"]["properties"]["filter"]["description"], HELP)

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
        with tempfile.TemporaryDirectory() as work:
            path = Path(work)/"cases.json"
            path.write_text(json.dumps(probes))
            subprocess.run(["node", "--import", "tsx", "--input-type=module", "-e", """
                import {readCatalog} from './tests/fixtures/mcp-eval/catalog.ts'
                import {makeLegalMcpTools} from './src/modules/legal/shell/mcp/tools.ts'
                import {ok} from 'neverthrow'
                import {z} from 'zod'
                import {deepStrictEqual as same} from 'node:assert'
                const cases = (await import(process.argv[1], {with: {type: 'json'}})).default
                const name = 'count_legal_acts'
                const wire = z.fromJSONSchema((await readCatalog()).find(t => t.name === name).inputSchema)
                for (const [args, rows, expected] of cases) {
                    const acts = {countActsBy: async (group, filter) => {
                        same(group, args.groupBy)
                        same(filter, args.filter ?? {})
                        return ok(rows)
                    }}
                    const tools = makeLegalMcpTools({clientBaseUrl: 'https://example.test', acts})
                    const result = await tools.find(t => t.name === name).handler(wire.parse(args))
                    same(result, {ok: true, ...expected})
                }
            """, path.as_uri()], cwd=FIXTURE.parents[3], check=True)
