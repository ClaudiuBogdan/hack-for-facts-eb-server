/** What the two legal_v2 text reads return: the form or its units first, then one row per body. */

interface StoredForm {
  readonly components?: readonly {
    readonly ordinal: number;
    readonly chunks: readonly { readonly chunk_seq: number; readonly body: string | null }[];
  }[];
}

/** The render read: the form without its bodies, then each body. */
export const renderRows = (form: Record<string, unknown>): Record<string, unknown>[] => {
  const components = (form as StoredForm).components ?? [];
  return [
    {
      form: {
        ...form,
        components: components.map((c) => ({
          ...c,
          chunks: c.chunks.map(({ body, ...chunk }) => (void body, chunk)),
        })),
      },
      ordinal: null,
      chunk_seq: null,
      body: null,
    },
    ...components.flatMap((c) =>
      c.chunks.map((chunk) => ({
        form: null,
        ordinal: c.ordinal,
        chunk_seq: chunk.chunk_seq,
        body: chunk.body,
      }))
    ),
  ];
};
