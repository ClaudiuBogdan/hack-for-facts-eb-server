# Search and agent citation checks

Use these checks for changes to budget snapshots, public company records, language links, dataset descriptions or agent guides. They compare the public representations a reader can actually open. They do not measure ranking, model tool selection or generated answers.

## Reproduce

Use Node 24 and the repository's pinned pnpm version. Start with `pnpm install --frozen-lockfile`. No local database, login, API token, model provider or browser is needed.

| Command                                                                                       | Purpose                                                                                      |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `pnpm exec vitest run tests/unit/agent-search tests/unit/budget/mcp-financial-values.test.ts` | Synthetic contracts and rejection cases. These run with the normal unit suite in CI.         |
| `pnpm eval:agent-search dev`                                                                  | Compare the dev API at dev-api.transparenta.eu with dev.transparenta.eu after both rollouts. |
| `pnpm eval:agent-search prod`                                                                 | Verify public citations through transparenta.eu/mcp and transparenta.eu after promotion.     |

Use the same server revision for both live runs. The runner sends sequential anonymous reads with a 2.5 second pause for MCP, 350 ms for pages and a 20 second deadline per request. Allow about 20–40 minutes depending on the number of records and the response time. On HTTP 429 it retries once after the server’s delay plus three seconds (60 seconds by default). It reports the retry count and fails on a second rejection or an unsupported delay. It only accepts the named environments. It exits unsuccessfully on any failed case. A failed transport, missing row, unexpected redirect or coverage change needs investigation before promotion. Do not edit the expected results to make the gate pass. Public releases can change, so the exact amounts and record counts need not stay fixed.

## The 50 cases

- **20 budget questions.** Five public institutions, two closed years and two execution scopes. Each question requires one execution row, a publisher and reports portal, and a link that preserves the CUI, year, creditor, unit, nominal prices and report type. Open the returned path in Romanian and English. Compare the displayed spending with the MCP decimal amount, down to the cent. Dev uses the dev client for public links generated with a production origin.
- **One missing year.** An unavailable future year must have no execution or commitment amount. The offline checks separately protect zero.
- **20 company pages plus one coverage check.** Inspect the public procurement records of a fixed directory sample. Require a local record link on each individual row, even when the date is missing. In the buyer totals table, a dash in the first column can mean an unnamed buyer. A purchase count there represents a group and has no individual record link. Reject malformed record rows. Open each distinct record and check its ID, date, reported buyer when named, and displayed whole-lei amount when present against a separate MCP read. A dash makes no amount claim. No row may be invented for a withheld purchase. Profiles without rows are valid, but the whole sample cannot be empty. A missing SEAP section or an explicit temporary read failure gets at most two further checks, 16 seconds apart to let the payer slot clear. The summary counts these separately. Persistent gaps fail as `partial-payers`, even with HTTP 200.
- **Five INS datasets.** Check both languages, reciprocal links, a self-canonical URL, Dataset metadata, creator and the original TEMPO matrix reference.
- **Two translated landing pages and one discovery check.** Verify procurement and MCP canonicals and alternates, the footer link, section sitemap, municipal comparison skill and bill-to-vote example.

## Direct purchase pages

Run the fast check separately from the 50 cases. Supply the full client source SHA embedded in the running build. Use a private, independently reviewed sample outside Git with one line per record, either `CLOSED <64 lowercase hex characters>` or `OPEN <64 lowercase hex characters>`. The label describes the expected **page** including all displayed rows. Do not copy labels from the HTML being tested. Keep only the label and ID. Compare the same records on both sites for one publication. Use up to five records for the shared sample.

```sh
pnpm exec tsx scripts/agent-search/run-purchase-indexing.ts dev closed "$CLIENT_SHA" < "$SAMPLE"
pnpm exec tsx scripts/agent-search/run-purchase-indexing.ts prod closed "$CLIENT_SHA" < "$SAMPLE"
```

Use `closed` for the current baseline. Use `selective` only for a candidate serving both outcomes. It requires at least one of each. Dev accepts up to 20 distinct IDs. Production accepts at most five, for ten pages across the two languages. Coordinate the production run with the release owner. The runner waits one second between production requests. Both modes check anonymous Romanian and English HTML, status, language, revision, crawler directives and canonical and language links. Dev must always have a site-wide exclusion header. An open page must point to its own host in each environment. Any redirect, failed read or disagreement fails the run. The script prints counts and fixed failure categories only.

This verifies page delivery. It cannot certify source classification, other public representations or actual inclusion in search. Verify the API release and independently reviewed decisions for the same publication before using this result for a release.

## Privacy and interpretation

The live runner uses public organization identifiers and compares replies in memory. It writes no fixtures. Share only aggregate counts, fixed case labels, revisions and failure categories. Never commit response bodies, scraped names, headers, credentials, query exports, private prompts or environment files. Use synthetic data for new offline examples. Keep diagnostics under the ignored `scripts/output/` directory and never stage it.

For a separate agent-quality review, pose each of the 20 budget questions in a new session without giving it the tool name. Ask for the exact year, scope, nominal RON spending, publisher and a reproducible link. Score agreement with the deterministic checks. Record only counts and failure categories. A useful target is at least 18 fully sourced answers out of 20 and zero links that contradict their claims. Record the model and date separately. Do not treat a deterministic pass as a model score.

[Earlier agent study](mcp-agent-evaluation.md) · [Data cross-checks](mcp-data-crosschecks.md) · [Public guide](https://transparenta.eu/connect/mcp)
