import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { sql, type Kysely } from 'kysely';
import { err, ok } from 'neverthrow';

import {
  databaseError,
  serviceUnavailable,
  NATURAL_PERSON_LEGAL_FORMS,
  type ProdDatabase,
} from '@/modules/shared/index.js';

import { isCapabilityError } from './registry-sql.js';
import {
  anafPageKey,
  selectAnafEditions,
  type AnafEdition,
  type AnafKey,
  type AnafSecondaryLink,
  type AnafSecondaryReader,
  type AnafSecondaryRequest,
} from '../../core/anaf-secondary-links.js';
import { isCivilDate } from '../../core/analytics-release.js';

/** The registry's legal-person forms, as the data platform's edition builder lists them. */
const LEGAL_PERSON_FORMS = [
  'GEIE',
  'GIE',
  'INCD',
  'RA',
  'SA',
  'SC',
  'SCA',
  'SCE',
  'SCS',
  'SE',
  'SNC',
  'SRL',
];

const EditionSchema = Type.Object({
  effectiveDate: Type.String(),
  taxpayerClass: Type.Union([Type.Literal('LARGE'), Type.Literal('MEDIUM')]),
});
const CodeSchema = Type.String({ pattern: '^[1-9][0-9]{1,9}$' });
const LinkSchema = Type.Composite([
  EditionSchema,
  Type.Object({
    branch_cui: CodeSchema,
    parent_cui: CodeSchema,
    source_url: Type.String({ pattern: '^https://static[.]anaf[.]ro/[^\\s]+$' }),
    file_sha256: Type.String({ pattern: '^[0-9a-f]{64}$' }),
    page: Type.Integer({ minimum: 1 }),
    ordinal: Type.Integer({ minimum: 1 }),
  }),
]);
const PageSchema = Type.Object({
  count: Type.Integer({ minimum: 0 }),
  secondary: Type.Array(LinkSchema),
  central: Type.Array(LinkSchema),
});

const link = (row: Static<typeof LinkSchema>): AnafSecondaryLink => ({
  branchCui: row.branch_cui,
  parentCui: row.parent_cui,
  edition: { effectiveDate: row.effectiveDate, taxpayerClass: row.taxpayerClass },
  pdf: {
    sourceUrl: row.source_url,
    fileSha256: row.file_sha256,
    page: row.page,
    fileOrdinal: row.ordinal,
  },
});

const observations = (
  { cui, first }: AnafSecondaryRequest,
  editions: readonly AnafEdition[],
  key: AnafKey | null
) => {
  const selected =
    editions.length === 0
      ? sql`false`
      : sql.join(
          editions.map(
            (e) =>
              sql`(l.effective_date = ${e.effectiveDate}::date and l.taxpayer_class = ${e.taxpayerClass.toLowerCase()})`
          ),
          sql` or `
        );
  const after =
    key === null
      ? sql`true`
      : sql`
    ("effectiveDate" < ${key.effectiveDate} or
     ("effectiveDate" = ${key.effectiveDate} and ("taxpayerClass", branch_cui) > (${key.taxpayerClass}, ${key.branchCui})))`;
  const order = sql`"effectiveDate" desc, "taxpayerClass", branch_cui`;

  return sql`
    with visible as materialized (
      select l.effective_date::text as "effectiveDate", upper(l.taxpayer_class) as "taxpayerClass",
             l.branch_cui, l.parent_cui, l.page, l.ordinal, l.source_url, l.file_sha256
      from companies_v2.anaf_secondary_links l
      where (${selected}) and (l.parent_cui = ${cui} or l.branch_cui = ${cui})
        and l.privacy_class = 'public'
        -- Keep the checks correlated. Flattening them into joins can scan the
        -- entire directory and profile history for one large taxpayer.
        and exists (
          select 1 from core.organizations parent where parent.cui = l.parent_cui
            and parent.privacy_class = 'public' and parent.kind in ('company', 'public_entity')
          offset 0
        )
        and not exists (
          select 1 from core.organizations branch where branch.cui = l.branch_cui
            and branch.privacy_class is distinct from 'public'
          offset 0
        )
        -- Any existing tax row for either code must be public.
        and not exists (
          select 1 from companies_v2.fiscal_status tax where tax.cui in (l.parent_cui, l.branch_cui)
            and tax.privacy_class is distinct from 'public'
          offset 0
        )
        and not exists (
          select 1 from core.person_codes listed where listed.code in (l.parent_cui, l.branch_cui)
          offset 0
        )
        and not exists (
          select 1 from companies_v2.onrc_editions e
          join companies_v2.onrc_edition_profiles p on p.edition_id = e.edition_id
          where p.cui in (l.parent_cui, l.branch_cui)
            and (e.public_access_enabled is not true
              or p.privacy_class is distinct from 'public'
              -- Conflicting or unreadable forms carry no form value; one may be a person's.
              -- Only a conflict whose every recorded form is a legal person's is no reason to withhold.
              or (p.legal_person_eligibility = 'unresolved' and not (
                p.eligibility_reason = 'legal_form_multiple_values' and exists (
                  select 1 from companies_v2.onrc_identity_observations o
                  where o.edition_id = p.edition_id and o.cui = p.cui
                  having count(*) = p.identity_observations and bool_and(coalesce(
                    companies_v2.onrc_display_text(o.legal_form_token) = any(${LEGAL_PERSON_FORMS}::text[]), false))
                )))
              or p.eligibility_reason = 'natural_person_form'
              or p.legal_form = any(${NATURAL_PERSON_LEGAL_FORMS}::text[]))
          offset 0
        )
    )
    select (select count(*)::int from visible where parent_cui = ${cui}) as count,
           array(select to_jsonb(v) from visible v where branch_cui = ${cui}
                 order by ${order}) as secondary,
           array(select to_jsonb(v) from visible v where parent_cui = ${cui} and ${after}
                 order by ${order} limit ${first + 1}) as central`;
};

// The published-profile pin cannot cover all historical editions or codes outside
// the directory. Catalogue, admission, count and page share one read-only snapshot.
export const makeAnafSecondaryReader =
  (db: Kysely<ProdDatabase>): AnafSecondaryReader =>
  async (request) => {
    try {
      return await db
        .transaction()
        .setIsolationLevel('repeatable read')
        .setAccessMode('read only')
        .execute(async (trx) => {
          const { rows } = await sql`
            select effective_date::text as "effectiveDate", upper(taxpayer_class) as "taxpayerClass"
            from (select distinct effective_date, taxpayer_class from companies_v2.anaf_secondary_links) editions
            order by effective_date desc, taxpayer_class`.execute(trx);
          if (
            !Value.Check(Type.Array(EditionSchema), rows) ||
            rows.some((e) => !isCivilDate(e.effectiveDate))
          )
            return err(databaseError('Invalid ANAF edition catalogue'));
          const selectedEditions = selectAnafEditions(rows, request.effectiveDate);
          const key = anafPageKey(request, selectedEditions);
          if (key.isErr()) return err(key.error);
          const result = await observations(request, selectedEditions, key.value).execute(trx);
          const page = result.rows[0];
          if (!Value.Check(PageSchema, page))
            return err(databaseError('Invalid ANAF observations'));
          return ok({
            availableEditions: rows,
            selectedEditions,
            asSecondary: page.secondary.map(link),
            centralPage: page.central.map(link),
            visibleObservationCount: page.count,
          });
        });
    } catch (cause) {
      return err(
        isCapabilityError(cause)
          ? serviceUnavailable('ANAF secondary links cannot be verified')
          : databaseError('ANAF secondary links could not be verified', cause)
      );
    }
  };
