/**
 * A failed promise that nobody waits for: Node ends the process. In a process of its own, because the
 * test runner listens for such failures itself.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '../../..');

const run = (guarded: boolean) => {
  const program = `
    import { keepRunningAfterUnhandledFailures } from './src/app/unhandled-failures.ts';
    const log = { error: (fields, text) => console.log(JSON.stringify({ fields, text })) };
    if (${String(guarded)}) keepRunningAfterUnhandledFailures(log);
    const lookUp = async () => {
      throw Object.assign(new TypeError('row #7\\n    at the door (/x.js:1:2)'), { code: '57014' });
    };
    void lookUp();
    // A stack is written when it is first read, so it keeps the older message.
    const changed = (before, after) => {
      const error = new Error(before);
      error.message = error.stack && after;
      return error;
    };
    void Promise.reject(changed('a person\\n    at the door (/x.js:1:2)', 'words'));
    void Promise.reject(changed('words\\nDETAIL: a person', 'words'));
    void Promise.reject({ code: 'PERSON', text: 'words' });
    setTimeout(() => console.log('still running'), 50);`;
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', program],
    { cwd: ROOT, encoding: 'utf8' }
  );
  return { status, stderr, lines: stdout.trim().split('\n') };
};

it('ends the process without the guard', () => {
  const { status, stderr, lines } = run(false);
  expect(status).toBe(1);
  expect(stderr).toContain('TypeError: row #7');
  expect(lines).not.toContain('still running');
});

it('logs each failure without its message and keeps the process running', () => {
  const { status, lines } = run(true);
  expect(status).toBe(0);
  expect(lines).toHaveLength(5);
  expect(lines[4]).toBe('still running');
  expect(lines[0]).toContain('"kind":"TypeError","code":"57014","frames":["at lookUp');
  expect(lines[1]).toContain('{"kind":"Error","code":"none","frames":[]}');
  expect(lines[2]).toContain('{"kind":"Error","code":"none","frames":["at ');
  expect(lines[3]).toContain('{"kind":"object","code":"none"}');
  expect(lines.join('\n')).not.toMatch(/#7|words|person|door/iu);
});
