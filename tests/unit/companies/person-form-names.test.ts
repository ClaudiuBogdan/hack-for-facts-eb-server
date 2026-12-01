/**
 * Companies — the name of a natural-person form in the registry reads.
 *
 * The module reads the profile row of the pinned edition itself, so it applies
 * the kernel's rule to that row: no second read. Expected values are written
 * by hand; names and codes are invented (the codes fail the check digit).
 */
import { describe, expect, it } from 'vitest';

import {
  displayName,
  isNaturalPersonProfile,
  servedCompanyName,
} from '@/modules/companies/core/registry.js';
import { companySearchValues } from '@/modules/companies/core/search-contribution.js';
import { mapFiscal } from '@/modules/companies/shell/repo/mappers.js';
import {
  profileFromRow,
  type ProfileColumnsRow,
} from '@/modules/companies/shell/repo/registry-sql.js';

const PERSON = '9921001';

const row = (over: Partial<ProfileColumnsRow>): ProfileColumnsRow => ({
  p_cui: PERSON,
  p_identity_observations: 1,
  p_identifier_count: 1,
  p_unresolved_identifier_count: 0,
  p_unidentified_observations: 0,
  p_name: 'TESTESCU FICTIV PFA',
  p_name_basis: 'single_observation',
  p_legal_form: 'PFA',
  p_legal_form_basis: 'single_observation',
  p_recorded_date: null,
  p_recorded_date_basis: 'missing',
  p_county_code: null,
  p_county_basis: 'missing',
  p_county_name: null,
  p_uat_siruta_code: null,
  p_uat_basis: 'missing',
  p_uat_name: null,
  p_status_code: null,
  p_status_basis: 'missing',
  p_caen_coverage: 'complete',
  p_status_coverage: 'complete',
  p_legal_person_eligibility: 'excluded',
  p_eligibility_reason: 'natural_person_form',
  p_eligibility_policy_version: 'public-legal-person-v1',
  ...over,
});

describe('the profile of a natural-person form', () => {
  it('carries the registry name masked, and reads as one', () => {
    const profile = profileFromRow(row({}));
    expect(profile?.name).toEqual({ value: 'TE*****U FI***V PFA', basis: 'single_observation' });
    expect(isNaturalPersonProfile(profile)).toBe(true);
    // The other registry facts are as read.
    expect(profile?.legalForm.value).toBe('PFA');
    expect(profile?.eligibilityReason).toBe('natural_person_form');
  });

  it('is one by its legal form alone, and by its reason alone', () => {
    const byForm = profileFromRow(row({ p_legal_form: 'II', p_eligibility_reason: null }));
    expect(byForm?.name.value).toBe('TE*****U FI***V PFA');
    expect(isNaturalPersonProfile(byForm)).toBe(true);
    const byReason = profileFromRow(row({ p_legal_form: null, p_legal_form_basis: 'missing' }));
    expect(byReason?.name.value).toBe('TE*****U FI***V PFA');
    expect(isNaturalPersonProfile(byReason)).toBe(true);
  });

  it('has no name when the mask leaves nothing of it', () => {
    const profile = profileFromRow(row({ p_name: '9921001' }));
    expect(profile?.name.value).toBeNull();
    expect(isNaturalPersonProfile(profile)).toBe(true);
  });

  it('is refused when the mapping cannot carry what makes its row one', () => {
    // A basis this build does not know: the mapped legal form has no value, so the
    // mapped profile would no longer read as a natural-person form.
    const unknownBasis = { p_legal_form_basis: 'a_basis_of_a_later_edition' };
    expect(() =>
      profileFromRow(row({ ...unknownBasis, p_legal_form: 'PFA', p_eligibility_reason: null }))
    ).toThrow('the registry profile of a served name is not in a form this build reads');
    // The reason still says it: the profile maps, and reads as one.
    expect(isNaturalPersonProfile(profileFromRow(row(unknownBasis)))).toBe(true);
    // Any other form with such a basis maps as before, without its legal form.
    const other = profileFromRow(
      row({ ...unknownBasis, p_legal_form: 'SRL', p_eligibility_reason: null })
    );
    expect(other?.legalForm).toEqual({ value: null, basis: 'unresolved' });
    expect(isNaturalPersonProfile(other)).toBe(false);
  });

  it('leaves the name of any other form as read', () => {
    const profile = profileFromRow(
      row({
        p_name: 'ALFA TEST SRL',
        p_legal_form: 'SRL',
        p_legal_person_eligibility: 'eligible',
        p_eligibility_reason: null,
      })
    );
    expect(profile?.name).toEqual({ value: 'ALFA TEST SRL', basis: 'single_observation' });
    expect(isNaturalPersonProfile(profile)).toBe(false);
    expect(isNaturalPersonProfile(null)).toBe(false);
  });
});

describe('the display name of a natural-person form', () => {
  const person = profileFromRow(row({}));
  const personWithoutName = profileFromRow(row({ p_name: null, p_name_basis: 'missing' }));
  const company = profileFromRow(
    row({ p_name: 'ALFA TEST SRL', p_legal_form: 'SRL', p_eligibility_reason: null })
  );

  it('is the masked registry name', () => {
    expect(displayName('Testescu Fictiv', person, PERSON)).toEqual({
      name: 'TE*****U FI***V PFA',
      nameSource: 'onrc_edition',
    });
  });

  it('is the masked directory name when the registry has none', () => {
    expect(displayName('Testescu Fictiv', personWithoutName, PERSON)).toEqual({
      name: 'Te*****u Fi***v',
      nameSource: 'core_organization',
    });
  });

  it('is the code when the mask leaves nothing of the directory name', () => {
    expect(displayName('12345', personWithoutName, PERSON)).toEqual({
      name: PERSON,
      nameSource: 'core_organization',
    });
  });

  it('is as read for any other form, and for a code outside the edition', () => {
    expect(displayName('Alfa Test', company, '9921004').name).toBe('ALFA TEST SRL');
    expect(displayName('Testescu Fictiv', null, PERSON)).toEqual({
      name: 'Testescu Fictiv',
      nameSource: 'core_organization',
    });
  });
});

describe('the company values of a search hit, for a natural-person form', () => {
  const values = (coreName: string, profile: ReturnType<typeof profileFromRow>) =>
    companySearchValues({
      cui: PERSON,
      coreName,
      profile,
      hasActiveObservation: false,
      identifiers: [],
    });
  const unnamed = profileFromRow(row({ p_name: null, p_name_basis: 'missing' }));

  it('name it by the masked registry name', () => {
    expect(values('Testescu Fictiv', profileFromRow(row({})))).toMatchObject({
      name: 'TE*****U FI***V PFA',
      nameSource: 'onrc_edition',
      legalForm: 'PFA',
    });
  });

  it('name it by the masked directory name when the registry has none, or by the code', () => {
    expect(values('Testescu Fictiv', unnamed)).toMatchObject({
      name: 'Te*****u Fi***v',
      nameSource: 'core_organization',
    });
    expect(values('12345', unnamed).name).toBe(PERSON);
  });
});

describe('servedCompanyName', () => {
  it('masks a name of a natural-person form and leaves any other as it is', () => {
    expect(servedCompanyName('TESTESCU FICTIV', true)).toBe('TE*****U FI***V');
    expect(servedCompanyName('TESTESCU FICTIV', false)).toBe('TESTESCU FICTIV');
    expect(servedCompanyName('12345', true)).toBeNull();
    expect(servedCompanyName(null, true)).toBeNull();
    expect(servedCompanyName(null, false)).toBeNull();
  });
});

describe('the fiscal register name of a natural-person form', () => {
  const fiscal = {
    is_vat_payer: false,
    is_inactive: false,
    main_caen_code: null,
    main_caen_rev: null,
    registered_name: 'TESTESCU FICTIV PERSOANA FIZICA AUTORIZATA',
    status_date: null,
  };

  it('is served masked, and as read for any other form', () => {
    expect(mapFiscal(fiscal, true)?.registeredName).toBe(
      'TE*****U FI***V PERSOANA FIZICA AUTORIZATA'
    );
    expect(mapFiscal(fiscal, false)?.registeredName).toBe(
      'TESTESCU FICTIV PERSOANA FIZICA AUTORIZATA'
    );
  });
});
