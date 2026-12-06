import { listDatasets } from '../../core/usecases/list-datasets.js';

import type { DatasetRepo } from '../../core/ports.js';
import type { DatasetFilter } from '../../core/types.js';

/** Default page size, as the legacy endpoint served it. */
const DEFAULT_LIMIT = 10;

/** The largest page a client may ask for (the chart editor asks for 100). */
const MAX_LIMIT = 100;

export interface MakeDatasetsListResolversDeps {
  readonly datasetRepo: DatasetRepo;
}

interface DatasetFilterArg {
  readonly search?: string | null;
  readonly ids?: readonly string[] | null;
}

const withoutNullMembers = (filter: DatasetFilterArg): DatasetFilter => ({
  ...(filter.search != null ? { search: filter.search } : {}),
  ...(filter.ids != null ? { ids: [...filter.ids] } : {}),
});

interface DatasetsQueryArgs {
  readonly filter?: DatasetFilterArg | null;
  readonly limit?: number | null;
  readonly offset?: number | null;
  readonly lang?: string | null;
}

/** `Query.datasets` over the bundled YAML datasets (see `DATASETS_LIST_TYPEDEFS`). */
export const makeDatasetsListResolvers = (deps: MakeDatasetsListResolversDeps) => ({
  Query: {
    datasets: async (_root: unknown, args: DatasetsQueryArgs) => {
      const result = await listDatasets(
        { datasetRepo: deps.datasetRepo },
        {
          // The SDL lets each filter member be null; the use case reads an absent member as „no filter", so null is omitted.
          ...(args.filter != null ? { filter: withoutNullMembers(args.filter) } : {}),
          limit: Math.min(Math.max(1, args.limit ?? DEFAULT_LIMIT), MAX_LIMIT),
          offset: Math.max(0, args.offset ?? 0),
          ...(args.lang != null && args.lang !== '' ? { lang: args.lang } : {}),
        }
      );
      if (result.isErr())
        throw new Error(`[${result.error.type}] Static chart datasets could not be listed`);
      return result.value;
    },
  },
});
