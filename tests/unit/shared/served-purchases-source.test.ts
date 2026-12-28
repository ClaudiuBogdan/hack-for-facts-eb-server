/**
 * The platform loads purchases before it serves them (`da_release.da_day_from`). One file names the
 * table of purchases, with the condition that leaves out the ones not served yet; every reader takes
 * both from it. This reads the source, so that a reader that names the table by itself fails here.
 */
import { globSync, readFileSync } from 'node:fs';
import { sep } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ONE_PLACE = 'src/modules/shared/shell/repo/served-purchases.ts';

/** The table's name as a word of its own: a tool or a kind may end in it. */
const TABLE = /\bda_purchases\b/u;

/** Whether the code, its comments left out, holds the table's name in a text. */
const namesTable = (file: string, text: string): boolean => {
  let found = false;
  const visit = (node: ts.Node): void => {
    const written =
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node);
    // The comments of an SQL text are no reads.
    if (written && TABLE.test(node.text.replace(/--.*$/gmu, ''))) found = true;
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return found;
};

describe('the table of purchases', () => {
  it('is named in one place, with the condition of what is served', () => {
    const files = globSync('src/**/*.ts').map((file) => file.split(sep).join('/'));
    expect(files.length).toBeGreaterThan(500);
    const naming = files.filter((file) => namesTable(file, readFileSync(file, 'utf8')));
    expect(naming).toEqual([ONE_PLACE]);
  });

  it('is found however a reader writes it', () => {
    for (const reader of [
      "const t = 'da_purchases';",
      "const t = daV3Table('da_purchases');",
      'const q = sql`select 1 from procurement_v3.da_purchases p`;',
      'const q = sql`select ${column} from procurement_v3.da_purchases p where ${x}`;',
      'const t = `${SCHEMA}.da_purchases`;',
    ])
      expect(namesTable('reader.ts', reader), reader).toBe(true);
    for (const other of [
      '/** Reads `da_purchases`. */ const x = 1;',
      "const tool = 'list_procurement_da_purchases';",
    ])
      expect(namesTable('other.ts', other), other).toBe(false);
  });
});
