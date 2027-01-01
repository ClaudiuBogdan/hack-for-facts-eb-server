/** Answers the budget module's read of named codes: every code asked for has a public record. */
export const everyCodeIsPublic = (
  statement: string,
  parameters: readonly unknown[]
): readonly { readonly cui: unknown }[] => {
  const [codes] = parameters;
  return statement.includes('named(cui)') && Array.isArray(codes)
    ? codes.map((cui: unknown) => ({ cui }))
    : [];
};
