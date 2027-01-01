/** A project row as the list statement of a scoped release gives it, for a project of one row. */
export const projectOfOneRow = <R extends object>(row: R): R => ({
  ...row,
  source_row_count: '1',
  ...Object.fromEntries(Object.entries(row).map(([name, value]) => [`all_${name}`, value])),
});
