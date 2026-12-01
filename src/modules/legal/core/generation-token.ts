/**
 * The PUBLIC identity of a served render generation.
 *
 * WHY NOT THE TEXT HASH. Once the API masks CNPs in the served body (owner decision 2026-11-30,
 * `docs/project/decisions/20261130-mask-cnps-at-the-api-and-serve-sole-traders-masked.md` in
 * the scrapper repo), a public sha256 of the UNMASKED source text is a guessing oracle: for a
 * text with one masked CNP whose birth date is in the text, about 1e5 candidates confirm the
 * code in seconds. So no hash of the source text (or of the stored body) leaves the server;
 * the source hashes stay internal (manifest/chunk consistency in the usecase, the fold gate
 * against raw). Root's ruling A, 2026-11-30.
 *
 * WHAT IT IS. `gen1:<documentId>:<runId>:<compilerVersion>`: the document, its generation pin
 * (legacy: the structure run id; legal_v2: the form's receipt id) and the compiler version, each
 * percent-encoded (`encodeURIComponent`), so the `:` separators are unambiguous and the token
 * holds only RFC 9110 `etagc` characters with no comma: it is also the ETag's opaque-tag, and
 * `If-None-Match` is split on commas. It is derived from no text, so it says nothing about the
 * content; equal tokens mean the same generation. Empty unless a public generation is served
 * (as `textSha256` was for anything not served).
 */
import type { LegalRenderInfo } from './types.js';

export const legalGenerationToken = (
  info: Pick<
    LegalRenderInfo,
    'documentId' | 'runId' | 'compilerVersion' | 'renderStatus' | 'privacyClass'
  >
): string =>
  info.runId === '' || info.renderStatus !== 'served' || info.privacyClass !== 'public'
    ? ''
    : ['gen1', info.documentId, info.runId, info.compilerVersion]
        .map((part) => encodeURIComponent(part))
        .join(':');

/**
 * The served TLDF payload with its head hashes (`text_sha256`, `generation.body_sha256`)
 * replaced by the generation token. Keys are kept so TLDF 1.1 readers still parse (the
 * client's manifest/chunk check compares them for equality only); everything else is the
 * stored payload as it was.
 */
export const withPublicGenerationToken = (
  tldf: Record<string, unknown>,
  token: string
): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...tldf };
  if ('text_sha256' in out) out['text_sha256'] = token;
  const generation = out['generation'];
  if (typeof generation === 'object' && generation !== null && 'body_sha256' in generation) {
    out['generation'] = { ...(generation as Record<string, unknown>), body_sha256: token };
  }
  return out;
};
