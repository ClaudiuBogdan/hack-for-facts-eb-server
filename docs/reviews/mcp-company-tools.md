# Company profile and statements

The profile describes a single CUI and the facts available in one published ONRC edition. Annual statements are a separate operation. A registration number, a CUI and a CAEN code answer different questions.

## Reading a company profile

- **Identity.** The company name can come from the directory. Other registry fields can be unknown because public observations conflict, are missing or remain unresolved. Absence from the edition cannot establish legal non-registration or closure. When no edition is published, the profile is refused. The statement series has separate availability and disclosure rules.
- **Dates and status.** ONRC recorded a registration date. It cannot establish when a business began. The headline status is a consensus label from the API vocabulary. A public ONRC 1048 observation and ANAF fiscal inactivity are independent facts. Edition, observation and derivation dates have different meanings. None establishes a legal effective date.
- **Public flows.** The company is the named payee. Totals can combine awards, direct purchases, commitments, subcontracts and payments. The breakdown by instrument matters. An empty index cannot establish zero receipts.
- **Activities.** The selected CAEN class is derived from ONRC observations or the fiscal code. The only classified observation need not be an exclusive authorization. An ANAF fiscal token alone has no known revision. An ambiguous selection need not mean inactivity. The separate assumed main activity can be absent, stale, withdrawn or unreadable. A match with leading zeroes can reflect a numeric match. A match flag in the activity rows is meaningful only on a current, eligible ONRC class. Unknown flags differ from false.
- **Financials.** The profile shows only the latest represented year. A source number can remain visible when held. Only reported metrics qualify under the stated policy. A blank form marker cannot establish a reporting form. The ANAF link is a current query and can differ from the retained capture.

No change to the input, privacy checks, edition pin or refusal behavior is needed to reduce catalog size. Each response explains the limitations relevant to its fields. The server still returns exact decimal strings.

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
