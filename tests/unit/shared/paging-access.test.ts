/**
 * The paging access rule (owner decision, 1 Dec 2026): anonymous callers read the first page of a
 * gated list, at most 100 rows; signed-in callers and open lists are unchanged.
 */
import { describe, expect, it } from 'vitest';

import {
  ANONYMOUS_FIRST_PAGE_CAP,
  decidePaging,
  isGatedCall,
  type PagedSurface,
} from '@/modules/shared/index.js';

const pageList: PagedSurface = {
  transport: 'graphql',
  name: 'Query.list',
  access: 'gated',
  args: [
    { kind: 'page', path: 'page' },
    { kind: 'size', path: 'pageSize' },
  ],
};
const cursorList: PagedSurface = {
  transport: 'graphql',
  name: 'Query.cursorList',
  access: 'gated',
  args: [
    { kind: 'size', path: 'first' },
    { kind: 'cursor', path: 'after' },
  ],
};
const offsetList: PagedSurface = {
  transport: 'graphql',
  name: 'Query.offsetList',
  access: 'gated',
  args: [
    { kind: 'size', path: 'limit', defaultSize: 200 },
    { kind: 'offset', path: 'offset' },
  ],
};
const variantTool: PagedSurface = {
  transport: 'mcp',
  name: 'analytics',
  access: 'gated',
  when: { path: 'view', equals: 'acts' },
  args: [
    { kind: 'size', path: 'args.limit' },
    { kind: 'cursor', path: 'args.cursor' },
  ],
};
const openList: PagedSurface = { ...cursorList, access: 'open', reason: 'a chart' };

const allowed = (surface: PagedSurface, args: Record<string, unknown>) => {
  const decision = decidePaging(surface, 'anonymous', args);
  if (decision.kind !== 'allow') throw new Error('expected allow');
  return decision.args;
};

describe('decidePaging', () => {
  it('leaves a signed-in caller and an open list unchanged, any page and size', () => {
    const later = { page: 7, pageSize: 500, after: 'c', first: 900 };
    expect(decidePaging(pageList, 'user', later)).toEqual({ kind: 'allow', args: later });
    expect(decidePaging(openList, 'anonymous', later)).toEqual({ kind: 'allow', args: later });
  });

  it('serves an anonymous first page: no page, page 1, as a number or as REST text', () => {
    expect(allowed(pageList, {})).toEqual({});
    expect(allowed(pageList, { page: 1, pageSize: 20 })).toEqual({ page: 1, pageSize: 20 });
    expect(allowed(pageList, { page: '1', pageSize: '20' })).toEqual({ page: '1', pageSize: '20' });
    expect(allowed(pageList, { page: null, pageSize: null })).toEqual({
      page: null,
      pageSize: null,
    });
    expect(allowed(cursorList, { after: '' })).toEqual({ after: '' });
    expect(allowed(offsetList, { offset: 0, limit: 10 })).toEqual({ offset: 0, limit: 10 });
  });

  it('refuses any later page anonymously, even of one row or an empty one', () => {
    expect(decidePaging(pageList, 'anonymous', { page: 2, pageSize: 1 })).toEqual({ kind: 'deny' });
    expect(decidePaging(pageList, 'anonymous', { page: '3' })).toEqual({ kind: 'deny' });
    expect(decidePaging(cursorList, 'anonymous', { after: 'opaque' })).toEqual({ kind: 'deny' });
    expect(decidePaging(cursorList, 'anonymous', { after: 'malformed!' })).toEqual({
      kind: 'deny',
    });
    expect(decidePaging(offsetList, 'anonymous', { offset: 100 })).toEqual({ kind: 'deny' });
    expect(decidePaging(offsetList, 'anonymous', { offset: '1' })).toEqual({ kind: 'deny' });
  });

  it('leaves a value the list refuses today to its own validation (never turned into page 1)', () => {
    expect(allowed(pageList, { page: 0 })).toEqual({ page: 0 });
    expect(allowed(pageList, { page: -3 })).toEqual({ page: -3 });
    expect(allowed(offsetList, { offset: -1 })).toEqual({ offset: -1, limit: 100 });
  });

  it('refuses a page, offset or size it cannot read exactly (a lenient decoder could)', () => {
    for (const args of [
      { page: 'two' },
      { page: '2abc' },
      { page: '+2' },
      { page: '2.0' },
      { page: ' 2' },
      { offset: '010' },
      { pageSize: '0500' },
      { pageSize: '500abc' },
      { pageSize: [500] },
      { page: Number.POSITIVE_INFINITY },
    ]) {
      expect(
        decidePaging(
          { ...pageList, args: [...pageList.args, offsetList.args[1]!] },
          'anonymous',
          args
        ),
        JSON.stringify(args)
      ).toEqual({ kind: 'deny' });
    }
  });

  it('trims a larger size to the cap, as the caller wrote it; never raises one', () => {
    expect(ANONYMOUS_FIRST_PAGE_CAP).toBe(100);
    expect(allowed(pageList, { pageSize: 500 })).toEqual({ pageSize: 100 });
    expect(allowed(pageList, { pageSize: '500' })).toEqual({ pageSize: '100' });
    expect(allowed(pageList, { pageSize: 100 })).toEqual({ pageSize: 100 });
    expect(allowed(pageList, { pageSize: 0 })).toEqual({ pageSize: 0 });
    expect(allowed(pageList, { pageSize: -5 })).toEqual({ pageSize: -5 });
  });

  it('sets the cap when the size is absent and the effective default is larger', () => {
    expect(allowed(offsetList, {})).toEqual({ limit: 100 });
    expect(allowed(offsetList, { limit: null })).toEqual({ limit: 100 });
    // A smaller default stays the read's own.
    expect(allowed(cursorList, {})).toEqual({});
  });

  it('trims a size below 1 like an absent one where the read defaults it (transcript slice)', () => {
    const slice: PagedSurface = {
      ...offsetList,
      args: [
        { kind: 'size', path: 'limit', defaultSize: 500, belowOneIsDefault: true },
        { kind: 'offset', path: 'offset' },
      ],
    };
    expect(allowed(slice, { limit: 0 })).toEqual({ limit: 100 });
    expect(allowed(slice, { limit: -7 })).toEqual({ limit: 100 });
    expect(allowed(slice, { limit: 40 })).toEqual({ limit: 40 });
    // Without the flag a size below 1 is the read's own to refuse.
    expect(allowed(offsetList, { limit: 0 })).toEqual({ limit: 0 });
  });

  it('applies to a variant only, by path inside an input object, case aside', () => {
    expect(isGatedCall(variantTool, { view: 'breakdown' })).toBe(false);
    expect(allowed(variantTool, { view: 'breakdown', args: { limit: 900, cursor: 'c' } })).toEqual({
      view: 'breakdown',
      args: { limit: 900, cursor: 'c' },
    });
    expect(decidePaging(variantTool, 'anonymous', { view: 'ACTS', args: { cursor: 'c' } })).toEqual(
      {
        kind: 'deny',
      }
    );
    const args = { view: 'acts', args: { limit: 900, from: '2020-01-01' } };
    expect(allowed(variantTool, args)).toEqual({
      view: 'acts',
      args: { limit: 100, from: '2020-01-01' },
    });
    // The caller's object is never mutated.
    expect(args.args.limit).toBe(900);
  });
});
