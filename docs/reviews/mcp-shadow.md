# Dev MCP shadow metering

Only the HTTP POST handler for `/api/v1/mcp` observes identified JSON-RPC `tools/call` attempts. The switch is `TRANSPARENTA_MCP_SHADOW=1` on the dev API container only. Unset is off. No billing, entitlement checks, new limits, tool changes or account storage. The existing IP bucket, paging decisions, masks, cache policy and agent quota remain independent.

## Read the measurements

The [observer](../../src/app/mcp-shadow.ts) writes count and duration totals once a minute and on graceful close. A final row count closes each window, even an empty one. Use one uninterrupted API container log. Filter through the [report](../../scripts/mcp-eval/mcp_shadow_report.py) directly without storing raw logs. From the server root with the approved Chronos context, run

```sh
kubectl --kubeconfig "$HOME/.kube/chronos.yaml" --context chronos -n transparenta-eu-lab logs deployment/phoenix-lab-api -c api --tail=-1 --since=30m | python3 -B scripts/mcp-eval/mcp_shadow_report.py
```

Check the exact returned window timestamps in epoch milliseconds. A missing or partial window is not a measured zero. Timing starts at route entry and ends at response finish or early close. Reports separate successful envelopes with items, successful envelopes without a top-level item or nonempty items, tool errors, RPC errors, paging denials, rate limiting and interrupted responses. A successful envelope may carry incomplete data. Check evidence separately.

| Metric                      | Interpretation                                                                                                                                                                                                                                |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| calls                       | Completed observations by registered tool, outcome and traffic group. Unknown names collapse into one bucket. Includes denied attempts.                                                                                                       |
| elapsedUs, maxUs            | Total and longest observed route time in microseconds, including waiting. Divide the total by calls for a mean.                                                                                                                               |
| responseBytes, unknownBytes | Sum of declared response lengths and count of missing sizes. Divide by calls less unknown sizes, only when positive. Excludes HTTP headers.                                                                                                   |
| probeProcessUs, cpuSamples  | Total API process CPU microseconds during marked calls without overlap with another observed call, and the sample count. Divide only by positive sample counts. Other work can contribute. Remote DB and search CPU are outside this measure. |

No arguments, results, errors, IDs, principals, IPs or arbitrary header values enter the rows. The fixed probe marker is self-declared and spoofable. Unmarked traffic can include automation. No change to existing log retention. Treat low-volume aggregates as internal. Missing logs, restarts or stdout backpressure can lose observations. This data is unsuitable for billing or reconciliation. Requests rejected before the route handler, discovery, notifications and in-process agents are outside the meter.

## Repeat the calibration

Verify the deployed digest, then use a temporary loopback-only forward to the dev API service on 127.0.0.1 port 39561. Run [the probe](../../scripts/mcp-eval/mcp_shadow_probe.py) with `python3 -B scripts/mcp-eval/mcp_shadow_probe.py`. Close the forward afterwards. The probe sends three serial rounds across seven fixed public operations and one validation control, spaced 2.5 seconds apart. The client stores no credentials or response content. Compare per-outcome counts and response lengths after the window closes. Client time includes the forward and network. Avoid inferring overhead or demand from three samples.

Do not convert response bytes into model tokens, or elapsed time into money. A currency estimate needs approved compute, network and backing-service unit rates plus a defensible allocation. If a tool is unavailable, its failed requests measure only the failure path.

## Deployment and rollback

The Argo application `phoenix-dev-server` manages Deployment `phoenix-lab-api` in namespace `transparenta-eu-lab`. Its patch replaces the deployment spec. Set only the flag above on the `api` container of `phoenix-dev-server`. Keep the flag out of shared image defaults and production manifests. If regenerating that patch, retain or deliberately remove the flag. Remove the single environment entry to roll back. Verify the ready deployment, ordinary calls and absence of new window events on the replacement pod.

Run `node_modules/.bin/vitest run tests/integration/mcp-shadow.test.ts` with local loopback available, and `python3 -B -m unittest discover -s scripts/mcp-eval -p 'test_mcp_shadow_report.py'`. Also run the existing paging, MCP and auth suites with the switch enabled.
