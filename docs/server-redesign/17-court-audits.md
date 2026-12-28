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
`county` (as the Court writes it), `auditType`, `followUp`, `year` (of `date`). It is one of the gated index lists:
where the paging gate is on, a caller without an account reads the first page. An institution has at most 30
reports: its page asks for `pageSize: 100`, not the default 20.

What a page must say with the list:

- the day the catalogue was read (`catalogueReadOn`);
- that no report does not mean that the institution was not audited;
- that not every report of the catalogue is listed;
- the Court's own label (`auditedBody`), also beside the institution it was tied to;
- what the date is (`dateKind`): for `catalogue` on a follow-up it is the date of the audit it follows.

## 3. Not there yet

MCP, REST, search and a filter by place. The view also has `territory_id`, for reports that name a place whose
town hall is not confirmed as the audited body.

## 4. Testing

`tests/unit/court-audits/`: mapping, bounds, SDL, null filters, a database without the view.
`tests/e2e/court-audits.test.ts`: the SQL on a real PostgreSQL, two pages, the year filter and the others, a login
without the right.
