import json
import unittest

from mcp_shadow_report import EVENT, report


def window(i, calls=1):
    w = dict(event=EVENT, since=i, until=i+1)
    return [json.dumps(dict(w, tool='lookup', outcome='ok', traffic='probe', calls=calls,
                            responseBytes=0, unknownBytes=calls, elapsedUs=8, maxUs=7,
                            cpuSamples=0, probeProcessUs=0, extra='private')),
            json.dumps(dict(w, rows=1))]


class ShadowReportTests(unittest.TestCase):
    def test_sums_counts_without_reprinting_logs_or_turning_missing_into_zero(self):
        r = report(['private', '{}'] + window(0) + window(1, 2))
        row, = r['rows']
        self.assertEqual((row['calls'], row['elapsedUs'], row['maxUs'], row['unknownBytes']), (3, 16, 7, 3))
        self.assertNotIn('private', str(r))

    def test_rejects_missing_incomplete_duplicate_and_discontinuous_input(self):
        for lines in ([], window(1)[:1], window(1)[1:], window(1)*2, window(1)+window(3)):
            with self.assertRaises(ValueError):
                report(lines)

    def test_idle_heartbeat_is_observed_zero(self):
        self.assertEqual(report([json.dumps(dict(event=EVENT, since=1, until=2, rows=0))])['rows'], [])
