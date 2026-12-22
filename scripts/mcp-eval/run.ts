import { createHash } from 'node:crypto';

import { report } from './report.js';
import { readCatalog } from '../../tests/fixtures/mcp-eval/catalog.js';

const tools = await readCatalog();
const result = report(tools);
const fingerprint = createHash('sha256').update(JSON.stringify(tools)).digest('hex');
process.stdout.write(JSON.stringify({ fingerprint, ...result }, null, 2) + '\n');
if (
  result.metadata.invalidIds.length > 0 ||
  result.metadata.misses.length > 0 ||
  // Keep the second panel independent of tuning. Fail on loss of access.
  result.metadata.confirmation.misses.some((row) => !row.reachable) ||
  result.metadata.confirmation.discovery.some((row) => !row.reachable) ||
  result.metadata.discovery.some((row) => !row.selected || !row.reachable) ||
  result.descriptorTopThree < 7 ||
  result.discovery.some((row) => !row.selected || !row.reachable) ||
  result.validationMisses.length > 0 ||
  Object.values(result.checks).some((items) => items.length > 0) ||
  result.scores.some(
    (r) =>
      r.first * 100 < 95 * r.questions ||
      r.reachable !== r.questions ||
      (r.arm !== 'full' && r.maxInitial > 5)
  )
)
  process.exitCode = 1;
