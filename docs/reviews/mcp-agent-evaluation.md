# Using the Transparenta.eu MCP tools as an agent

See the [current reproducible checks](agent-search-evals.md) for the automated dev and production evaluation. The observations below describe the December 2 release.

The [budget guide](mcp-budget-lines.md) covers institution privacy, classification and execution. The [procurement guide](mcp-procurement.md) covers award values, framework limits and comparable percentages. Both include offline regression checks.

## Scope and method

On 2 December 2026 a Codex agent read the live `tools/list` descriptions and input schemas, selected tools for the questions below, and sent anonymous JSON-RPC `tools/call` requests. The dev and production catalogs returned the same 120 tool names in the same order. These are observations from an agent using HTTP. ChatGPT connector discovery, automatic routing, rendering and directory review require separate checks. The figures below are dated examples, so reruns should check the identifiers, reporting periods and data releases too.

Endpoints: [Chronos dev MCP](https://dev-chronos-api.transparenta.eu/api/v1/mcp) and [production MCP](https://api.transparenta.eu/api/v1/mcp). Unless specified, calls below used dev. To replay a call, send the tool name and arguments in a JSON-RPC request. For example:

```sh
curl -sS https://dev-chronos-api.transparenta.eu/api/v1/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_election_event","arguments":{"eventKey":"ro:presidential:2025"}}}' |
  jq '{error, isError:.result.isError, data:.result.structuredContent}'
```

## Questions, calls and answers

### 1. Which local authority does “Săcele” refer to?

On both endpoints, `resolve_entity({"query":"Săcele"})` selected **SACELEANA SRL**, CUI `20441907`, with confidence `0.90`. It supplied one company and no alternatives. This would misidentify the authority if the agent followed the advertised “use this first” guidance and accepted the hit.

On dev, `search_entities({"query":"Săcele","isUat":true,"limit":2})` returned **Municipiul Săcele**, Brașov, CUI `4317649`, and **Comuna Săcele**, Constanța, CUI `4859992`. With just the place name, the appropriate next response is to ask which county the user means. The more specific input `resolve_entity({"query":"Municipiul Cluj-Napoca"})` returned the expected authority, CUI `4305857`, and territory `siruta:54975`. Its confidence was also `0.9`. Kind, name and county discriminate between these cases better than the confidence value alone.

### 2. Cât a cheltuit Municipiul Cluj-Napoca în execuția bugetară din 2024?

`resolve_budget_filter({"dim":"entity","q":"Municipiul Cluj-Napoca","limit":3})` returned the UAT and its parking service. The exact UAT label identified CUI `4305857`. `get_budget_entity_snapshot({"cui":"4305857","year":2024})` then returned **2,799,613,191.74 RON** in expenses, **3,444,822,659.28 RON** in income and **645,209,467.54 RON** in balance for `EXECUTION_DETAILED`. The production call returned the same amounts. A separate annual-series and creditor-row check confirmed one detailed execution row and the same expense total. [Budget scope and cross-check](mcp-data-crosschecks.md#cluj-napocas-2024-expenditure) The tool explicitly separates commitments and returns decimal text. The observed snapshot returned an obsolete `/buget/4305857` client route. The candidate links to the supported entity page. [Municipiul Cluj-Napoca](https://transparenta.eu/entities/4305857)

### 3. How much did Cluj-Napoca count in direct purchases finalized during 2024?

`aggregate_procurement_da_totals({"buyerFiscalCode":"4305857","finalizationFrom":"2024-01-01","finalizationTo":"2024-12-31"})` returned **20,036,120.24 RON excluding VAT**, counted across **719 of 900** purchases. The release timestamp was `2026-12-01T08:49:51.114889Z`.

The general `aggregate_procurement_totals` tool independently returned the same money and count for request `{"id":"Cluj-DA-2024","filters":{"procurementKinds":["direct_acquisition"],"buyerCode":"4305857","from":"2024-01-01","to":"2024-12-31"},"valueKinds":["awarded"]}` inside its `requests` array. Its explanation accounts for the other 181 purchases as 172 refused and nine under review. Fact build `4` and the disclosure timestamp identify the response. These are awarded purchase values. Cash payments would require a different source.

### 4. Give me a source I can open for one of those purchases.

`list_procurement_da_purchases` with the preceding buyer fiscal code, finalization dates and `pageSize:1` returned **DA37257147**, finalized **31 December 2024** with counted value **10,920.0 RON excluding VAT**. The list supplied the portal code, CPV category and source URL. Passing the returned `purchaseId` (`1ca0c693c32603bd4f1133ceabbfb409ef934ae3932200740f4615ca369a51dd`) to `get_procurement_da_purchase` confirmed both the reported and counted values. A model can cite the returned public record and describe it using the CPV category when the title is withheld. [SEAP direct acquisition DA37257147](https://e-licitatie.ro/pub/direct-acquisition/view/118794252)

### 5. Cine a obținut cele mai multe voturi în turul II al prezidențialelor din 2025?

`get_election_event({"eventKey":"ro:presidential:2025"})` identified the runoff as `ro:presidential:2025:2025-05-18` with office `president`. `list_election_contests` with that occurrence and `pageSize:1` returned one national contest. Its race showed **NICUȘOR-DANIEL DAN**, **6,168,642 votes (53.60%)** of **11,507,695** valid votes, with a lead of **829,589 votes**. The race had status `VERIFIED`, finality `final`, complete geographic coverage and no listed issues. This answers the question about the vote leader.

There are two valid-looking calls for the national result. `get_election_result` with the occurrence, office and `scopeKey:"national"` alone returned “No figures for president at national.” Adding `contestKey:"ro:presidential:2025:2025-05-18:president:national"` returned two tally rows and four turnout figures. The event's `hasNationalTotals:false` describes the office aggregate. It does not establish absence of national contest data. An agent that sees an empty aggregate should inspect the contests before concluding the result is unavailable.

## Negative controls

- The made-up name `ZZZQX Fiscal Evaluation Fictional 78291` returned a successful `resolve_entity` response saying that nothing matched, with no item. An agent can report “no matching identity.”
- Production `get_election_event({"eventKey":"ro:presidential:2099"})` returned `ok:true`, `item:null` and “No published figures for event ro:presidential:2099.” The answer is about published coverage.
- Dev `get_budget_entity_snapshot({"cui":"4305857","year":2099})` returned `ok:true` and omitted the item. Its summary said “No budget data for CUI 4305857.” The same CUI returned figures for 2024. The safe answer is that the requested year lacks data. A zero is a different claim.

## Changes suggested by the live calls

1. For ambiguous names, direct agents to typed search and candidate confirmation. The selected company and the correct exact-name municipality both received the same confidence score.
2. Include the year and report type in an empty budget result. Retain the distinction between missing rows and numerical zero.
3. When an election office aggregate is empty, point the caller to contest discovery and explain when to pass a contest key.
4. Keep the tool-specific strengths demonstrated here: decimal financial values, explicit counting rules, original purchase URLs, and election status and coverage attached to the result.

## Blind check of the release candidate

A second agent chose tools using the candidate’s initialize instructions and 104 tool schemas in a local configuration with elections enabled. It chose typed authority search and county clarification for Săcele, the budget resolver and execution series for Cluj-Napoca, a direct-acquisition aggregate for procurement, and event discovery followed by contest lookup for the presidential result. It selected no tool for a request to change a municipal budget.

Local SDK calls exercised the recovery paths with fixtures. A missing search engine produced a degraded result. An empty office aggregate directed the agent to the contest key, after which a fixture contest returned figures. The model distinguished the vote leader from the authority that certifies the election. Its independent public HTTP attempts returned 403, so the historical live figures above and the fixture checks provide different evidence.

## Local discovery cost

With all 120 tools enabled, a warmed local Fastify benchmark measured a 214,224-byte JSON-RPC response to `tools/list`. Median request times across 16 samples were 2.15 ms for initialization, 23.29 ms for discovery and 2.78 ms for an empty search. These timings exclude network and live queries. An experimental schema cache moved median discovery to 22.27 ms and its 90th percentile from 34.89 ms to 35.36 ms. The release keeps the existing per-request isolation.

## Production release check

On 2 December 2026, both public MCP endpoints negotiated the candidate’s instructions, advertised 120 read-only tools and returned all five widget resources with matching content hashes and the declared network policy. The smoke check exercised the two Săcele authorities, Cluj-Napoca’s 2024 detailed budget with a year-specific entity link, a missing 2099 budget and recovery from an empty election office aggregate. All four production API replicas ran the same image. CI ran 8,599 unit tests and 1,042 integration tests successfully, with 598 tests skipped. [CI build and image scan](https://github.com/ClaudiuBogdan/hack-for-facts-eb-server/actions/runs/46970914893)

In the baseline ChatGPT session, the municipality search rendered an interactive result. The budget question elicited both consolidated and individual figures. The directory review case now explicitly requests the municipality’s own detailed execution and excludes subordinate institutions. The direct-purchase case requests the published line-item count to exercise the detail lookup. A narrow-screen check used a 390 × 844 browser viewport.

## Client destination audit

The landing search accepts a single query at `/?q=`. MCP now generates that destination for new results and translates saved search-widget links to it. The Ion Roată case preserves the diacritic and drops the old redirect parameter. A link to an original external record keeps its own URL.

The audit compared domain links with the deployed client router, its parameter parsers and representative public pages. Budget rankings use the public-institutions page and preserve the requested units and period. PNRR links use dashboard views for projects, county maps and verification signals, with source-specific detail links where the underlying records are available. Company analytics links pin the release. Procurement and NGO URLs carry only selections the target page can represent. Legal counts open legislation analytics, and annual Gazette results retain their original source PDFs. Where the website has no corresponding view, the tool omits that link. Court, parliamentary, INS, election, reference, municipal-transparency and public-enterprise tools were checked for generated links and source URLs.
