/**
 * PNRR — which project of ours a purchase belongs to.
 *
 * A purchase on the ministry's platform names its buyer and the title of the buyer's project, and
 * no project number. It is tied to a project of the served release only when exactly one project
 * of that buyer has the same title. Measured on 25 December 2026: 12,944 of 15,446 purchases tie
 * this way, and a sample of 30 agreed on component and investment. Re-validate at the next capture.
 */

/** A title as it is compared: no accents, no case, letters and digits only. */
export const comparableTitle = (title: string | null): string =>
  (title ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/gu, '');

/** Shorter titles do not tell projects apart. The length the measured tie used. */
const MIN_COMPARABLE_TITLE_LENGTH = 10;

export interface BuyerProject {
  readonly beneficiaryCui: string;
  readonly projectKey: string;
  readonly contractTitle: string | null;
}

/** The one project of the buyer with the purchase's project title; null for none or several. */
export const projectKeyOf = (
  buyerCui: string | null,
  projectName: string | null,
  projects: readonly BuyerProject[]
): string | null => {
  const title = comparableTitle(projectName);
  if (buyerCui === null || title.length < MIN_COMPARABLE_TITLE_LENGTH) return null;
  const keys = new Set(
    projects
      .filter((p) => p.beneficiaryCui === buyerCui && comparableTitle(p.contractTitle) === title)
      .map((p) => p.projectKey)
  );
  const [only] = keys;
  return keys.size === 1 && only !== undefined ? only : null;
};
