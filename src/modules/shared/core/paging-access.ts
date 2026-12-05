/**
 * Shared Kernel — who may read past the first page of a list (owner decision, 1 Dec 2026).
 *
 * An anonymous caller reads only the first page of a gated list, at most 100 rows: a larger
 * requested size is trimmed to 100 (and so is a larger implicit default), and a later page, a
 * non-zero offset or any continuation token is refused with `AUTH_REQUIRED`. A signed-in caller
 * pages as before. Lists outside the gate are registered `open`, each with its reason, so every
 * paging argument the API takes is declared somewhere (the completeness test).
 *
 * Pure: no I/O. The transports (GraphQL field wrapper, REST pre-handler, MCP dispatch) apply the
 * decision to the arguments the read actually uses.
 */

/** Who is asking, as far as paging is concerned: a verified signed-in user, or anyone else. */
export type PagingIdentity = 'anonymous' | 'user';

/** The most rows an anonymous caller gets on the first page of a gated list. */
export const ANONYMOUS_FIRST_PAGE_CAP = 100;

/** The error code every transport answers a refused later page with. */
export const AUTH_REQUIRED_CODE = 'AUTH_REQUIRED';

/** The message every transport answers a refused later page with. */
export const AUTH_REQUIRED_MESSAGE = 'Sign in to see more results.';

/**
 * One paging argument of a surface, by its path in the surface's arguments (dot-separated: an
 * input object's field, a REST `query.` or `params.` value).
 *  - `size`: rows per page. Trimmed to the cap; set to the cap when absent and the surface's
 *    effective default (`defaultSize`) is larger.
 *  - `page`: a 1-based page number; only page 1 (or none) is a first page.
 *  - `offset`: rows skipped; only 0 (or none) is a first page.
 *  - `cursor`: a continuation token; only none (or empty) is a first page.
 */
export interface PagingArg {
  readonly kind: 'size' | 'page' | 'offset' | 'cursor';
  readonly path: string;
  /** `size` only: the default the read applies when the argument is absent. */
  readonly defaultSize?: number;
  /**
   * `size` only: the read applies `defaultSize` to a size below 1 too (rather than refusing it),
   * so such a size is trimmed like an absent one.
   */
  readonly belowOneIsDefault?: true;
}

/** A variant of a surface the rule applies to, e.g. `shape: 'records'` of an aggregate tool. */
export interface PagingVariant {
  readonly path: string;
  readonly equals: string;
}

export type PagingTransport = 'graphql' | 'rest' | 'mcp';

/**
 * One declared paged surface: a GraphQL field (`Type.field`), a REST route (`GET /path/:param`)
 * or an MCP tool (its name).
 */
export interface PagedSurface {
  readonly transport: PagingTransport;
  readonly name: string;
  /** `gated`: anonymous first page only, at most 100 rows. `open`: unchanged, for `reason`. */
  readonly access: 'gated' | 'open';
  /** Every paging argument the surface takes (gated and open alike). */
  readonly args: readonly PagingArg[];
  /** Why an `open` surface is outside the gate (one line). */
  readonly reason?: string;
  /** `gated` only: the gate applies only when this argument has this value. */
  readonly when?: PagingVariant;
}

export type PagingDecision =
  | { readonly kind: 'allow'; readonly args: Readonly<Record<string, unknown>> }
  | { readonly kind: 'deny' };

/**
 * The paging controls of one call as the access log records them: requested page, offset and
 * size, the size the read used when the rule trimmed it, and whether a continuation token was
 * sent. Never the token itself, nor any other argument.
 */
export interface PagingLogArguments {
  page?: number;
  offset?: number;
  pageSize?: number;
  effectivePageSize?: number;
  cursorPresent?: boolean;
}

/** The bound of a logged page, offset or size: a 32-bit integer, a larger one is clamped. */
export const PAGING_LOG_NUMBER_MAX = 2_147_483_647;

const valueAt = (args: Readonly<Record<string, unknown>>, path: string): unknown => {
  let current: unknown = args;
  for (const key of path.split('.')) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
};

/** `args` with `value` at `path`: the objects along the path are copied, nothing is mutated. */
const withValueAt = (
  args: Readonly<Record<string, unknown>>,
  path: string,
  value: unknown
): Readonly<Record<string, unknown>> => {
  const [head, ...rest] = path.split('.');
  if (head === undefined) return args;
  if (rest.length === 0) return { ...args, [head]: value };
  const inner = args[head];
  const innerObject =
    typeof inner === 'object' && inner !== null && !Array.isArray(inner)
      ? (inner as Record<string, unknown>)
      : {};
  return { ...args, [head]: withValueAt(innerObject, rest.join('.'), value) };
};

/**
 * A number as given (GraphQL/MCP) or as canonical REST text (`"20"`, `"-1"`; no sign, spaces,
 * leading zeros or decimals); null otherwise.
 */
const numeric = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && /^-?(?:0|[1-9]\d*)$/u.test(value)) return Number(value);
  return null;
};

const isAbsent = (value: unknown): boolean => value === undefined || value === null;

const logNumber = (value: unknown): number | undefined => {
  const parsed = numeric(value);
  if (parsed === null || !Number.isInteger(parsed)) return undefined;
  return Math.min(Math.max(parsed, -PAGING_LOG_NUMBER_MAX - 1), PAGING_LOG_NUMBER_MAX);
};

/**
 * The declared paging controls of one call, read from the arguments the decision was made on
 * (coerced GraphQL and MCP arguments, decoded REST query and path values). The cursor value is
 * never returned, only whether one was sent.
 */
export const pagingLogArguments = (
  surface: PagedSurface,
  args: Readonly<Record<string, unknown>>,
  decision: PagingDecision
): PagingLogArguments => {
  const details: PagingLogArguments = {};
  for (const arg of surface.args) {
    const value = valueAt(args, arg.path);
    if (arg.kind === 'cursor') {
      details.cursorPresent =
        (details.cursorPresent ?? false) || (!isAbsent(value) && value !== '');
      continue;
    }
    const requested = logNumber(value);
    if (arg.kind === 'page' && requested !== undefined) {
      details.page = Math.max(details.page ?? requested, requested);
    }
    if (arg.kind === 'offset' && requested !== undefined) {
      details.offset = Math.max(details.offset ?? requested, requested);
    }
    if (arg.kind === 'size') {
      if (requested !== undefined) {
        details.pageSize = Math.max(details.pageSize ?? requested, requested);
      }
      if (decision.kind === 'allow' && decision.args !== args) {
        const effective = logNumber(valueAt(decision.args, arg.path));
        if (effective !== undefined) {
          details.effectivePageSize = Math.max(details.effectivePageSize ?? effective, effective);
        }
      }
    }
  }
  return details;
};

/**
 * Whether a paging argument leaves the request on its first page. A readable value the surface
 * would refuse anyway (a page below 1, a negative offset or size) is not judged here: it goes on
 * to the surface's own validation, which answers it as it does today.
 */
const staysOnFirstPage = (arg: PagingArg, value: unknown): boolean => {
  if (isAbsent(value)) return true;
  // A page, offset or size the rule cannot read exactly is refused: a lenient decoder downstream
  // could read "2abc" as page 2 or "0500" as 500 rows. Fails closed (401, not a guess).
  if (arg.kind !== 'cursor' && numeric(value) === null) return false;
  switch (arg.kind) {
    case 'cursor':
      return typeof value === 'string' && value === '';
    case 'page':
      return (numeric(value) ?? Infinity) <= 1;
    case 'offset':
      return (numeric(value) ?? Infinity) <= 0;
    case 'size':
      return true;
  }
};

/** The size an anonymous first page is read with: trimmed to the cap, never raised. */
const trimmedSize = (
  arg: PagingArg,
  value: unknown,
  cap: number
): { readonly change: boolean; readonly value?: unknown } => {
  if (isAbsent(value)) {
    return arg.defaultSize !== undefined && arg.defaultSize > cap
      ? { change: true, value: cap }
      : { change: false };
  }
  const size = numeric(value);
  if (size !== null && size < 1 && arg.belowOneIsDefault === true) {
    return trimmedSize(arg, undefined, cap);
  }
  if (size === null || size <= cap) return { change: false };
  return { change: true, value: typeof value === 'string' ? String(cap) : cap };
};

/** A variant value as GraphQL (an enum's name), MCP or REST spells it: case does not matter. */
const sameVariant = (value: unknown, equals: string): boolean =>
  typeof value === 'string' && value.toLowerCase() === equals.toLowerCase();

/** Whether the gate applies to this call of the surface (its variant, when it has one). */
export const isGatedCall = (
  surface: PagedSurface,
  args: Readonly<Record<string, unknown>>
): boolean =>
  surface.access === 'gated' &&
  (surface.when === undefined ||
    sameVariant(valueAt(args, surface.when.path), surface.when.equals));

/**
 * The decision for one call: the arguments the read should use, or a refusal. Signed-in callers,
 * open surfaces and other variants get their arguments back unchanged.
 */
export const decidePaging = (
  surface: PagedSurface,
  identity: PagingIdentity,
  args: Readonly<Record<string, unknown>>,
  cap: number = ANONYMOUS_FIRST_PAGE_CAP
): PagingDecision => {
  if (identity === 'user' || !isGatedCall(surface, args)) return { kind: 'allow', args };
  let next = args;
  for (const arg of surface.args) {
    const value = valueAt(args, arg.path);
    if (!staysOnFirstPage(arg, value)) return { kind: 'deny' };
    if (arg.kind === 'size') {
      const trimmed = trimmedSize(arg, value, cap);
      if (trimmed.change) next = withValueAt(next, arg.path, trimmed.value);
    }
  }
  return { kind: 'allow', args: next };
};
