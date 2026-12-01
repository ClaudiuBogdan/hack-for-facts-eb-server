/**
 * What `groupBy=caenDivision` accepts as a scope (core rule, no SQL): the
 * filter names its companies with a `cui` inclusion of at most the bound, and
 * carries no CAEN-code predicate.
 */

import { describe, expect, it } from 'vitest';

import {
  CAEN_DIVISION_MAX_COMPANIES,
  caenDivisionScopeRefusal,
  hasCaenCriterion,
} from '@/modules/companies/core/filters.js';

const CUI = '9921001';
const list = (n: number) => Array.from({ length: n }, (_, i) => String(10_000_001 + i));

describe('caenDivisionScopeRefusal', () => {
  it.each([
    [{ cui: { eq: CUI } }],
    [{ cui: { eq: Number(CUI) } }],
    [{ cui: { in: [CUI] } }],
    [{ cui: { in: [] } }],
    [{ cui: { in: list(CAEN_DIVISION_MAX_COMPANIES) } }],
    [{ cui: { eq: CUI, in: list(CAEN_DIVISION_MAX_COMPANIES) } }],
    [{ cui: { in: [CUI] }, county: { eq: 'CJ' }, status: { eq: '1048' } }],
    [{ cui: { in: [CUI] }, exclude: { cui: { eq: CUI }, status: { eq: '1048' } } }],
    [{ cui: { in: [CUI] }, mainCaenCode: { eq: '6201' } }],
    [{ cui: { in: [CUI] }, caenCode: {}, onrcCaen: { in: [] }, exclude: { caenCode: {} } }],
  ])('accepts %j', (filter) => {
    expect(caenDivisionScopeRefusal(filter as never, CAEN_DIVISION_MAX_COMPANIES)).toBeNull();
  });

  it.each([
    [{}],
    [{ cui: {} }],
    [{ cui: null }],
    [{ cui: { eq: null } }],
    [{ cui: { eq: undefined } }],
    // Only a string or a number is an equality the rule counts on.
    [{ cui: { eq: [CUI] } }],
    [{ cui: { eq: {} } }],
    [{ cui: { eq: true } }],
    [{ cui: { in: 'x' } }],
    [{ cui: { in: null } }],
    [{ status: { eq: '1048' } }],
    [{ county: { eq: 'CJ' }, caenCode: { eq: '6201' } }],
    [{ exclude: { cui: { in: [CUI] } } }],
    [{ exclude: { cui: { in: [] } } }],
  ])('needs a cui inclusion: %j', (filter) => {
    // Shapes the usecase never passes on; the repository is also reachable directly.
    expect(caenDivisionScopeRefusal(filter as never, CAEN_DIVISION_MAX_COMPANIES)).toBe(
      'cuiRequired'
    );
  });

  it('reads only the operands the criterion itself carries', () => {
    // The filter compiler enumerates own keys: an inherited `eq` compiles to no condition.
    const inherited = { cui: Object.create({ eq: CUI }) as object };
    expect(caenDivisionScopeRefusal(inherited as never, CAEN_DIVISION_MAX_COMPANIES)).toBe(
      'cuiRequired'
    );
  });

  it('counts every entry of the list, as given, against the bound it is passed', () => {
    expect(caenDivisionScopeRefusal({ cui: { in: list(3) } }, 3)).toBeNull();
    expect(caenDivisionScopeRefusal({ cui: { in: list(4) } }, 3)).toBe('cuiListTooLong');
    // Duplicates count: every entry is a bound parameter of the statement.
    expect(caenDivisionScopeRefusal({ cui: { in: [CUI, CUI, CUI, CUI] } }, 3)).toBe(
      'cuiListTooLong'
    );
    // A positive CUI beside it does not lift the bound on the list.
    expect(caenDivisionScopeRefusal({ cui: { eq: CUI, in: list(3) } }, 3)).toBeNull();
    expect(caenDivisionScopeRefusal({ cui: { eq: CUI, in: list(4) } }, 3)).toBe('cuiListTooLong');
    expect(
      caenDivisionScopeRefusal(
        { cui: { in: list(CAEN_DIVISION_MAX_COMPANIES + 1) } },
        CAEN_DIVISION_MAX_COMPANIES
      )
    ).toBe('cuiListTooLong');
  });

  it.each([
    [{ cui: { eq: CUI }, caenCode: { eq: '6201' } }],
    [{ cui: { eq: CUI }, caenCode: { in: ['6201'] } }],
    [{ cui: { eq: CUI }, caenCode: { prefix: '62' } }],
    [{ cui: { eq: CUI }, onrcCaen: { eq: 'rev2:6201' } }],
    [{ cui: { eq: CUI }, exclude: { caenCode: { eq: '4711' } } }],
    [{ cui: { eq: CUI }, exclude: { onrcCaen: { in: ['rev3:4711'] } } }],
  ])('refuses a CAEN-code predicate beside the named companies: %j', (filter) => {
    expect(hasCaenCriterion(filter)).toBe(true);
    expect(caenDivisionScopeRefusal(filter, CAEN_DIVISION_MAX_COMPANIES)).toBe('caenPredicate');
  });

  it('answers one reason, in a fixed order: no company named, then the list, then the CAEN code', () => {
    const coded = { caenCode: { eq: '6201' } };
    expect(caenDivisionScopeRefusal({ county: { eq: 'CJ' }, ...coded }, 3)).toBe('cuiRequired');
    expect(caenDivisionScopeRefusal({ cui: { in: list(4) }, ...coded }, 3)).toBe('cuiListTooLong');
    expect(caenDivisionScopeRefusal({ cui: { in: list(3) }, ...coded }, 3)).toBe('caenPredicate');
  });

  it('a null exclusion is no predicate', () => {
    const filter = { cui: { eq: CUI }, exclude: null } as never;
    expect(caenDivisionScopeRefusal(filter, CAEN_DIVISION_MAX_COMPANIES)).toBeNull();
  });
});
