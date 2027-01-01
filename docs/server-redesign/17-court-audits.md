# 17 — Audit reports of the Court of Accounts

> Conforms to [`00-foundation-shared-kernel.md`](./00-foundation-shared-kernel.md).
> Module: `src/modules/court-audits/`. No flag: a database without the view answers `ServiceUnavailable`.

"Court of Accounts" is Curtea de Conturi. Never write CCR for it: that is the Constitutional Court.

## 1. Data

One view of the scraper, `court_of_accounts.public_audit_reports` (migration `20261227T100000`), one row per
report, from the Court's online catalogue as read on 25 June 2026. About ten thousand rows; no index beside the key.
The view holds what a page may show; not every entry of the catalogue is in it.

## 2. GraphQL

`courtAuditReports(filter, page, pageSize)`: newest first, `pageSize` ≤ 100. Filters, each `eq`: `entityCui`,
`county` (as the Court writes it), `auditType`, `followUp`, `year` (of `date`); and `q`, below. It is one of the gated index lists:
where the paging gate is on, a caller without an account reads the first page. An institution has at most 30
reports: its page asks for `pageSize: 100`, not the default 20.

What a page must say with the list:

- the day the catalogue was read (`catalogueReadOn`);
- that no report does not mean that the institution was not audited;
- that not every report of the catalogue is listed;
- the Court's own label (`auditedBody`), also beside the institution it was tied to;
- what the date is (`dateKind`): for `catalogue` on a follow-up it is the date of the audit it follows.

`counts` says how many reports each kind has under every filter but `auditType` and `followUp`: follow-ups, and all
others by type. Rows, total and counts come from one pass over the reports, so they cannot disagree. `entityName` is the
name of `entityCui` in our register (`core.public_entities`).

`q: { contains }` (2 letters or digits to 100 signs) searches the names that the answer shows, and nothing else: the
audited body (the title where the Court names none) and the institution. Every word must begin a word there, in any
order, without accents; a number and "CJ" must be whole ones; joining words ("de", "al") do not count. A place is also found by
the words of its letterhead, as in the site search: "primăria X", "consiliul local X", "consiliul județean X", "CJ X".
No sign of the reader's reaches the database as a pattern (`core/search.ts`).

Measured on the dev database on 28 December 2026 (10,541 reports): 135 to 150 ms for any search, the longest included, 15 ms
without one. The names are folded on every search; past about 50,000 reports store them folded instead. One operation may read
the list at most four times (`infra/graphql/security.ts`).

## 3. Not there yet

MCP, REST and a filter by place. The view also has `territory_id`, for reports that name a place whose
town hall is not confirmed as the audited body.

## 4. Testing

`tests/unit/court-audits/`: mapping, bounds, the words of a search, SDL, null filters, a database without the view.
`tests/e2e/court-audits.test.ts`: the SQL on a real PostgreSQL, two pages, the year filter and the others, the counts,
the search (and that it reads only the view), a login without the right.
