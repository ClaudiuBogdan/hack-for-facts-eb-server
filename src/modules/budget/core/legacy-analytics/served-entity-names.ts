/**
 * Budget — the entity names of grouped analytics, as served.
 *
 * An entity with no public-entity row is named by the directory. When its
 * code is a natural-person form of the published registry edition, that name
 * is served masked, as on every other surface (the kernel's standard); the
 * code stands in when the mask leaves nothing of it.
 *
 * It is applied to the page a read returns, not inside the read: the forms
 * are one statement of their own, and a grouped read may hold the only
 * connection of a small pool for its snapshot.
 */
import { err, type Result } from 'neverthrow';

import {
  withMaskedNames,
  type ApiError,
  type NaturalPersonFormRepo,
} from '@/modules/shared/index.js';

import type { GroupedEntity, GroupedPage } from './grouped-types.js';

export const maskedEntityNames = async (
  forms: NaturalPersonFormRepo,
  page: Result<GroupedPage<GroupedEntity>, ApiError>
): Promise<Result<GroupedPage<GroupedEntity>, ApiError>> => {
  if (page.isErr()) return err(page.error);
  const nodes = await withMaskedNames(
    forms,
    page.value.nodes,
    (node) => [node.entity_cui],
    (node, isPerson, mask) =>
      isPerson(node.entity_cui)
        ? { ...node, entity_name: mask(node.entity_name) ?? node.entity_cui }
        : node
  );
  return nodes.map((served) => ({ ...page.value, nodes: served }));
};
