/**
 * The categories the access record reads (graphql-access-code-20261210): each error as
 * `loggedGraphQLErrors` logs it, plus the stage when Mercurius refused the request before running
 * it. A parse failure and a validation failure both log as `GraphQLError`; only their structure
 * tells them apart (a syntax error has no AST node), never their text.
 */
import { GraphQLError, buildSchema, parse, validate } from 'graphql';
import { describe, expect, it } from 'vitest';

import { graphqlErrorCategories, loggedGraphQLErrors } from '@/infra/graphql/security.js';

/** What `toGraphQLError` hands the formatter for an error Mercurius threw. */
const thrown = (error: Error): GraphQLError =>
  new GraphQLError(error.message, { originalError: error });

/** A Mercurius wrapper (MER_ERR_ code, the request's errors as `errors`). */
const wrapper = (code: string, errors: readonly unknown[]): GraphQLError =>
  thrown(Object.assign(new Error('wrapped'), { code, errors }));

const syntaxError = (): unknown => {
  try {
    parse('{ marker ZQMARKER');
  } catch (error) {
    return error;
  }
  throw new Error('the document parsed');
};

const validationErrors = validate(buildSchema('type Query { ok: String }'), parse('{ missing }'));

describe('graphqlErrorCategories', () => {
  it('tells a parse failure from a validation failure by structure', () => {
    expect(validationErrors).toHaveLength(1);
    expect(
      graphqlErrorCategories([
        wrapper('MER_ERR_GQL_VALIDATION', [syntaxError()]),
        wrapper('MER_ERR_GQL_VALIDATION', validationErrors),
        // A variable refusal, and a body the route schema refuses (Fastify's own validation
        // error), in the same wrapper: no source location, still validation.
        wrapper('MER_ERR_GQL_VALIDATION', [new GraphQLError('Variable "$m" was not provided.')]),
        wrapper('MER_ERR_GQL_VALIDATION', [new Error('body/variables must be object,null')]),
      ])
    ).toEqual([
      { category: 'GraphQLError', stage: 'parse' },
      { category: 'GraphQLError', stage: 'validation' },
      { category: 'GraphQLError', stage: 'validation' },
      { category: 'Error', stage: 'validation' },
    ]);
  });

  it('reads an error Mercurius marked as a validation failure without a list (bad variables JSON)', () => {
    const bad = Object.assign(new SyntaxError('Unexpected token'), {
      code: 'MER_ERR_GQL_VALIDATION',
    });
    expect(graphqlErrorCategories([thrown(bad)])).toEqual([
      { category: 'SyntaxError', stage: 'validation' },
    ]);
  });

  it('gives every other error its logged category and no stage', () => {
    expect(
      graphqlErrorCategories([
        { message: 'x', extensions: { code: 'NOT_FOUND' }, path: ['a'] },
        { message: 'x', extensions: { code: 'ZQMARKER_CODE' } },
        thrown(new TypeError('x')),
        // Another Mercurius wrapper (a mutation over GET): its entries have no stage.
        wrapper('MER_ERR_METHOD_NOT_ALLOWED', [new Error('Operation cannot be performed')]),
        // A syntax-shaped error outside the validation wrapper is not a parse failure.
        syntaxError(),
      ])
    ).toEqual([
      { category: 'NOT_FOUND', stage: null },
      { category: 'other_code', stage: null },
      { category: 'TypeError', stage: null },
      { category: 'Error', stage: null },
      { category: 'GraphQLError', stage: null },
    ]);
  });

  it('never throws and never carries caller text', () => {
    const throwing = Object.defineProperty({}, 'nodes', {
      get: () => {
        throw new Error('getter');
      },
    });
    const throwingOriginal = Object.defineProperty({ message: 'x' }, 'originalError', {
      get: () => {
        throw new Error('getter');
      },
    });
    const categories = graphqlErrorCategories([
      wrapper('MER_ERR_GQL_VALIDATION', [throwing]),
      throwingOriginal,
      null,
      'ZQMARKER text',
      undefined,
    ]);
    expect(categories).toEqual([
      { category: 'unknown', stage: 'validation' },
      { category: 'unknown', stage: null },
      { category: 'unknown', stage: null },
      { category: 'unknown', stage: null },
      { category: 'unknown', stage: null },
    ]);
    expect(graphqlErrorCategories(undefined)).toEqual([]);
    expect(JSON.stringify(categories)).not.toContain('ZQMARKER');
  });

  it('reads the same categories as the log line', () => {
    const errors = [
      wrapper('MER_ERR_GQL_VALIDATION', [syntaxError(), ...validationErrors]),
      { message: 'x', extensions: { code: 'FORBIDDEN' }, path: ['a', 0] },
      thrown(new RangeError('x')),
    ];
    expect(graphqlErrorCategories(errors).map(({ category }) => category)).toEqual(
      loggedGraphQLErrors(errors).map(({ category }) => category)
    );
  });
});
