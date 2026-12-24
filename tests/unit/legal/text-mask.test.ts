/** The digit mask at the legal module's exits: the render fold, GraphQL, MCP, REST, the act loader. */
import { makeExecutableSchema } from '@graphql-tools/schema';
import { graphql } from 'graphql';
import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { CNP_PLACEHOLDER } from '@/common/privacy/cnp.js';
import { maskCnpAcrossRuns } from '@/modules/legal/core/mask-runs.js';
import { decideSubject, type Masthead, type SubjectBlock } from '@/modules/legal/core/v2/seo.js';
import { makeLegalActLoader } from '@/modules/legal/shell/loader/legal-act-loader.js';
import {
  ACT_TEXTS,
  maskTextFields,
  PARLIAMENT_TEXTS,
  refuseMaskedNumbers,
  withTextMasked,
  type KernelMcpTool,
} from '@/modules/shared/index.js';

import {
  CARD,
  CARD_NUMBER,
  OTHER,
  SERIES,
  VALID,
  boxed,
  cardStars,
  grouped,
  stars,
} from '../../fixtures/legal/digits.js';

import type { LegalActsRepo } from '@/modules/legal/core/ports.js';

interface RunT {
  text: string;
  span: [number, number];
  sep?: string;
}
interface BlockT {
  id: string;
  span: [number, number];
  content: RunT[];
  children?: BlockT[];
}

/** One block whose runs hold `texts`; each run after the first carries `sep` when given. */
const block = (id: string, start: number, texts: readonly string[], sep?: string): BlockT => {
  let at = start;
  const content = texts.map((text, i): RunT => {
    if (i > 0 && sep !== undefined) at += sep.length;
    const run: RunT = { text, span: [at, at + text.length] };
    if (i > 0 && sep !== undefined) run.sep = sep;
    at += text.length;
    return run;
  });
  return { id, span: [start, at], content };
};
const textsOf = (tldf: Record<string, unknown>): string[][] =>
  (tldf['blocks'] as BlockT[]).map((b) => b.content.map((r) => r.text));

describe('the render payload', () => {
  it('masks a run of 13 digits split over text runs, whatever its check digit', () => {
    const out = maskCnpAcrossRuns({
      blocks: [block('a', 0, [`nr. ${OTHER.slice(0, 5)}`, OTHER.slice(5, 9), OTHER.slice(9)])],
    });
    expect(textsOf(out)).toEqual([
      [`nr. ${CNP_PLACEHOLDER.slice(0, 5)}`, CNP_PLACEHOLDER.slice(5, 9), CNP_PLACEHOLDER.slice(9)],
    ]);
  });

  it('masks groups split over text runs, inside a run or at its sep, and keeps every length', () => {
    const whole = grouped(VALID, [1, 2, 2, 2, 6], ' ');
    for (const cut of [1, 3, 9, 12]) {
      const texts = [`x ${whole.slice(0, cut)}`, `${whole.slice(cut)} y`];
      const out = maskCnpAcrossRuns({ blocks: [block('a', 0, texts)] });
      const [a = '', b = ''] = textsOf(out)[0] ?? [];
      expect(`${a}${b}`).toBe(`x ${stars(17)} y`);
      expect([a.length, b.length]).toEqual(texts.map((t) => t.length));
    }
    const groups = grouped(VALID, [1, 2, 2, 2, 6], ' ').split(' ');
    const payload = { blocks: [block('a', 0, groups, ' ')] };
    const out = maskCnpAcrossRuns(payload);
    const runs = (out['blocks'] as BlockT[])[0]?.content ?? [];
    expect(runs.map((r) => (r.sep ?? '') + r.text).join('')).toHaveLength(17);
    expect(runs.map((r) => r.text).join('')).not.toMatch(/\d/u);
    expect(runs.map((r) => r.text.length)).toEqual([1, 2, 2, 2, 6]);
    expect(runs.map((r) => r.span)).toEqual(payload.blocks[0]?.content.map((r) => r.span));
  });

  it('does not join groups over a line break', () => {
    const groups = grouped(VALID, [1, 2, 2, 2, 6], ' ').split(' ');
    const payload = { blocks: [block('a', 0, groups, '\n')] };
    expect(maskCnpAcrossRuns(payload)).toBe(payload);
  });

  it('masks a number a reader sees alone when another line touches it in the source', () => {
    const out = maskCnpAcrossRuns({
      blocks: [block('a', 0, ['77']), block('b', 2, [OTHER]), block('c', 15, ['88'])],
    });
    expect(textsOf(out)).toEqual([['77'], [CNP_PLACEHOLDER], ['88']]);
  });

  it('takes several ranges in one run and one range over several runs', () => {
    const g = grouped(VALID, [7, 2, 4], '-');
    const texts = [`${OTHER} ${g} ${OTHER.slice(0, 6)}`, `${OTHER.slice(6)} și ${OTHER}`];
    const out = maskCnpAcrossRuns({ blocks: [block('a', 0, texts)] });
    const [a = '', b = ''] = textsOf(out)[0] ?? [];
    expect(`${a}${b}`).toBe(`${stars(13)} ${stars(15)} ${stars(13)} și ${stars(13)}`);
    expect([a.length, b.length]).toEqual(texts.map((t) => t.length));
  });

  it('masks the numbers near a code only in a payload that holds one or names one', () => {
    const account = '7'.repeat(12);
    const miss = grouped(OTHER, [1, 2, 2, 2, 6], ' ');
    const rows = [`cont ${account}`, `nr. ${miss}`];
    const plain = { blocks: rows.map((t, i) => block(`p${String(i)}`, i * 100, [t], '\n')) };
    expect(maskCnpAcrossRuns(plain)).toBe(plain);
    for (const context of ['CNP', 'codul numeric personal', VALID]) {
      const out = maskCnpAcrossRuns({
        blocks: [
          { ...block('c', 0, [context]), label: `nr. ${account}` },
          ...rows.map((t, i) => block(`p${String(i)}`, 100 + i * 100, [t])),
        ],
      });
      expect(textsOf(out).slice(1)).toEqual([[`cont ${stars(12)}`], [`nr. ${stars(17)}`]]);
      expect(out).toMatchObject({ blocks: [{ label: `nr. ${stars(12)}` }, {}, {}] });
    }
  });

  it('finds the context in any string of the payload, a manifest included', () => {
    const account = `cont ${'7'.repeat(12)}`;
    const masked = `cont ${stars(12)}`;
    const text = block('p', 0, [account]);
    for (const context of [
      { title: 'Listă cu CNP' },
      { blocks: [{ ...text, label: 'CNP' }] },
      { blocks: [text, { ...block('i', 100, ['x']), asset: { alt: VALID } }] },
    ])
      expect(textsOf(maskCnpAcrossRuns({ blocks: [text], ...context }))[0]).toEqual([masked]);
    expect(maskCnpAcrossRuns({ toc: [{ label: 'CNP' }, { label: account }] })).toEqual({
      toc: [{ label: 'CNP' }, { label: masked }],
    });
    const plain = { toc: [{ label: account }] };
    expect(maskCnpAcrossRuns(plain)).toBe(plain);
  });

  it('masks a card split over text runs or table cells, and keeps every length', () => {
    const whole = `C.I. seria ${CARD}`;
    const masked = `C.I. seria ${cardStars(CARD.length)}`;
    for (const cut of [3, 8, 11, 12, 15, 19]) {
      const texts = [whole.slice(0, cut), whole.slice(cut)];
      const out = maskCnpAcrossRuns({ blocks: [block('a', 0, texts)] });
      const [a = '', b = ''] = textsOf(out)[0] ?? [];
      expect(`${a}${b}`).toBe(masked);
      expect([a.length, b.length]).toEqual(texts.map((t) => t.length));
    }
    // Four cells of one row; the words that touch in the source stand on lines of their own.
    for (const sep of ['\n', '']) {
      const cells = ['C.I.', 'seria', SERIES, CARD_NUMBER];
      const row = {
        ...block('r', 0, []),
        children: cells.map((t, i) => block(`c${String(i)}`, i * 10, [t])),
      };
      const last = row.children[3]?.content[0];
      if (last !== undefined && sep !== '') last.sep = sep;
      const out = maskCnpAcrossRuns({ blocks: [row] });
      const texts = (out['blocks'] as BlockT[])[0]?.children?.map((c) => c.content[0]?.text) ?? [];
      expect(texts.slice(0, 2)).toEqual(['C.I.', 'seria']);
      expect(texts.map((t) => t?.length)).toEqual(cells.map((t) => t.length));
      expect(texts.join('')).not.toMatch(/\d/u);
    }
  });

  it('masks boxed digits only in a payload that holds a code or names one', () => {
    const rows = [block('a', 0, [`│${boxed(OTHER)}│`])];
    const plain = { blocks: rows };
    expect(maskCnpAcrossRuns(plain)).toBe(plain);
    const out = maskCnpAcrossRuns({ blocks: [...rows, block('b', 100, ['CNP'])] });
    expect(textsOf(out)[0]).toEqual([`│${stars(25)}│`]);
  });

  it('leaves a run whose neighbour makes it longer than 13 digits', () => {
    const payload = { blocks: [block('a', 0, [OTHER, '456'])] };
    expect(maskCnpAcrossRuns(payload)).toBe(payload);
  });

  it('masks the other strings: labels, link targets, image descriptions; hashes stay', () => {
    const out = maskCnpAcrossRuns({
      text_sha256: `ab${OTHER}cd`,
      blocks: [
        { ...block('a', 0, ['text']), label: `Nr. ${OTHER}`, asset: { alt: OTHER, sha256: OTHER } },
      ],
      marks: [{ ordinal: 0, link: { kind: 'external', href: `https://example.ro/${OTHER}` } }],
    });
    expect(out).toMatchObject({
      text_sha256: `ab${OTHER}cd`,
      blocks: [{ label: `Nr. ${CNP_PLACEHOLDER}`, asset: { alt: CNP_PLACEHOLDER, sha256: OTHER } }],
      marks: [{ link: { href: `https://example.ro/${CNP_PLACEHOLDER}` } }],
    });
  });
});

describe('the subject line', () => {
  const head = (subtitle: SubjectBlock): Masthead => ({
    title: null,
    subtitle,
    lines: [],
    correction: false,
    cut: false,
  });
  it('is refused when a child line ends inside a longer run of digits', () => {
    const at = 'privind '.length;
    expect(
      decideSubject(
        'OPEN',
        head({
          kind: 'subtitlu_act',
          span: [0, at + 15],
          content: [
            { text: 'privind ', span: [0, at] },
            { text: '4 x', span: [at + 13, at + 16] },
          ],
          children: [
            {
              kind: 'paragraf',
              span: [at, at + 13],
              content: [{ text: OTHER, span: [at, at + 13] }],
            },
          ],
        })
      )
    ).toEqual({ subject: null, reason: 'long_digit_run' });
  });

  const sub = (text: string) => ({
    kind: 'subtitlu_act',
    span: [0, text.length] as [number, number],
    content: [{ text, span: [0, text.length] as [number, number] }],
  });
  it('is refused when it holds a masked number that is not a plain CNP', () => {
    for (const digits of [OTHER, grouped(VALID, [1, 2, 2, 2, 6], ' ')])
      expect(decideSubject('OPEN', head(sub(`privind registrul ${digits} public`)))).toEqual({
        subject: null,
        reason: 'long_digit_run',
      });
  });
});

describe('GraphQL', () => {
  const g = grouped(VALID, [1, 2, 2, 2, 6], ' ');
  const typeDefs = /* GraphQL */ `
    scalar JSON
    type LegalThing {
      title: String
      lazy(n: Int): [String!]!
      evidence: JSON
      cursor: String!
      count: Float
      child: MoThing
    }
    type MoThing {
      title: String!
    }
    type Money {
      note: String
    }
    type Query {
      thing: LegalThing
      money: Money
    }
  `;
  const schema = makeExecutableSchema({
    typeDefs,
    resolvers: {
      Query: {
        thing: () => ({
          title: `nr. ${OTHER}`,
          evidence: { quote: [g] },
          cursor: OTHER,
          count: 5,
          child: { title: g },
        }),
        money: () => ({ note: OTHER }),
      },
      LegalThing: { lazy: () => Promise.resolve([`x ${g}`, 'y']) },
    },
  });

  it("wraps the text fields of the module's types only, sync and async, lists and JSON", async () => {
    const wrapped = maskTextFields(schema, ACT_TEXTS);
    expect([...wrapped].sort()).toEqual([
      'LegalThing.evidence',
      'LegalThing.lazy',
      'LegalThing.title',
      'MoThing.title',
    ]);
    const res = await graphql({
      schema,
      source: '{ thing { a: title lazy evidence cursor count child { title } } money { note } }',
    });
    expect(res.errors).toBeUndefined();
    expect(res.data).toEqual({
      thing: {
        a: `nr. ${CNP_PLACEHOLDER}`,
        lazy: [`x ${stars(17)}`, 'y'],
        evidence: { quote: [stars(17)] },
        cursor: OTHER,
        count: 5,
        child: { title: stars(17) },
      },
      money: { note: OTHER },
    });
  });
});

describe('a search that holds a masked number', () => {
  it("is refused at the root and in a nested field of the module's types, nowhere else", async () => {
    const schema = makeExecutableSchema({
      typeDefs: /* GraphQL */ `
        type ParliamentMember {
          speeches(q: String, after: String): Int
        }
        type Company {
          find(q: String): Int
        }
        type Query {
          parliamentMember(key: String): ParliamentMember
          company: Company
        }
      `,
      resolvers: {
        Query: { parliamentMember: () => ({}), company: () => ({}) },
        ParliamentMember: { speeches: () => 1 },
        Company: { find: () => 1 },
      },
    });
    refuseMaskedNumbers(schema, PARLIAMENT_TEXTS);
    const id = `CI seria ${CARD}`;
    const ask = async (source: string) => {
      const { data, errors } = await graphql({ schema, source });
      expect(JSON.stringify(errors ?? [])).not.toContain(CARD);
      return { data, codes: errors?.map((e) => e.extensions['code']) };
    };
    expect(await ask(`{ parliamentMember(key: "${id}") { speeches } }`)).toEqual({
      data: { parliamentMember: null },
      codes: ['BAD_USER_INPUT'],
    });
    expect(await ask(`{ parliamentMember(key: "1") { speeches(q: "${id}") } }`)).toEqual({
      data: { parliamentMember: { speeches: null } },
      codes: ['BAD_USER_INPUT'],
    });
    for (const [source, data] of [
      [
        `{ parliamentMember { speeches(q: "${OTHER}", after: "${id}") } }`,
        { parliamentMember: { speeches: 1 } },
      ],
      [`{ company { find(q: "${id}") } }`, { company: { find: 1 } }],
    ] as const)
      expect(await ask(source)).toEqual({ data, codes: undefined });
  });
});

describe('MCP and the act loader', () => {
  it('masks the whole answer of a tool', async () => {
    const tool: KernelMcpTool = {
      name: 'get_legal_test',
      description: 'test',
      inputShape: {},
      handler: () =>
        Promise.resolve({
          ok: true,
          kind: 'item',
          items: [{ snippet: `<em>${OTHER}</em>` }],
          summary: `Act ${OTHER}`,
        }),
    };
    expect(await withTextMasked(tool, ACT_TEXTS).handler({})).toEqual({
      ok: true,
      kind: 'item',
      items: [{ snippet: CNP_PLACEHOLDER }],
      summary: `Act ${CNP_PLACEHOLDER}`,
    });
  });

  it('masks the act title other modules read', async () => {
    const row = { actId: '1', displayCitation: `Act nr. ${OTHER}`, actType: 'lege' };
    const acts = {
      findActById: () => Promise.resolve(ok(row)),
      findActsByIds: () => Promise.resolve(ok([row])),
    } as unknown as LegalActsRepo;
    const loader = makeLegalActLoader({ acts });
    expect((await loader.load('1'))?.title).toBe(`Act nr. ${CNP_PLACEHOLDER}`);
    expect((await loader.loadMany(['1']))[0]?.title).toBe(`Act nr. ${CNP_PLACEHOLDER}`);
  });
});
