/**
 * Kernel — the read behind the name mask: the registry forms of a page's codes
 * in the published edition and in every sealed one. Pinned on the compiled SQL
 * of the real repository and on what it makes of the rows. One statement per
 * page; a code that any of those editions reads as a natural-person form is
 * one; without a published edition there is no answer, and so no name is served.
 */
import { describe, expect, it } from 'vitest';

import { makeNaturalPersonFormRepo } from '@/modules/shared/shell/repo/natural-person-form-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

/** Synthetic: all fail the company check digit. */
const PERSON = '9921001';
const COMPANY = '9921004';
const UNKNOWN = '9921012';

const published = (cui: string | null, reason: string | null, form: string | null) => ({
  publication_state: 'published',
  edition_id: '7',
  cui,
  eligibility_reason: reason,
  legal_form: form,
  served: cui === null ? null : true,
  recorded_forms: null as unknown,
  person_code: false as unknown,
});

/** A code of the platform's list of persons' codes, whatever the registry has of it. */
const listed = (code: string, over: Record<string, unknown> = {}) => ({
  ...published(code, null, null),
  served: null,
  person_code: true,
  ...over,
});

/** A profile whose rows were read: it shows no form, or they do not all agree. */
const recorded = (cui: string, forms: readonly string[], over: Record<string, unknown> = {}) => ({
  ...published(cui, 'legal_form_multiple_values', null),
  recorded_forms: [...forms],
  ...over,
});

const build = (rows: readonly unknown[]) => {
  const captured: CapturedQuery[] = [];
  const repo = makeNaturalPersonFormRepo(makeCapturingDb(captured, { respond: () => rows }));
  return { repo, captured };
};

describe('natural-person form repository', () => {
  it('reads the forms of the given codes from the published and the sealed editions, in one statement', async () => {
    const { repo, captured } = build([
      published(PERSON, 'natural_person_form', 'PFA'),
      published(COMPANY, 'legal_person', 'SRL'),
    ]);
    const codes = (await repo.naturalPersonCodes([PERSON, COMPANY, UNKNOWN]))._unsafeUnwrap();
    expect([...codes]).toEqual([PERSON]);
    expect(captured).toHaveLength(1);
    const text = (captured[0]?.sql ?? '').replace(/\s+/gu, ' ').trim();
    expect(text).toBe(
      'select c.publication_state, c.edition_id::text as edition_id, p.cui, p.eligibility_reason, p.legal_form, ' +
        'p.served, p.recorded_forms, false as person_code ' +
        'from companies_v2.onrc_current_publication c ' +
        'left join lateral ( ' +
        'select distinct pr.cui, pr.eligibility_reason, pr.legal_form, ' +
        'e.edition_id is not distinct from c.edition_id as served, ' +
        // The rows only where the profile does not already say what every one of them records.
        'case when pr.legal_form is null ' +
        "or pr.legal_form_basis not in ('single_observation', 'consistent_observations') " +
        'then array( ' +
        'select distinct companies_v2.onrc_display_text(o.legal_form_token) as form ' +
        'from companies_v2.onrc_identity_observations o ' +
        'where o.edition_id = pr.edition_id and o.cui = pr.cui ' +
        'and companies_v2.onrc_display_text(o.legal_form_token) is not null ' +
        'order by form) end as recorded_forms ' +
        'from companies_v2.onrc_editions e ' +
        'join companies_v2.onrc_edition_profiles pr on pr.edition_id = e.edition_id ' +
        "where (e.state = 'verified' or e.edition_id = c.edition_id) " +
        'and pr.cui = any($1::text[]) ' +
        ') p on true ' +
        'union all ' +
        'select c.publication_state, c.edition_id::text, l.code, null::text, null::text, null::boolean, ' +
        'null::text[], true ' +
        'from companies_v2.onrc_current_publication c ' +
        'join core.person_codes l on l.code = any($2::text[])'
    );
    const asked = [PERSON, COMPANY, UNKNOWN];
    expect(captured[0]?.parameters).toEqual([asked, asked]);
  });

  it('takes a code by its legal form alone, and by its reason alone', async () => {
    const { repo } = build([
      published(PERSON, null, 'II'),
      recorded(COMPANY, [], { eligibility_reason: 'natural_person_form', served: false }),
      published(UNKNOWN, null, 'SRL'),
    ]);
    const codes = (await repo.naturalPersonCodes([PERSON, COMPANY, UNKNOWN]))._unsafeUnwrap();
    expect([...codes].sort()).toEqual([PERSON, COMPANY].sort());
  });

  it('takes a code by one form its rows record in any of the editions, and leaves one with company forms', async () => {
    const { repo } = build([
      recorded(PERSON, ['PFA', 'SRL']),
      recorded(COMPANY, ['SA', 'SRL']),
      published(UNKNOWN, null, 'SRL'),
      recorded(UNKNOWN, ['PFA', 'SRL'], {
        served: false,
        eligibility_reason: null,
        legal_form: 'SRL',
      }),
    ]);
    const codes = (await repo.naturalPersonCodes([PERSON, COMPANY, UNKNOWN]))._unsafeUnwrap();
    expect([...codes].sort()).toEqual([PERSON, UNKNOWN].sort());
  });

  it('takes a code without any form, unless the served edition records one', async () => {
    const none = { eligibility_reason: 'legal_form_unverified' };
    const { repo } = build([
      recorded(PERSON, [], none),
      recorded(COMPANY, [], { ...none, served: false }),
      published(COMPANY, null, 'SRL'),
      recorded(UNKNOWN, [], { ...none, served: false }),
    ]);
    const codes = (await repo.naturalPersonCodes([PERSON, COMPANY, UNKNOWN]))._unsafeUnwrap();
    expect([...codes].sort()).toEqual([PERSON, UNKNOWN].sort());
  });

  it.each([
    ['first', [published(COMPANY, null, 'SRL'), published(COMPANY, 'natural_person_form', 'PFA')]],
    ['last', [published(COMPANY, 'natural_person_form', 'PFA'), published(COMPANY, null, 'SRL')]],
    [
      'between two others',
      [
        published(COMPANY, null, 'SRL'),
        published(COMPANY, null, 'II'),
        published(COMPANY, null, 'SA'),
        published(UNKNOWN, null, 'SRL'),
      ],
    ],
  ])(
    'takes a code that one edition reads as a natural-person form, whatever the others say (%s)',
    async (_label, rows) => {
      const { repo } = build(rows);
      const codes = (await repo.naturalPersonCodes([COMPANY, UNKNOWN]))._unsafeUnwrap();
      expect([...codes]).toEqual([COMPANY]);
    }
  );

  it('takes a listed code whatever the registry records for it, and one the registry does not have', async () => {
    const { repo } = build([published(COMPANY, null, 'SRL'), listed(COMPANY), listed(PERSON)]);
    const codes = (await repo.naturalPersonCodes([PERSON, COMPANY, UNKNOWN]))._unsafeUnwrap();
    expect([...codes].sort()).toEqual([PERSON, COMPANY].sort());
  });

  it('takes a registry form also when the code is not listed, and a code listed twice once', async () => {
    const { repo } = build([
      published(PERSON, 'natural_person_form', 'PFA'),
      listed(UNKNOWN),
      listed(UNKNOWN),
    ]);
    const codes = (await repo.naturalPersonCodes([PERSON, UNKNOWN]))._unsafeUnwrap();
    expect([...codes].sort()).toEqual([PERSON, UNKNOWN].sort());
  });

  it('leaves a code that every edition reads as a company', async () => {
    const { repo } = build([published(COMPANY, null, 'SRL'), published(COMPANY, null, 'SA')]);
    expect((await repo.naturalPersonCodes([COMPANY]))._unsafeUnwrap().size).toBe(0);
  });

  it('asks for each code once, and leaves out what is not a code', async () => {
    const { repo, captured } = build([published(null, null, null)]);
    const codes = (
      await repo.naturalPersonCodes([PERSON, null, PERSON, undefined, '', COMPANY])
    )._unsafeUnwrap();
    expect(codes.size).toBe(0);
    expect(captured[0]?.parameters).toEqual([
      [PERSON, COMPANY],
      [PERSON, COMPANY],
    ]);
  });

  it('checks publication even for an empty name search when explicitly requested', async () => {
    const { repo, captured } = build([published(null, null, null)]);
    expect((await repo.naturalPersonCodes([], { checkOnEmpty: true }))._unsafeUnwrap().size).toBe(
      0
    );
    expect(captured).toHaveLength(1);
    expect(captured[0]?.parameters).toEqual([[], []]);
    expect((await build([]).repo.naturalPersonCodes([], { checkOnEmpty: true })).isErr()).toBe(
      true
    );
  });

  it('reads nothing when there is no code to ask about', async () => {
    const { repo, captured } = build([]);
    expect((await repo.naturalPersonCodes([null, undefined, '']))._unsafeUnwrap().size).toBe(0);
    expect(captured).toEqual([]);
  });

  it.each([
    ['no publication row', []],
    [
      'an edition that is not published',
      [{ ...published(null, null, null), publication_state: 'unpublished' }],
    ],
    ['a withdrawn edition', [{ ...published(null, null, null), publication_state: 'unavailable' }]],
    [
      'a published state without an edition',
      [{ ...published(null, null, null), edition_id: null }],
    ],
    [
      'a state it does not know',
      [{ ...published(PERSON, null, 'PFA'), publication_state: 'other' }],
    ],
    ['a row that is not a form', [{ ...published(PERSON, null, 'PFA'), legal_form: 7 }]],
    // The statement gives a form only beside its code, and only for a code it was asked about.
    ['a form with no code beside it', [published(null, null, 'PFA')]],
    ['a reason with no code beside it', [published(null, 'natural_person_form', null)]],
    ['a code that was not asked about', [published(COMPANY, null, 'SRL')]],
    [
      'one row that is not a form among the forms of a code',
      [
        published(PERSON, 'natural_person_form', 'PFA'),
        { ...published(PERSON, null, 'SRL'), legal_form: 7 },
      ],
    ],
    ['an empty code', [published('', null, 'PFA')]],
    ['rows that are not a list', [recorded(PERSON, [], { recorded_forms: 'SRL' })]],
    [
      'a row that is not a form in the list',
      [recorded(PERSON, [], { recorded_forms: ['SRL', 7] })],
    ],
    ['a profile that does not say its edition', [recorded(PERSON, ['SRL'], { served: null })]],
    [
      'rows with no code beside them',
      [{ ...published(null, null, null), recorded_forms: ['SRL'] }],
    ],
    ['a listed code that was not asked about', [listed(COMPANY)]],
    ['a listed row without a code', [listed(PERSON, { cui: null })]],
    ['a listed code that is not text', [listed(PERSON, { cui: 7 })]],
    ['a listed code beside a registry form', [listed(PERSON, { legal_form: 'SRL' })]],
    ['a row that does not say where it is from', [listed(PERSON, { person_code: null })]],
    [
      'a registry row that does not say so',
      [{ ...published(PERSON, null, 'SRL'), person_code: null }],
    ],
    ['a listed code with no published edition', [listed(PERSON, { publication_state: 'other' })]],
  ])('gives no answer with %s', async (_label, rows) => {
    const { repo } = build(rows);
    const result = await repo.naturalPersonCodes([PERSON]);
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toBe(
      'the registry forms of the served names could not be read'
    );
  });

  it('gives no answer when the read fails, and carries nothing of the failure', async () => {
    const captured: CapturedQuery[] = [];
    const repo = makeNaturalPersonFormRepo(
      makeCapturingDb(captured, {
        respond: () => {
          throw new Error('connection refused 10.0.0.1');
        },
      })
    );
    const error = (await repo.naturalPersonCodes([PERSON]))._unsafeUnwrapErr();
    expect(error.message).toBe('the registry forms of the served names could not be read');
    expect(JSON.stringify(error)).not.toMatch(/10\.0\.0\.1|refused/u);
  });
});
