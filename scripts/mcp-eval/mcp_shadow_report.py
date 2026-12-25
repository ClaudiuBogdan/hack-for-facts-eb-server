"""Read one dev API container's unprefixed stdout. Emit aggregates only."""
from collections import Counter, defaultdict
import json
import re
import sys

EVENT = 'transparenta.mcp.shadow.v1'
OUTCOMES = {'ok', 'no_items', 'denied', 'rate_limited', 'tool_error', 'rpc_error', 'aborted'}
TOTALS = ('calls', 'elapsedUs', 'responseBytes', 'unknownBytes', 'probeProcessUs', 'cpuSamples')


def report(lines):
    pending = {}
    groups = defaultdict(Counter)
    first, last, windows = None, None, 0
    for line in lines:
        if EVENT not in line:
            continue
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if not isinstance(row, dict) or row.get('event') != EVENT:
            continue
        start, end = row['since'], row['until']
        if type(start) is not int or type(end) is not int or start > end:
            raise ValueError('Bad window')
        if last is not None and start != last:
            raise ValueError('Noncontiguous windows. Use one uninterrupted container log.')
        if 'rows' in row:
            if row['rows'] != len(pending):
                raise ValueError('Incomplete window')
            for key, sample in pending.items():
                if (start, end) != (sample['since'], sample['until']):
                    raise ValueError('Mixed windows')
                groups[key].update({k: sample[k] for k in TOTALS})
                groups[key]['maxUs'] = max(groups[key]['maxUs'], sample['maxUs'])
            first = start if first is None else first
            windows += 1
            last = end
            pending.clear()
            continue
        key = row['traffic'], row['tool'], row['outcome']
        if (key in pending or key[0] not in ('probe', 'unmarked') or key[2] not in OUTCOMES
                or not re.fullmatch(r'[A-Za-z0-9_.-]{1,128}', key[1])
                or any(type(row[k]) is not int or row[k] < 0 for k in (*TOTALS, 'maxUs'))
                or not row['calls'] or max(row['unknownBytes'], row['cpuSamples']) > row['calls']):
            raise ValueError('Invalid or duplicate observation')
        pending[key] = row
    if pending or not windows:
        raise ValueError('Missing window terminator or no meter output')
    return dict(since=first, until=last, windows=windows,
                rows=[dict(traffic=t, tool=n, outcome=o, **counts)
                      for (t, n, o), counts in sorted(groups.items())])


if __name__ == '__main__':
    print(json.dumps(report(sys.stdin), indent=2))
