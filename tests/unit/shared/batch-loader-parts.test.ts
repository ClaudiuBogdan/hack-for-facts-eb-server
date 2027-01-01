import { expect, it } from 'vitest';

import { makeBatchLoader } from '@/modules/shared/shell/graphql/dataloaders.js';

it('reads a long list in parts, and a part that fails leaves the others', async () => {
  const parts: string[][] = [];
  const inParts = makeBatchLoader<string | null>(
    (keys) => {
      parts.push([...keys]);
      return keys.includes('3')
        ? Promise.reject(new Error('this part failed'))
        : Promise.resolve(new Map(keys.map((key) => [key, `value ${key}`])));
    },
    null,
    2
  );
  const answers = await Promise.allSettled(
    ['1', '2', '1', '3', '4', '5'].map((key) => inParts.load(key))
  );
  expect(parts).toEqual([['1', '2'], ['3', '4'], ['5']]);
  const got = (value: string) => ({ status: 'fulfilled', value });
  const failed = { status: 'rejected', reason: new Error('this part failed') };
  expect(answers).toEqual([
    got('value 1'),
    got('value 2'),
    got('value 1'),
    failed,
    failed,
    got('value 5'),
  ]);
});

it('reads all keys together when no size is given', async () => {
  const batches: string[][] = [];
  const loader = makeBatchLoader<string | null>((keys) => {
    batches.push([...keys]);
    return Promise.resolve(new Map(keys.map((key) => [key, key])));
  }, null);
  await Promise.all(['a', 'b', 'a'].map((key) => loader.load(key)));
  expect(batches).toEqual([['a', 'b']]);
});
