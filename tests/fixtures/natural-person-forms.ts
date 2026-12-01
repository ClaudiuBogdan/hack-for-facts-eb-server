/**
 * In-memory stand-ins for the kernel's `NaturalPersonFormRepo` (the read
 * behind the name mask), for tests that build kernel dependencies by hand.
 */
import { ok } from 'neverthrow';

import type { NaturalPersonFormRepo } from '@/modules/shared/core/ports.js';

/** A registry in which no code is a natural-person form: every name is served as read. */
export const noNaturalPersonForms: NaturalPersonFormRepo = {
  naturalPersonCodes: async () => ok(new Set<string>()),
};
