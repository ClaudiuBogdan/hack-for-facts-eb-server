/**
 * Every limit per caller counts by `callerAddress`. This reads the source, so that a new limit
 * written in one of the usual ways that counts by something else fails here.
 */
import { globSync, readFileSync } from 'node:fs';
import { sep } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/** The one place that sets up the rate limit plugin. */
const PLUGIN_SETUP = 'src/app/caller-rate-limit.ts';
/** The legacy entry point (`dist/api.js`): frozen, with a global limiter, until slice 2 removes it. */
const LEGACY_ENTRY = 'src/app/build-app.ts';
/** Counts a signed-in account's own changes, by account id. */
const PER_ACCOUNT = 'src/modules/user-data/core/usecases/shared.ts';

const PLUGIN = '@fastify/rate-limit';
const REQUEST_ADDRESS = new Set(['ip', 'ips', 'remoteAddress']);
const FORWARDED = /^(?:x-forwarded-for|x-real-ip|forwarded)$/iu;
const LIMIT_KEY_OPTIONS = new Set(['keyGenerator', 'allowList']);

/** Every node under `root`, itself included. */
const nodesOf = (root: ts.Node): readonly ts.Node[] => {
  const nodes: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    nodes.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return nodes;
};

const identifiersIn = (root: ts.Node): readonly string[] =>
  nodesOf(root).flatMap((node) => (ts.isIdentifier(node) ? [node.text] : []));

/** The names declared from `callerAddress(...)`, directly or through another such name. */
const addressNames = (nodes: readonly ts.Node[]): ReadonlySet<string> => {
  const names = new Set(['callerAddress']);
  let size: number;
  do {
    size = names.size;
    for (const node of nodes) {
      if (!ts.isVariableDeclaration(node) || node.initializer === undefined) continue;
      if (!identifiersIn(node.initializer).some((name) => names.has(name))) continue;
      for (const name of identifiersIn(node.name)) names.add(name);
    }
  } while (names.size > size);
  return names;
};

/** The reasons a file breaks the rule, read from its syntax; none for a file that keeps it. */
const problemsOf = (file: string, text: string): readonly string[] => {
  const nodes = nodesOf(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  const names = addressNames(nodes);
  const problems = new Set<string>();
  let hasLimitOptions = false;
  let hasKeyOption = false;
  for (const node of nodes) {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === PLUGIN
    ) {
      hasLimitOptions = true;
      if (node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword) {
        problems.add('sets up the plugin itself');
      }
    }
    if (ts.isPropertyAccessExpression(node)) {
      const owner = node.expression.getText();
      if (REQUEST_ADDRESS.has(node.name.text) && /(?:request|req|socket)\??$/iu.test(owner)) {
        problems.add('reads the address of the connection');
      }
      if (node.name.text === 'forwarded' && /headers\??$/u.test(owner)) {
        problems.add('reads a forwarded address');
      }
    }
    if (ts.isBindingElement(node)) {
      const read = (node.propertyName ?? node.name).getText();
      if (REQUEST_ADDRESS.has(read)) problems.add('reads the address of the connection');
    }
    if (ts.isStringLiteralLike(node) && FORWARDED.test(node.text)) {
      problems.add('reads a forwarded address');
    }
    if (
      ts.isPropertyAssignment(node) ||
      ts.isShorthandPropertyAssignment(node) ||
      ts.isMethodDeclaration(node)
    ) {
      if (node.name.getText() === 'rateLimit') hasLimitOptions = true;
      if (LIMIT_KEY_OPTIONS.has(node.name.getText())) hasKeyOption = true;
    }
    if (ts.isCallExpression(node)) {
      const [first] = node.arguments;
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        first !== undefined &&
        ts.isStringLiteralLike(first) &&
        first.text === PLUGIN
      ) {
        problems.add('sets up the plugin itself');
      }
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'consume' &&
        !node.arguments.flatMap(identifiersIn).some((name) => names.has(name))
      ) {
        problems.add('counts by something other than callerAddress');
      }
    }
  }
  if (hasLimitOptions && hasKeyOption) problems.add('sets a key of its own');
  return [...problems];
};

describe('limits per caller', () => {
  it('count by callerAddress everywhere in the source', () => {
    const exceptions = new Set([PLUGIN_SETUP, LEGACY_ENTRY, PER_ACCOUNT]);
    const files = globSync('src/**/*.ts').map((file) => file.split(sep).join('/'));
    expect(files.length).toBeGreaterThan(500);
    for (const exception of exceptions) expect(files).toContain(exception);
    const found = files
      .filter((file) => !exceptions.has(file))
      .flatMap((file) => problemsOf(file, readFileSync(file, 'utf8')).map((p) => `${file} ${p}`));
    expect(found).toEqual([]);
  });

  it('are found when they count another way', () => {
    const cases: readonly (readonly [string, string])[] = [
      ["import rateLimit from '@fastify/rate-limit';", 'sets up the plugin itself'],
      [
        "import { type A, fastifyRateLimit } from '@fastify/rate-limit';",
        'sets up the plugin itself',
      ],
      ["const plugin = await import('@fastify/rate-limit');", 'sets up the plugin itself'],
      ['const key = request.ip;', 'reads the address of the connection'],
      ['const key = context.reply?.request?.ip;', 'reads the address of the connection'],
      ['const key = req.ips?.[0];', 'reads the address of the connection'],
      ['const key = request.socket.remoteAddress;', 'reads the address of the connection'],
      ['const { ip } = request;', 'reads the address of the connection'],
      ['const { ip: key } = request;', 'reads the address of the connection'],
      ["const key = request.headers['x-forwarded-for'];", 'reads a forwarded address'],
      ['const key = request.headers.forwarded;', 'reads a forwarded address'],
      ['const o = { rateLimit: { max: 5, keyGenerator: () => "all" } };', 'sets a key of its own'],
      [
        'const o = { rateLimit: { max: 5, keyGenerator() { return "all"; } } };',
        'sets a key of its own',
      ],
      [
        'const rateLimit = { max: 5, allowList: () => false }; const o = { config: { rateLimit } };',
        'sets a key of its own',
      ],
      ['limiter.consume("all");', 'counts by something other than callerAddress'],
      [
        'const a = callerAddress(request); one.consume(a); two.consume(`x:${request.headers.host}`);',
        'counts by something other than callerAddress',
      ],
    ];
    for (const [text, problem] of cases) expect(problemsOf('x.ts', text), text).toContain(problem);
  });

  it('are left alone when they keep the rule', () => {
    for (const text of [
      "import type { RateLimitOptions } from '@fastify/rate-limit';",
      '// request.ip and x-forwarded-for in a comment',
      'const a = callerAddress(request); if (a) limiter.consume(a);',
      'const a = callerAddress(request); const { key } = keyFor(url, a); limiter.consume(`x:${key}`);',
      'const cached = withCache(read, { ttlMs: 1, keyGenerator: () => "all" });',
    ]) {
      expect(problemsOf('x.ts', text), text).toEqual([]);
    }
  });
});
