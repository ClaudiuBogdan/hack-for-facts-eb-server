/** The composed schema: every text field of the legal module's types goes through the digit mask. */
import { getNamedType, isObjectType, type GraphQLResolveInfo, type GraphQLSchema } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ACT_TEXT_KEPT_KEYS } from '@/common/privacy/act-text.js';
import { CNP_PLACEHOLDER } from '@/common/privacy/cnp.js';

import { buildAllSourcesApp } from '../fixtures/all-sources-app.js';
import { OTHER } from '../fixtures/legal/digits.js';

import type { FastifyInstance } from 'fastify';

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildAllSourcesApp(true);
}, 60_000);
afterAll(async () => {
  await app.close();
});

/** Resolves every plain text field of the types `pick` accepts over a source holding the digits. */
const answers = (pick: (type: string) => boolean): Map<string, unknown> => {
  const schema = (app as unknown as { graphql: { schema: GraphQLSchema } }).graphql.schema;
  const out = new Map<string, unknown>();
  for (const type of Object.values(schema.getTypeMap())) {
    if (!isObjectType(type) || !pick(type.name)) continue;
    for (const field of Object.values(type.getFields())) {
      if (!['String', 'JSON'].includes(getNamedType(field.type).name)) continue;
      const info = { fieldName: field.name } as unknown as GraphQLResolveInfo;
      let value: unknown;
      try {
        value = field.resolve?.({ [field.name]: OTHER }, {}, {}, info) ?? 'unwrapped';
      } catch {
        value = 'custom resolver';
      }
      // A resolver that reads the database has none here.
      if (value instanceof Promise) value.catch(() => undefined);
      else out.set(`${type.name}.${field.name}`, value);
    }
  }
  return out;
};

describe('the composed GraphQL schema', () => {
  it("masks the legal module's text fields and keeps cursors, tokens and hashes", () => {
    const legal = answers((name) => /^(?:Legal|Mo)[A-Z]/u.test(name));
    for (const [coordinate, value] of legal) {
      const field = coordinate.split('.')[1] ?? '';
      if (value === 'custom resolver') continue;
      if (ACT_TEXT_KEPT_KEYS.has(field)) expect(value, coordinate).not.toBe(CNP_PLACEHOLDER);
      else expect(value, coordinate).not.toBe('unwrapped');
      expect(ACT_TEXT_KEPT_KEYS.has(field) || value !== OTHER, coordinate).toBe(true);
    }
    for (const coordinate of [
      'LegalDocument.title',
      'LegalDocument.publicationRaw',
      'LegalSectionHit.snippet',
      'LegalActSummary.plainLanguageSummary',
      'LegalReferenceEdge.targetRaw',
      'LegalOutlineEntry.label',
      'LegalStatusEvent.evidence',
      'LegalAnalyticsAnswer.data',
      'MoActPublication.title',
      'MoLifecycleEdge.targetRaw',
    ])
      expect(legal.get(coordinate), coordinate).toBe(CNP_PLACEHOLDER);
  });
});
