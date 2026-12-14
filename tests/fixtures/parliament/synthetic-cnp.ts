import { expect } from 'vitest';

import { isValidCnp } from '@/common/privacy/cnp.js';

/** Synthetic base with county 00. Compute the check digit only at runtime. */
export const syntheticCnp = (serial: '001' | '002' = '001'): string => {
  const base = `599010100${serial}`;
  const sum = Array.from('279146358279').reduce(
    (total, weight, i) => total + Number(base[i]) * Number(weight),
    0
  );
  const rest = sum % 11;
  const code = base + String(rest === 10 ? 1 : rest);
  expect(isValidCnp(code)).toBe(true);
  return code;
};
