"""Small serial calibration against a verified dev port-forward. No credentials or response logs."""
import http.client
import json
import time

# Public records and bounded aggregate reads only. One deliberately invalid call tests errors.
OPERATIONS = (
    ("get_legal_act", {"citation": "Law 300/2013"}),
    ("find_act_publications", {"actId": "52342"}),
    ("get_parliament_law_lineage", {"actId": "52342"}),
    ("get_company_analysis_release", {}),
    ("aggregate_companies", {"shape": "stats"}),
    ("rank_parliament_vote_cohesion", {"billKey": "13594"}),
    ("aggregate_procurement_da_totals", {"finalizationFrom": "2024-01-01", "finalizationTo": "2024-01-31"}),
)


def probe(connection, index, tool, args):
    request = json.dumps({"jsonrpc": "2.0", "id": index, "method": "tools/call",
                          "params": {"name": tool, "arguments": args}}).encode()
    started = time.monotonic_ns()
    connection.request("POST", "/api/v1/mcp", request, {
        "Content-Type": "application/json", "Accept": "application/json, text/event-stream",
        "X-Transparenta-MCP-Probe": "calibration-v1",
    })
    response = connection.getresponse()
    data = response.read()
    micros = (time.monotonic_ns() - started) // 1000
    if response.status != 200 or 'no-store' not in response.getheader("Cache-Control", ""):
        raise SystemExit(f"Stopped on HTTP {response.status} or cache policy mismatch")
    message = json.loads(data)
    if message.get('id') != index:
        raise SystemExit("Unexpected RPC response")
    result = message.get("result", {})
    content = result.get("structuredContent", {})
    ok = not result.get("isError") and content.get("ok") is True
    code = content.get('errorCode')
    if code not in ('BAD_USER_INPUT', 'AUTH_REQUIRED', 'INTERNAL_SERVER_ERROR', 'SERVICE_UNAVAILABLE',
                    'NOT_FOUND', 'INVALID_INPUT', 'BAD_GATEWAY', 'GATEWAY_TIMEOUT'):
        code = None
    print(json.dumps(dict(tool=tool, ok=ok, error=code, client_us=micros, response_bytes=len(data))), flush=True)


if __name__ == '__main__':
    client = http.client.HTTPConnection('127.0.0.1', 39561, timeout=35)
    try:
        cases = OPERATIONS * 3 + (("get_legal_act", {}),)
        for i, (name, arguments) in enumerate(cases):
            if i:
                time.sleep(2.5)
            probe(client, i + 1, name, arguments)
    finally:
        client.close()
