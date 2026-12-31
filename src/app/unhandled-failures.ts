import type { FastifyBaseLogger } from 'fastify';

/**
 * The places in the code: what follows the message in the stack. None when the stack begins with
 * something else, such as an older message.
 */
const framesOf = (error: Error): string[] => {
  const stack = String(error.stack);
  const header = `${String(error)}\n`;
  if (!stack.startsWith(header)) return [];
  return stack
    .slice(header.length)
    .split('\n')
    .filter((line) => line.startsWith('    at '))
    .map((line) => line.trim());
};

/** An SQLSTATE or a code of Node, such as ECONNRESET; anything else could be a value. */
const codeOf = (reason: unknown): string => {
  const code = (reason as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && /^(?:[0-9A-Z]{5}|E[A-Z_]{2,40})$/u.test(code) ? code : 'none';
};

/**
 * A failed promise that nobody waits for is logged, and the process keeps running: without a
 * listener Node ends it, and every request it is answering. The log names the kind, the code and the
 * place, never the message, which may quote a value.
 */
export const keepRunningAfterUnhandledFailures = (log: Pick<FastifyBaseLogger, 'error'>): void => {
  process.on('unhandledRejection', (reason: unknown) => {
    log.error(
      reason instanceof Error
        ? { kind: reason.name, code: codeOf(reason), frames: framesOf(reason) }
        : { kind: typeof reason, code: codeOf(reason) },
      'a failure that nobody waited for'
    );
  });
};
