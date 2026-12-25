/** Dev-only HTTP observations. No request IDs, arguments, principals or result values. */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

type Outcome =
  'ok' | 'no_items' | 'tool_error' | 'denied' | 'rate_limited' | 'rpc_error' | 'aborted';
type Response = { readonly result?: unknown; readonly error?: unknown } | null;
interface Row {
  tool: string;
  traffic: 'probe' | 'unmarked';
  outcome: Outcome;
  calls: number;
  elapsedUs: number;
  maxUs: number;
  responseBytes: number;
  unknownBytes: number;
  probeProcessUs: number;
  cpuSamples: number;
}

function outcomeOf(response: Response): Outcome {
  const result = response?.result;
  if (typeof result !== 'object' || result === null) return 'rpc_error';
  if (!('structuredContent' in result))
    return 'isError' in result && result.isError === true ? 'tool_error' : 'rpc_error';
  const data = result.structuredContent;
  if (typeof data !== 'object' || data === null) return 'rpc_error';
  if ('errorCode' in data && data.errorCode === 'AUTH_REQUIRED') return 'denied';
  if (('isError' in result && result.isError === true) || !('ok' in data) || data.ok !== true)
    return 'tool_error';
  // Envelope shape only. A summary or nested result may still carry evidence.
  if ('item' in data && data.item !== null && data.item !== undefined) return 'ok';
  return 'items' in data && Array.isArray(data.items) && data.items.length > 0 ? 'ok' : 'no_items';
}

function emit(batch: readonly object[]): void {
  if (process.stdout.writable && !process.stdout.writableNeedDrain)
    process.stdout.write(
      batch
        .map((row) => JSON.stringify({ event: 'transparenta.mcp.shadow.v1', ...row }) + '\n')
        .join('')
    );
}

export function startMcpShadow(
  app: FastifyInstance,
  registered: readonly { readonly name: string }[],
  write: (batch: readonly object[]) => void = emit
) {
  if (process.env['TRANSPARENTA_MCP_SHADOW'] !== '1') return undefined;
  const names = new Set(registered.map((t) => t.name));
  const rows = new Map<string, Row>();
  let since = Date.now();
  let active = 0;
  let sequence = 0;
  const flush = () => {
    const until = Math.max(since, Date.now());
    try {
      // An empty window is different from an inactive meter or missing logs.
      write([
        ...Array.from(rows.values(), (row) => ({ since, until, ...row })),
        { since, until, rows: rows.size },
      ]);
    } catch {
      // Best effort, like pool metrics. No retry queue or request-path logging.
    } finally {
      rows.clear();
      since = until;
    }
  };
  const timer = setInterval(flush, 60_000);
  timer.unref();
  app.addHook('onClose', (_instance, done) => {
    clearInterval(timer);
    flush();
    done();
  });

  return (request: FastifyRequest, reply: FastifyReply) => {
    const body = request.body;
    if (
      typeof body !== 'object' ||
      body === null ||
      !('method' in body) ||
      body.method !== 'tools/call' ||
      !('id' in body) ||
      (typeof body.id !== 'string' && !Number.isSafeInteger(body.id))
    )
      return undefined;
    const params = 'params' in body ? body.params : null;
    const tool =
      typeof params === 'object' &&
      params !== null &&
      'name' in params &&
      typeof params.name === 'string' &&
      names.has(params.name)
        ? params.name
        : '_unknown';
    const traffic =
      request.headers['x-transparenta-mcp-probe'] === 'calibration-v1' ? 'probe' : 'unmarked';
    const started = process.hrtime.bigint();
    // Process-wide calibration only. Discard overlapping MCP samples. Other work can still contribute.
    const cpu = traffic === 'probe' && active === 0 ? process.cpuUsage() : undefined;
    const serial = ++sequence;
    active++;
    let result: Outcome = 'rpc_error';
    let recorded = false;
    const record = (aborted: boolean) => {
      if (recorded) return;
      recorded = true;
      active--;
      const elapsed = Number((process.hrtime.bigint() - started) / 1000n);
      const outcome = aborted
        ? 'aborted'
        : reply.statusCode === 429
          ? 'rate_limited'
          : reply.statusCode >= 400
            ? 'rpc_error'
            : result;
      const key = tool + ' ' + traffic + ' ' + outcome;
      const row = rows.get(key) ?? {
        tool,
        traffic,
        outcome,
        calls: 0,
        elapsedUs: 0,
        maxUs: 0,
        responseBytes: 0,
        unknownBytes: 0,
        probeProcessUs: 0,
        cpuSamples: 0,
      };
      row.calls++;
      row.elapsedUs += elapsed;
      row.maxUs = Math.max(row.maxUs, elapsed);
      const header = reply.getHeader('content-length');
      const size =
        typeof header === 'string' && /^[0-9]{1,10}$/u.test(header) ? Number(header) : header;
      if (
        outcome !== 'aborted' &&
        typeof size === 'number' &&
        Number.isSafeInteger(size) &&
        size >= 0
      )
        row.responseBytes += size;
      else row.unknownBytes++;
      if (cpu !== undefined && sequence === serial) {
        const { user, system } = process.cpuUsage(cpu);
        row.probeProcessUs += user + system;
        row.cpuSamples++;
      }
      rows.set(key, row);
    };
    if (reply.raw.destroyed) {
      record(true);
      return undefined;
    }
    reply.raw.once('finish', () => {
      record(false);
    });
    reply.raw.once('close', () => {
      record(true);
    });
    return (response: Response) => {
      result = outcomeOf(response);
    };
  };
}
