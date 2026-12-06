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

interface DatasetsQueryArgs {
  readonly filter?: DatasetFilter | null;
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
          ...(args.filter != null ? { filter: args.filter } : {}),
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
