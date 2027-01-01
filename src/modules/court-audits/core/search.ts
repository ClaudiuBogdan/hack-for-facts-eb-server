/** The search over the names a report shows: its audited body and the institution it was tied to. */
export const MIN_SEARCH_LETTERS = 2;
export const MAX_SEARCH_LENGTH = 100;

/** Words that join a name's parts; a reader may write or omit them. */
const JOINING = new Set(['a', 'al', 'ale', 'cu', 'de', 'din', 'in', 'la', 'lui', 'pentru', 'si']);

/**
 * The words to look for: without marks, lower case, letters apart from digits ("sectorul1"), initials joined ("S.C.").
 * The repository folds the names by the same steps (`folded`). Only a to z and 0 to 9 remain, so no sign of the
 * reader's reaches the database as a pattern.
 */
export const searchWords = (text: string): readonly string[] => {
  const words =
    text
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/gu, '')
      .toLowerCase()
      .replace(/(?<![a-z0-9])([a-z])\.(?![a-z]{2})/gu, '$1')
      .match(/[a-z]+|[0-9]+/gu) ?? [];
  const telling = words.filter((word) => !JOINING.has(word));
  return [...new Set(telling.length > 0 ? telling : words)];
};
