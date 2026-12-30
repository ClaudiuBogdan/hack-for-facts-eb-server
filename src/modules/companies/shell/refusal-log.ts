/**
 * The cause of a refusal, for the server's log only. The answer says one fixed
 * sentence whatever the cause, so this line is where an operator reads which
 * one it was: a fixed code, never a company, a release or a driver's text.
 */

import type { GuardRefusalCause } from '../core/analytics-usecases.js';
import type { RegistryUnavailableCause } from '../core/registry.js';
import type { Logger } from '@/modules/shared/index.js';

export const logGuardRefusal =
  (logger: Logger | undefined) =>
  (cause: GuardRefusalCause): void => {
    logger?.warn(
      { operation: 'confirmCurrent', cause },
      'companies analytics answer refused by its guard'
    );
  };

export const logRegistryUnavailable =
  (logger: Logger | undefined) =>
  (cause: RegistryUnavailableCause): void => {
    logger?.warn({ operation: 'captureRegistryScope', cause }, 'companies registry is unavailable');
  };
