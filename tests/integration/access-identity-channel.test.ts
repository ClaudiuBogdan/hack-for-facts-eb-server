/**
 * The access log's private channel in a real child process (owner decision, 5 Dec 2026): the
 * child gets a socket on fd 3 and the flag, as the v6 log launcher gives the API, and the test
 * reads its stdout, stderr and fd 3 apart. The account ID must reach fd 3 only.
 */
import { spawn, type StdioOptions } from 'node:child_process';
import path from 'node:path';
import { Writable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import {
  ACCESS_IDENTITY_CHANNEL_ENV,
  accessIdentityChannelOver,
} from '@/app/access-identity-channel.js';

const ACCOUNT_ID = 'user_2TestOnlyAccount0000000000';
const CHILD = path.resolve(import.meta.dirname, '../fixtures/access-log-child.ts');

it('signals safe fallback for the first row when the pipe fails during its write', async () => {
  const failure = new Error('test pipe is closed');
  const pipe = new Writable({
    write(_chunk, _encoding, callback) {
      callback(failure);
    },
  });
  let reported = 0;
  const channel = accessIdentityChannelOver(pipe, () => {
    reported++;
  });
  expect(channel.write({ id: ACCOUNT_ID })).toBe(false);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(reported).toBe(1);
});

interface ChildRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly fd3: string;
}

const runChild = async (options: { flag: boolean; pipe: boolean }): Promise<ChildRun> => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['TRANSPARENTA_ACCESS_IDENTITY_FD'];
  delete env['TRANSPARENTA_API_ACCESS_LOG'];
  if (options.flag) env[ACCESS_IDENTITY_CHANNEL_ENV] = '3';
  const stdio: StdioOptions = options.pipe
    ? ['ignore', 'pipe', 'pipe', 'pipe']
    : ['ignore', 'pipe', 'pipe'];
  const child = spawn(process.execPath, ['--import', 'tsx', CHILD], {
    cwd: path.resolve(import.meta.dirname, '../..'),
    env,
    stdio,
  });
  const read = (index: number): Promise<string> =>
    new Promise((resolve) => {
      const stream = child.stdio[index] as NodeJS.ReadableStream | null | undefined;
      if (stream === null || stream === undefined) {
        resolve('');
        return;
      }
      let text = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        text += chunk;
      });
      stream.on('end', () => {
        resolve(text);
      });
    });
  const [stdout, stderr, fd3, code] = await Promise.all([
    read(1),
    read(2),
    read(3),
    new Promise<number | null>((resolve) => child.on('close', resolve)),
  ]);
  return { code, stdout, stderr, fd3 };
};

const lines = (text: string): Record<string, unknown>[] =>
  text
    .split('\n')
    .filter((line) => line.trim() !== '')
    // eslint-disable-next-line no-restricted-syntax -- the test reads the lines its own child wrote
    .map((line) => JSON.parse(line) as Record<string, unknown>);

const accessOf = (rows: Record<string, unknown>[]) =>
  rows
    .filter((row) => row['event'] === 'transparenta.http.access')
    .map((row) => row['access'] as Record<string, unknown>);

describe('the private channel in a child process', () => {
  it('sends verified rows to fd 3 only; stdout and stderr never see the account ID', async () => {
    const run = await runChild({ flag: true, pipe: true });
    expect(run.code).toBe(0);
    const privateRows = lines(run.fd3);
    expect(privateRows.map((row) => Object.keys(row))).toEqual([
      ['event', 'access'],
      ['event', 'access'],
    ]);
    expect(accessOf(privateRows)).toEqual([
      expect.objectContaining({
        'http.route': '/api/v1/graphql',
        'graphql.root_fields': 'procurementRecords',
        'paging.decision': 'allow',
        'paging.page': 3,
        'auth.state': 'verified',
        'enduser.id': ACCOUNT_ID,
      }),
      expect.objectContaining({
        'http.route': '/api/v1/procurement',
        'paging.surface': 'GET /api/v1/procurement/da/purchases',
        'paging.page': 4,
        'auth.state': 'verified',
        'enduser.id': ACCOUNT_ID,
      }),
    ]);
    const stdoutRows = lines(run.stdout);
    expect(accessOf(stdoutRows).map((row) => row['paging.decision'])).toEqual(['deny', 'clamp']);
    expect(stdoutRows).toContainEqual(expect.objectContaining({ accessIdentityChannel: 'open' }));
    for (const text of [run.stdout, run.stderr]) {
      expect(text).not.toContain(ACCOUNT_ID);
      expect(text).not.toContain('enduser.id');
    }
    for (const text of [run.stdout, run.stderr, run.fd3]) {
      expect(text).not.toContain('RAW-CURSOR-SENTINEL');
      expect(text).not.toContain('test-token-');
    }
  }, 60_000);

  it('without the flag opens nothing: every row is ID-free on stdout', async () => {
    const run = await runChild({ flag: false, pipe: true });
    expect(run.code).toBe(0);
    expect(run.fd3).toBe('');
    expect(accessOf(lines(run.stdout))).toHaveLength(4);
    expect(run.stdout).not.toContain(ACCOUNT_ID);
    expect(run.stdout).not.toContain('accessIdentityChannel');
  }, 60_000);

  it('with the flag but no launcher pipe on fd 3 opens nothing and says so', async () => {
    const run = await runChild({ flag: true, pipe: false });
    expect(run.code).toBe(0);
    const rows = lines(run.stdout);
    expect(rows).toContainEqual(
      expect.objectContaining({ accessIdentityChannel: 'unavailable', level: 40 })
    );
    expect(accessOf(rows)).toHaveLength(4);
    expect(run.stdout + run.stderr).not.toContain(ACCOUNT_ID);
  }, 60_000);
});
