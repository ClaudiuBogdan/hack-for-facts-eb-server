# Company profile and statements

The profile describes a single CUI and the facts available in one published ONRC edition. Annual statements are a separate operation. A registration number, a CUI and a CAEN code answer different questions.

[Match the company to statements and beneficiary payments](mcp-company-money.md) for worked examples and offline tests.

## Reading a company profile

- **Identity.** The company name can come from the directory. Other registry fields can be unknown because public observations conflict, are missing or remain unresolved. Absence from the edition cannot establish legal non-registration or closure. When no edition is published, the profile is refused. The statement series has separate availability and disclosure rules.
- **Dates and status.** ONRC recorded a registration date. It cannot establish when a business began. The headline status is a consensus label from the API vocabulary. A public ONRC 1048 observation and ANAF fiscal inactivity are independent facts. Edition, observation and derivation dates have different meanings. None establishes a legal effective date.
- **Public flows.** The company is the named payee. The profile separates the instruments in `byFlowType` and identifies each year and kind in `byYear`. The combined RON total is null for mixed instruments. An empty index cannot establish zero receipts.
- **Activities.** The selected CAEN class is derived from ONRC observations or the fiscal code. The only classified observation need not be an exclusive authorization. An ANAF fiscal token alone has no known revision. An ambiguous selection need not mean inactivity. The separate assumed main activity can be absent, stale, withdrawn or unreadable. A match with leading zeroes can reflect a numeric match. A match flag in the activity rows is meaningful only on a current, eligible ONRC class. Unknown flags differ from false.
- **Financials.** The profile shows only the latest represented year. A source number can remain visible when held. Only reported metrics qualify under the stated policy. A blank form marker cannot establish a reporting form. The ANAF link is a current query and can differ from the retained capture.

The wording comparison below kept the privacy checks, edition pin and refusal behavior fixed. Each response explains the limitations relevant to its fields. The server still returns exact decimal strings.

## Reproduce the comparison

Run from the server at the commit under review. The first three commands work offline.

```sh
pnpm eval:mcp
python3 -B -m unittest discover -s scripts/mcp-eval
python3 -B scripts/mcp-eval/metadata.py --model flash --company get_company_snapshot --confirmation --full --plan
```

OpenCode runs use the configured provider subscription. Run one process at a time on macOS, with a new session per question. Repeat with `--model glm`. Keep numeric logs outside the repository. The [evaluation guide](mcp-tool-selection.md) covers retries, fingerprints and usage accounting.

```sh
python3 -B scripts/mcp-eval/metadata.py --model flash --company get_company_snapshot
python3 -B scripts/mcp-eval/metadata.py --model flash --company get_company_snapshot --confirmation --full
```

The [question sets](../../tests/fixtures/mcp-eval/company.json) use a synthetic CUI and [projected records](../../scripts/mcp-eval/company.py). Each question stands alone. The discovery run uses 17 definitions and free responses. Its word checks can miss reasonable paraphrases or count a quoted source value even when an answer qualifies it.

The confirmation run uses all 120 standard definitions. It asks for one supported choice and a source ID. A passing response must retrieve the correct record with the exact input and cite its ID. Either the snapshot or the series can provide the latest filing. Only the series supplies the historical figure. The answer key stays in the scorer. Format misses are reported separately in the marker fields. This measures a constrained decision with suggested alternatives. It cannot establish open-ended answer quality.

Each comparison changes one operation. For the snapshot, it compares the previous wording with the shorter title, description and applicable result notes together. It cannot separate the effects of individual fields. Use the same commit when reproducing a comparison so neighboring tool descriptions stay fixed.

## Snapshot results

OpenCode 2.6.4 ran DeepSeek V4.1 Flash and Z.ai Coding Plan GLM 5.4 High. Each arm has six questions in each language. All records and source IDs are synthetic. Each cell gives the original and the candidate in that order. Input includes cache reads and writes. The first step and cumulative input are medians across sessions. Extra calls include exploration. A retry means another call to a previously unsuccessful tool.

### Initial screen

The first, 620-byte draft shortened the description without adding result notes. Both versions retrieved and cited evidence every time. Flash lost three first calls on two edition questions and a public flow question, so we revised the draft. The free-response counts are historical diagnostics. The current scorer adds checks for negation and both activity codes. We also corrected the casing of ONRC and the financial metric key in the simulator. The initial scores were left as observed.

| Model | First evidence /12 | RO markers /6 | EN markers /6 | Calls   | Retries | First input        | Cumulative input |
| ----- | ------------------ | ------------- | ------------- | ------- | ------- | ------------------ | ---------------- |
| Flash | 12 → 9             | 4 → 3         | 3 → 4         | 16 → 24 | 0 → 0   | 11,447 → 10,432.5  | 23,153 → 21,158  |
| GLM   | 10 → 10            | 3 → 4         | 4 → 5         | 28 → 21 | 1 → 0   | 10,830.5 → 9,857.5 | 21,993 → 20,018  |

### Full catalog

The new description is 463 UTF-8 bytes, down from 5,024. The table measures actual provider input on the 120-tool catalog. The two optional procurement searches stayed out of this comparison.

| Model | First evidence /12 | RO decisions /6 | EN decisions /6 | Calls   | Retries | First input         | Cumulative input    |
| ----- | ------------------ | --------------- | --------------- | ------- | ------- | ------------------- | ------------------- |
| Flash | 12 → 12            | 6 → 6           | 6 → 6           | 12 → 13 | 0 → 0   | 60,098 → 59,051     | 120,445 → 118,351.5 |
| GLM   | 10 → 11            | 6 → 6           | 6 → 6           | 16 → 16 | 0 → 0   | 57,451.5 → 56,447.5 | 115,102 → 113,118.5 |

Both versions returned a supported choice and citation in all 24 sessions per model. The revised wording saved a median 1,047 first-step input tokens on Flash and 1,005 on GLM in matched pairs. Comparing two medians can give a slightly different number. Flash made one extra call. On some public-flow questions GLM tried the general entity profile first. The simulator supplied the breakdown only on the company profile. These are small, constrained trials. The initial and final panels differ in prompt, scorer, result notes and catalog size, so the change between panels cannot be attributed to wording alone.

Keep the revised label and notes. If a client omits the notes or a boundary regresses, restoring the previous description and removing the added summary text requires no identifier, schema or permission change.

## Financial statement results

The series is about statements for one CUI. A public body or nonprofit may file a statement too. Known non-public organizations remain excluded. ANAF observations begin in financial year 2019. Earlier Ministry data cover financial years 2008–2018. A layout fingerprint identifies the indicator arrangement. It cannot authenticate the numerical values or prove that a current ANAF link still shows a stored observation.

A year has its own admission policy and per-metric status. Only a reported figure qualifies for comparisons. A hold can coexist with a visible source value. The qualified net result comes from the evaluator. Legacy quality flags are advisory and their absence gives no assurance. The two most recent entries can be several years apart. A reported difference between those entries cannot establish year-on-year growth across a gap.

Long-form records establish that a statement was filed even when it has no typed entry. The separate Ministry IFRS file can supply unqualified source figures. Its turnover is the form's net turnover. Its net result requires both profit and loss. Employees are a headcount. A missing figure may reflect a blank or a layout without one verified mapping. The recording of a zero is a different observation.

The paired test uses 17 definitions. It holds the profile constant, varies the financials label and summary notes, and requires the matching CUI, a correct choice and a citation. In one pair the turnover numbers and question stay fixed while the form marker, its evidence and the computed comparison change. In another pair the same turnover question covers a blank value and an observed zero. The edition question checks whether the profile is still discoverable.

```sh
python3 -B scripts/mcp-eval/metadata.py --model flash --company get_company_financials --confirmation --plan
python3 -B scripts/mcp-eval/metadata.py --model glm --company get_company_financials --confirmation --cases gap long blank zero intervening
```

Repeat with the other model. Remove the case filter for all ten pairs. A run logs the provider, shuffled schedule fingerprint, scores and usage counters. The [summarizer](../../scripts/mcp-eval/summarize.py) accepts one log on standard input.

The first statement draft used 743 bytes. It left a gap in the series open to interpretation as a missing filing and made the zero caveat depend on an IFRS result. The revised 821-byte description and notes clarify both cases. The original used 3,236 bytes. We aligned the two versions of the blank-value question and added a zero and a filing outside the series between two represented years. The revised comparison uses those three cases plus a gap and a long-form filing.

| Panel   | Model | RO decisions | EN decisions | First evidence | Calls   | Retries | First input        | Cumulative input    |
| ------- | ----- | ------------ | ------------ | -------------- | ------- | ------- | ------------------ | ------------------- |
| Initial | Flash | 8 → 8        | 8 → 8        | 16 → 16        | 16 → 16 | 0 → 0   | 10,454.5 → 9,887.5 | 21,183 → 20,076     |
| Initial | GLM   | 8 → 8        | 8 → 8        | 16 → 16        | 17 → 21 | 0 → 0   | 9,877.5 → 9,314.5  | 20,010.5 → 18,962.5 |
| Revised | Flash | 5 → 5        | 5 → 5        | 10 → 10        | 10 → 10 | 0 → 0   | 10,462.5 → 9,913   | 21,206.5 → 20,141   |
| Revised | GLM   | 5 → 5        | 5 → 5        | 10 → 10        | 10 → 10 | 0 → 0   | 9,879 → 9,340      | 20,051 → 18,954     |

The original and revised versions passed all 40 follow-up decisions with one call each. Median paired first-step savings were 548 tokens on Flash and 542 on GLM. GLM's initial comparison used four additional calls across 16 candidate sessions. Their absence in the follow-up does not prove that the revision eliminates extra calls, because the cases differ. The revised wording preserves a distinction between the last two available figures and a year-on-year comparison. Neither the calculation nor any returned metric changed.

The original snapshot confirmation is reproducible at `beacb633`. Run the revised statement comparison at `27d862e9` to hold the other descriptions fixed. The rejected pilot copies and old free-text heuristics are historical observations. The committed runner tests the current implementation. The [catalog comparison](mcp-catalog-discovery.md) places both operations alongside the other datasets.
