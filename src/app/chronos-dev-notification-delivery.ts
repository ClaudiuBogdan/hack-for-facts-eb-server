import { readFileSync } from 'node:fs';

import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { err, ok } from 'neverthrow';

import {
  campaignWelcomeKey,
  chronosDevCampaignMarker,
  chronosDevTestRecipient as recipient,
  loadChronosDevCampaignConfig,
  makeChronosDevCampaignWelcomeCapture,
  type ChronosDevCampaignConfig,
  type ChronosDevCampaignWelcome,
} from './chronos-dev-campaign-welcome.js';
import { makeChronosSignupWelcomeHandler } from './chronos-signup-welcome.js';
import {
  FUNKY_OUTBOX_WELCOME_TYPE,
  NATIVE_CAMPAIGN_WELCOME_MARKER,
} from '../common/campaign-keys.js';
import { hashResendTagValue, sanitizeResendTagValue } from '../common/resend-tag-encoding.js';
import {
  CHRONOS_SIGNUP_WELCOME_SOURCE,
  TRANSACTIONAL_WELCOME_TYPE,
  transactionalWelcomeKey,
} from '../common/transactional-welcome.js';
import {
  assertUserDataOwnerCanWrite,
  UserDataOwnerDeletedError,
} from '../infra/database/user/owner-write-guard.js';
import { makeReceivedEmailFetcher, makeWebhookVerifier } from '../infra/email/client.js';
import { makeUnsubscribeTokenSigner } from '../infra/unsubscribe/token.js';
import { makeEmailRenderer } from '../modules/email-templates/index.js';
import {
  makeInstitutionCorrespondenceRepo,
  makeInstitutionCorrespondenceResendSideEffect,
  makeSentThreadCandidateLookup,
} from '../modules/institution-correspondence/index.js';
import {
  buildAnafForexebugDigestScopeKey,
  createDatabaseError,
  makeAnafForexebugDigestTriggerRoutes,
  parseAnafForexebugDigestScopeKey,
  type DataFetcher,
  createEmailSendError,
  createValidationError,
  isRetryableError,
  makeClerkUserEmailFetcher,
  makeDeliveryRepo,
  makeExtendedNotificationsRepo,
  startNotificationDeliveryRuntime,
  type EmailSenderPort,
  type NotificationDeliveryRuntime,
  type UserEmailFetcher,
} from '../modules/notification-delivery/index.js';
import { makeNotificationsRepo } from '../modules/notifications/index.js';
import {
  makeResendWebhookEmailEventsRepo,
  makeResendWebhookRoutes,
  type ResendEmailWebhookEvent,
} from '../modules/resend-webhooks/index.js';

import type { UserDbClient } from '../infra/database/client.js';
import type { UserDatabase } from '../infra/database/user/types.js';
import type { QueueRedisHealthConfig } from '../infra/queue/redis-health.js';
import type { ClerkWebhookEventVerifiedHandler } from '../modules/clerk-webhooks/index.js';
import type { FastifyInstance } from 'fastify';
import type { Transaction } from 'kysely';
import type { Logger } from 'pino';

const devClientBaseUrl = 'https://dev-chronos.transparenta.eu';
const devApiBaseUrl = 'https://dev-chronos-api.transparenta.eu';
const testOwner = 'chronos-dev-notification-delivery-test';
const devEnvironment = 'chronos_dev';
const digestType = 'anaf_forexebug_digest';
const digestSources = Type.Object({
  sourceNotificationIds: Type.Array(Type.String(), { minItems: 1 }),
  sourceNotificationVersions: Type.Record(
    Type.String(),
    Type.Object({
      notificationType: Type.Literal('newsletter_entity_monthly'),
      hash: Type.String(),
    })
  ),
});
const providerId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SendResponseSchema = Type.Object({ id: Type.String({ pattern: providerId.source }) });

interface DeliveryTarget {
  readonly ownerId: string;
  readonly type:
    typeof TRANSACTIONAL_WELCOME_TYPE | typeof FUNKY_OUTBOX_WELCOME_TYPE | typeof digestType;
  readonly scopeKey?: string;
  readonly key: string;
}

const signupTarget = (ownerId: string): DeliveryTarget => ({
  ownerId,
  type: TRANSACTIONAL_WELCOME_TYPE,
  key: transactionalWelcomeKey(ownerId),
});
const transactionalTarget = signupTarget(testOwner);
const campaignTarget = (ownerId: string): DeliveryTarget => ({
  ownerId,
  type: FUNKY_OUTBOX_WELCOME_TYPE,
  key: campaignWelcomeKey(ownerId),
});

// Only this trigger stamps nativeDigestPeriod. A legacy digest must never be
// picked up by the native queue, even when it shares the user database.
function nativeTarget(
  ownerId: string,
  type: string | undefined,
  metadata: Record<string, unknown> | undefined
): DeliveryTarget | undefined {
  if (type === TRANSACTIONAL_WELCOME_TYPE) return signupTarget(ownerId);
  if (type === FUNKY_OUTBOX_WELCOME_TYPE) return campaignTarget(ownerId);
  const month = metadata?.['nativeDigestPeriod'];
  if (
    type !== digestType ||
    typeof month !== 'string' ||
    parseAnafForexebugDigestScopeKey(month) !== month ||
    !/^user_[A-Za-z0-9]+$/u.test(ownerId)
  )
    return undefined;
  return {
    ownerId,
    type,
    scopeKey: buildAnafForexebugDigestScopeKey(month),
    key: 'digest:anaf_forexebug:' + ownerId + ':' + month,
  };
}

function matchesNative(
  target: DeliveryTarget,
  metadata: Record<string, unknown>,
  scope: string,
  referenceId: string | null
): boolean {
  if (target.type === TRANSACTIONAL_WELCOME_TYPE)
    return metadata['source'] === CHRONOS_SIGNUP_WELCOME_SOURCE;
  if (target.type === FUNKY_OUTBOX_WELCOME_TYPE)
    return metadata[NATIVE_CAMPAIGN_WELCOME_MARKER] === true;
  return (
    referenceId === null &&
    scope === target.scopeKey &&
    metadata['digestType'] === digestType &&
    metadata['nativeDigestPeriod'] === parseAnafForexebugDigestScopeKey(scope)
  );
}

interface SendConfig {
  readonly apiKey: string;
  readonly from: string;
  readonly digest?: { readonly triggerApiKey: string; readonly from: string };
  readonly unsubscribeSecret: string;
  readonly redis: QueueRedisHealthConfig;
  readonly campaign?: ChronosDevCampaignConfig;
  readonly clerkSecretKey?: string;
  readonly clientBaseUrl: string;
  readonly apiBaseUrl: string;
}

export interface ChronosDevEmailConfig {
  readonly signingSecret: string;
  readonly environment?: string;
  readonly send?: SendConfig;
  readonly incoming?: {
    readonly apiKey: string;
    readonly captureAddress: string;
    readonly auditCcRecipients: string[];
  };
}

function httpsOrigin(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && (value === url.origin || value === `${url.origin}/`))
      return url.origin;
  } catch {
    return undefined;
  }
  return undefined;
}

export function loadChronosDevEmailConfig(
  env: NodeJS.ProcessEnv,
  configuredClientBaseUrl: string | undefined,
  redis: QueueRedisHealthConfig | undefined
): ChronosDevEmailConfig | undefined {
  const enabled = env['NOTIFICATION_DELIVERY_ENABLED'];
  if (enabled !== undefined && enabled !== 'false' && enabled !== 'true') {
    throw new Error('NOTIFICATION_DELIVERY_ENABLED must be true or false');
  }
  const signingSecret = env['RESEND_WEBHOOK_SECRET'];
  if (signingSecret === undefined && enabled !== 'true') return undefined;
  const clientBaseUrl = httpsOrigin(configuredClientBaseUrl);
  const rawApiBaseUrl = env['API_BASE_URL'];
  const apiBaseUrl = httpsOrigin(
    rawApiBaseUrl ?? (clientBaseUrl === devClientBaseUrl ? devApiBaseUrl : undefined)
  );
  if (
    clientBaseUrl === undefined ||
    apiBaseUrl === undefined ||
    !/^whsec_[A-Za-z0-9+/=_-]+$/.test(signingSecret ?? '')
  ) {
    throw new Error(
      'Campaign welcome requires HTTPS client and API origins and a Resend signing secret'
    );
  }
  if (signingSecret === undefined) throw new Error('Missing Chronos dev Resend signing secret');
  const environment =
    apiBaseUrl === devApiBaseUrl
      ? devEnvironment
      : sanitizeResendTagValue(new URL(apiBaseUrl).hostname);
  const apiKey = env['RESEND_API_KEY'];
  const captureAddress = env['FUNKY_EMAIL_REPLY_TO_ADDRESS']?.trim().toLowerCase();
  const hasCaptureAddress = captureAddress !== undefined && captureAddress !== '';
  if (hasCaptureAddress && !/^re_[A-Za-z0-9_-]+$/.test(apiKey ?? '')) {
    throw new Error('Funky incoming replies require a Resend API key');
  }
  const webhook = {
    signingSecret,
    ...(environment !== devEnvironment && { environment }),
    ...(hasCaptureAddress &&
      apiKey !== undefined && {
        incoming: {
          apiKey,
          captureAddress,
          auditCcRecipients: env['FUNKY_EMAIL_FROM_ADDRESS_CC']?.split(',') ?? [],
        },
      }),
  };
  if (enabled !== 'true') return webhook;
  const campaignFrom = env['FUNKY_EMAIL_FROM_ADDRESS']?.trim();
  const from =
    campaignFrom !== undefined && campaignFrom !== ''
      ? campaignFrom
      : env['EMAIL_FROM_ADDRESS']?.trim();
  const unsubscribeSecret = env['UNSUBSCRIBE_HMAC_SECRET'];
  if (
    apiKey === undefined ||
    !/^re_[A-Za-z0-9_-]+$/.test(apiKey) ||
    from === undefined ||
    from === '' ||
    unsubscribeSecret === undefined ||
    unsubscribeSecret.length < 32 ||
    redis === undefined
  ) {
    throw new Error(
      'Chronos dev delivery requires Resend sender credentials, unsubscribe signing and Redis TLS'
    );
  }
  const campaign = loadChronosDevCampaignConfig(env);
  if (campaign !== undefined && apiBaseUrl !== devApiBaseUrl)
    throw new Error('Campaign replay is limited to Chronos dev');
  const triggerApiKey = env['NOTIFICATION_TRIGGER_API_KEY']?.trim();
  const digestFrom = env['EMAIL_FROM_ADDRESS']?.trim() ?? '';
  const digestEnabled =
    campaign === undefined &&
    apiBaseUrl !== devApiBaseUrl &&
    triggerApiKey !== undefined &&
    triggerApiKey !== '';
  if (digestEnabled && (triggerApiKey.length < 32 || digestFrom === '')) {
    throw new Error('Monthly digests require a 32-character trigger key and EMAIL_FROM_ADDRESS');
  }
  const clerkSecretKey = env['CLERK_SECRET_KEY']?.trim();
  if (
    campaign === undefined &&
    (clerkSecretKey === undefined || !/^sk_(test|live)_[A-Za-z0-9_-]+$/.test(clerkSecretKey))
  ) {
    throw new Error('Campaign welcome requires the matching Clerk backend key');
  }
  return {
    ...webhook,
    send: {
      apiKey,
      from,
      ...(digestEnabled && { digest: { triggerApiKey, from: digestFrom } }),
      unsubscribeSecret,
      redis,
      clientBaseUrl,
      apiBaseUrl,
      ...(campaign !== undefined && { campaign }),
      ...(clerkSecretKey !== undefined && { clerkSecretKey }),
    },
  };
}

function getTag(event: ResendEmailWebhookEvent, name: string): string | undefined {
  const tags = event.data.tags;
  return Array.isArray(tags) ? tags.find((tag) => tag.name === name)?.value : tags?.[name];
}

export function makeChronosDevDeliveryReceiptHandler(
  db: UserDbClient,
  logger: Logger,
  environment = devEnvironment
) {
  return async (event: ResendEmailWebhookEvent, svixId: string) => {
    const outboxId = getTag(event, 'delivery_id');
    const tag = getTag(event, 'notification_type');
    const campaign = tag === sanitizeResendTagValue(FUNKY_OUTBOX_WELCOME_TYPE);
    const eventRecipient = event.data.to[0];
    if (
      event.type !== 'email.delivered' ||
      getTag(event, 'env') !== environment ||
      (!campaign && tag !== TRANSACTIONAL_WELCOME_TYPE && tag !== digestType) ||
      outboxId === undefined ||
      !providerId.test(outboxId) ||
      !providerId.test(event.data.email_id) ||
      event.data.to.length !== 1 ||
      eventRecipient === undefined ||
      (event.data.cc?.length ?? 0) !== 0 ||
      (event.data.bcc?.length ?? 0) !== 0
    )
      return 'ignored' as const;

    const sentAt = new Date(event.data.created_at);
    if (!Number.isFinite(sentAt.getTime())) throw new Error('Invalid Resend message timestamp');

    try {
      const type = campaign ? FUNKY_OUTBOX_WELCOME_TYPE : tag;
      const candidate = await db
        .selectFrom('notificationsoutbox')
        .select(['user_id', 'metadata', 'scope_key', 'reference_id'])
        .where('id', '=', outboxId)
        .where('notification_type', '=', type)
        .executeTakeFirst();
      if (candidate === undefined) return 'ignored' as const;
      const target = nativeTarget(candidate.user_id, type, candidate.metadata);
      if (target === undefined) return 'ignored' as const;
      if (
        type === digestType &&
        (getTag(event, 'notification_id') !== undefined ||
          getTag(event, 'scope_key') !== hashResendTagValue(candidate.scope_key))
      )
        return 'ignored' as const;
      const native = matchesNative(
        target,
        candidate.metadata,
        candidate.scope_key,
        candidate.reference_id
      );
      const rehearsal =
        type !== digestType &&
        environment === devEnvironment &&
        eventRecipient.toLowerCase() === recipient &&
        (campaign
          ? candidate.metadata[chronosDevCampaignMarker] === true
          : candidate.user_id === testOwner);
      if (!native && !rehearsal) return 'ignored' as const;
      return await db
        .transaction()
        .setIsolationLevel('read committed')
        .execute(async (transaction) => {
          await assertUserDataOwnerCanWrite(transaction, target.ownerId);
          const row = await transaction
            .selectFrom('notificationsoutbox')
            .select([
              'status',
              'resend_email_id',
              'sent_at',
              'metadata',
              'to_email',
              'scope_key',
              'reference_id',
            ])
            .where('id', '=', outboxId)
            .where('delivery_key', '=', target.key)
            .where('user_id', '=', target.ownerId)
            .where('notification_type', '=', target.type)
            .where('attempt_count', '>', 0)
            .forUpdate()
            .executeTakeFirst();
          if (
            row === undefined ||
            row.to_email?.toLowerCase() !== eventRecipient.toLowerCase() ||
            (native && !matchesNative(target, row.metadata, row.scope_key, row.reference_id)) ||
            (!native && campaign && row.metadata[chronosDevCampaignMarker] !== true) ||
            (row.resend_email_id !== null && row.resend_email_id !== event.data.email_id)
          ) {
            return 'ignored' as const;
          }
          if (row.status === 'delivered') return 'processed' as const;
          // A native retry can exhaust its budget after Resend accepted an earlier attempt.
          const failedNativeDelivery = native && row.status === 'failed_permanent';
          if (
            !failedNativeDelivery &&
            !['sending', 'sent', 'failed_transient', 'webhook_timeout'].includes(row.status)
          ) {
            return 'ignored' as const;
          }
          await transaction
            .updateTable('notificationsoutbox')
            .set({
              status: 'delivered',
              resend_email_id: event.data.email_id,
              sent_at: row.sent_at ?? sentAt,
            })
            .where('id', '=', outboxId)
            .executeTakeFirst();
          logger.info(
            { outboxId, svixId, emailId: event.data.email_id },
            'Chronos dev Resend delivery confirmed'
          );
          return 'processed' as const;
        });
    } catch (error) {
      if (error instanceof UserDataOwnerDeletedError) return 'ignored' as const;
      throw error;
    }
  };
}

export function makeChronosDevTestSender(
  db: UserDbClient,
  pinnedOutboxId: string | undefined,
  config: Pick<SendConfig, 'apiKey' | 'from'> & {
    digestFrom?: string;
    logger: Logger;
    verifiedEmail?: Pick<UserEmailFetcher, 'getEmail'>;
  },
  sendRequest = fetch,
  pinnedTarget = transactionalTarget
): EmailSenderPort {
  const verifiedEmail = config.verifiedEmail;
  if (pinnedOutboxId === undefined && verifiedEmail === undefined) {
    throw new Error('Native welcome sender requires a verified primary email lookup');
  }
  return {
    async send(params) {
      const native = pinnedOutboxId === undefined;
      if (params.userId === undefined || (native && !/^user_[A-Za-z0-9]+$/.test(params.userId))) {
        return err(createValidationError('Missing valid notification owner'));
      }
      const target = native
        ? nativeTarget(params.userId, params.notificationType, params.metadata)
        : pinnedTarget;
      const outboxId = pinnedOutboxId ?? params.idempotencyKey;
      const to = params.to;
      if (
        target === undefined ||
        (target.type === digestType &&
          (!native || config.digestFrom === undefined || params.referenceId !== null)) ||
        !providerId.test(outboxId) ||
        !/^[^\s@]+@[^\s@]+$/.test(to) ||
        (!native && to !== recipient) ||
        params.userId !== target.ownerId ||
        params.notificationType !== target.type ||
        params.idempotencyKey !== outboxId
      )
        return err(createValidationError('Email is outside the active notification scope'));

      const lockDelivery = async (transaction: Transaction<UserDatabase>) => {
        await assertUserDataOwnerCanWrite(transaction, target.ownerId);
        return transaction
          .selectFrom('notificationsoutbox')
          .select([
            'resend_email_id',
            'status',
            'metadata',
            'reference_id',
            'to_email',
            'scope_key',
          ])
          .where('id', '=', outboxId)
          .where('user_id', '=', target.ownerId)
          .where('delivery_key', '=', target.key)
          .where('notification_type', '=', target.type)
          .forUpdate()
          .executeTakeFirst();
      };
      try {
        if (native) {
          const result = await db
            .transaction()
            .setIsolationLevel('read committed')
            .execute(async (transaction) => {
              const row = await lockDelivery(transaction);
              if (
                row === undefined ||
                !matchesNative(target, row.metadata, row.scope_key, row.reference_id)
              )
                return 'rejected';
              if (row.to_email !== null) {
                if (row.to_email !== to) return 'rejected';
                if (row.resend_email_id !== null) return 'accepted';
                return row.status === 'sending' ? 'recheck' : 'rejected';
              }
              if (row.status !== 'sending' || row.resend_email_id !== null) return 'rejected';
              // Commit the address before any provider request, including across process death.
              await transaction
                .updateTable('notificationsoutbox')
                .set({ to_email: to })
                .where('id', '=', outboxId)
                .execute();
              return 'pinned';
            });
          if (result === 'rejected')
            return err(createValidationError('Email does not match the delivery recipient'));
          if (result === 'recheck' && verifiedEmail !== undefined) {
            const current = await verifiedEmail.getEmail(target.ownerId);
            if (current.isErr() && isRetryableError(current.error)) return err(current.error);
            if (current.isErr() || current.value !== to) {
              // Keep the original recipient and accept a late signed receipt for an earlier attempt.
              await db
                .transaction()
                .setIsolationLevel('read committed')
                .execute(async (transaction) => {
                  const row = await lockDelivery(transaction);
                  if (row?.status !== 'sending' || row.resend_email_id !== null) return;
                  await transaction
                    .updateTable('notificationsoutbox')
                    .set({
                      status: 'webhook_timeout',
                      last_error: 'Verified primary email could not be confirmed for retry',
                    })
                    .where('id', '=', outboxId)
                    .executeTakeFirst();
                });
              return current.isErr()
                ? err(current.error)
                : err(
                    createValidationError(
                      'Verified primary email changed; delivery held for reconciliation'
                    )
                  );
            }
          }
        }
        return await db
          .transaction()
          .setIsolationLevel('read committed')
          .execute(async (transaction) => {
            const row = await lockDelivery(transaction);
            if (
              (native &&
                (row === undefined ||
                  !matchesNative(target, row.metadata, row.scope_key, row.reference_id))) ||
              (!native &&
                target.type === FUNKY_OUTBOX_WELCOME_TYPE &&
                row?.metadata[chronosDevCampaignMarker] !== true)
            ) {
              return err(
                createValidationError('Delivery is outside the active notification scope')
              );
            }
            if (row?.to_email !== to) {
              return err(createValidationError('Email does not match the delivery recipient'));
            }
            if (row.resend_email_id !== null) return ok({ emailId: row.resend_email_id });
            if (row.status !== 'sending')
              return err(createValidationError('Test delivery is no longer sendable'));

            if (target.type === digestType) {
              // Clerk lookup happens after the worker's eligibility check. Recheck
              // under the same owner lock used by opt-out, edits and deletion.
              if (!Value.Check(digestSources, row.metadata)) {
                return err(createValidationError('Invalid monthly subscription snapshot'));
              }
              const { sourceNotificationIds: ids, sourceNotificationVersions: versions } =
                row.metadata;
              const unsubscribed = await makeExtendedNotificationsRepo({
                db: transaction,
                logger: config.logger,
              }).isUserGloballyUnsubscribed(target.ownerId);
              if (unsubscribed.isErr()) return err(unsubscribed.error);
              const current = await transaction
                .selectFrom('notifications')
                .select(['id', 'hash'])
                .where('user_id', '=', target.ownerId)
                .where('is_active', '=', true)
                .where('notification_type', '=', 'newsletter_entity_monthly')
                .where('id', 'in', ids)
                .execute();
              if (
                unsubscribed.value ||
                current.length !== ids.length ||
                current.some((source) => versions[source.id]?.hash !== source.hash)
              ) {
                // Retry from the worker so it can suppress or recompose the bundle.
                return err(createEmailSendError('Monthly subscriptions changed before send', true));
              }
            }
            if (target.type === FUNKY_OUTBOX_WELCOME_TYPE) {
              const cui = row.metadata['entityCui'];
              if (typeof cui !== 'string')
                return err(createValidationError('Missing campaign welcome entity'));
              const notifications = makeNotificationsRepo({
                db: transaction,
                logger: config.logger,
              });
              const global = await notifications.findByUserTypeAndEntity(
                target.ownerId,
                'funky:notification:global',
                null
              );
              const entity = await notifications.findByUserTypeAndEntity(
                target.ownerId,
                'funky:notification:entity_updates',
                cui
              );
              const unsubscribed = await makeExtendedNotificationsRepo({
                db: transaction,
                logger: config.logger,
              }).isUserGloballyUnsubscribed(target.ownerId);
              if (global.isErr() || entity.isErr() || unsubscribed.isErr()) {
                return err(
                  createEmailSendError(
                    'Campaign notification preferences could not be verified',
                    true
                  )
                );
              }
              if (
                unsubscribed.value ||
                global.value?.isActive !== true ||
                global.value.id !== row.reference_id ||
                entity.value?.isActive !== true
              ) {
                return err(
                  createValidationError(
                    'Campaign notification preferences no longer permit delivery'
                  )
                );
              }
            }

            const response = await sendRequest('https://api.resend.com/emails', {
              method: 'POST',
              redirect: 'error',
              signal: AbortSignal.timeout(8000),
              headers: {
                Authorization: `Bearer ${config.apiKey}`,
                'Content-Type': 'application/json',
                'Idempotency-Key': outboxId,
              },
              body: JSON.stringify({
                from: target.type === digestType ? config.digestFrom : config.from,
                to: [to],
                subject: params.subject,
                html: params.html,
                text: params.text,
                tags: params.tags,
                headers: {
                  'List-Unsubscribe': `<${params.unsubscribeUrl}>`,
                  'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
                },
              }),
            }).catch(() => undefined);
            if (response === undefined) {
              return err(createEmailSendError('Resend send outcome could not be confirmed', true));
            }
            if (!response.ok) {
              return err(
                createEmailSendError(
                  `Resend returned HTTP ${String(response.status)}`,
                  response.status === 429 || response.status >= 500
                )
              );
            }
            const body: unknown = await response.json().catch(() => undefined);
            if (!Value.Check(SendResponseSchema, body)) {
              return err(
                createEmailSendError('Resend response did not identify the message', true)
              );
            }
            await transaction
              .updateTable('notificationsoutbox')
              .set({
                resend_email_id: body.id,
                ...(native && { status: 'sent', sent_at: new Date() }),
              })
              .where('id', '=', outboxId)
              .executeTakeFirst();
            return ok({ emailId: body.id });
          });
      } catch (error) {
        if (error instanceof UserDataOwnerDeletedError) {
          return err(createValidationError('The test delivery owner was deleted'));
        }
        return err(createEmailSendError('Chronos dev send outcome could not be confirmed', true));
      }
    },
  };
}

interface ChronosDevNotificationDelivery {
  readonly campaignWelcome: ChronosDevCampaignWelcome;
  readonly onUserCreated?: ClerkWebhookEventVerifiedHandler;
}

export async function registerChronosDevNotificationDelivery(
  app: FastifyInstance,
  db: UserDbClient,
  config: ChronosDevEmailConfig,
  entityRepo?: Parameters<typeof makeChronosDevCampaignWelcomeCapture>[0]['entityRepo'] & {
    fetchNewsletterData?: DataFetcher['fetchNewsletterData'];
  }
): Promise<ChronosDevNotificationDelivery | undefined> {
  const logger = app.log as Logger;
  let delivery: ChronosDevNotificationDelivery | undefined;
  await app.register(async (scope) => {
    const onVerifiedEvent = makeChronosDevDeliveryReceiptHandler(db, logger, config.environment);
    const webhookVerifier = makeWebhookVerifier({ webhookSecret: config.signingSecret, logger });
    const incoming = config.incoming;
    if (incoming === undefined) {
      await scope.register(makeResendWebhookRoutes({ webhookVerifier, onVerifiedEvent, logger }));
    } else {
      const privateLogger = logger.child({}, { level: 'silent' });
      const emailEventsRepo = makeResendWebhookEmailEventsRepo({ db, logger: privateLogger });
      await scope.register(
        makeResendWebhookRoutes({
          webhookVerifier,
          emailEventsRepo,
          onVerifiedEvent,
          shouldPersistEvent: (event) =>
            event.type === 'email.received' &&
            [...event.data.to, ...(event.data.cc ?? []), ...(event.data.bcc ?? [])].some(
              (address) => address.trim().toLowerCase() === incoming.captureAddress
            ),
          sideEffect: makeInstitutionCorrespondenceResendSideEffect({
            repo: makeInstitutionCorrespondenceRepo({ db, logger: privateLogger }),
            officialEmailLookup: { findEntitiesByOfficialEmails: () => Promise.resolve(ok([])) },
            selfSendContextLookup: { findByInteractionKey: () => Promise.resolve(ok(null)) },
            findSentThreadCandidates: makeSentThreadCandidateLookup(db),
            emailEventsRepo,
            receivedEmailFetcher: makeReceivedEmailFetcher({
              apiKey: incoming.apiKey,
              fromAddress: incoming.captureAddress,
              logger: privateLogger,
            }),
            captureAddress: incoming.captureAddress,
            auditCcRecipients: incoming.auditCcRecipients,
            logger: privateLogger,
          }),
          logger,
        })
      );
    }
    const send = config.send;
    if (send === undefined) return;
    if (entityRepo === undefined)
      throw new Error('Campaign welcome requires a native entity reader');
    const environment = config.environment ?? devEnvironment;
    const rehearsal = send.campaign;
    if (rehearsal === undefined) {
      if (send.digest !== undefined && entityRepo.fetchNewsletterData === undefined)
        throw new Error('Missing monthly budget reader');
      const runtime = await startScopedDelivery(
        db,
        logger,
        send,
        environment,
        entityRepo.fetchNewsletterData
      );
      scope.addHook('onClose', () => runtime.stop());
      if (send.digest !== undefined) {
        const outbox = makeDeliveryRepo({ db, logger });
        await scope.register(
          makeAnafForexebugDigestTriggerRoutes({
            nativeEntityOnly: true,
            notificationsRepo: makeExtendedNotificationsRepo({ db, logger }),
            deliveryRepo: {
              findByDeliveryKey: (key) => outbox.findByDeliveryKey(key),
              async create(input) {
                if (!/^user_[A-Za-z0-9]+$/u.test(input.userId)) return ok(null);
                try {
                  return await db
                    .transaction()
                    .setIsolationLevel('read committed')
                    .execute(async (transaction) => {
                      await assertUserDataOwnerCanWrite(transaction, input.userId);
                      return makeDeliveryRepo({ db: transaction, logger }).create(input);
                    });
                } catch (error) {
                  if (error instanceof UserDataOwnerDeletedError) return ok(null);
                  return err(createDatabaseError('Unable to create monthly digest'));
                }
              },
            },
            composeJobScheduler: runtime.composeJobScheduler,
            triggerApiKey: send.digest.triggerApiKey,
            logger,
          }),
          { prefix: '/api/v1/admin/notifications' }
        );
      }
      delivery = {
        campaignWelcome: {
          capture: (transaction, userId, events) =>
            makeChronosDevCampaignWelcomeCapture({
              ownerId: userId,
              entityRepo,
              logger,
              sendToVerifiedPrimary: true,
            }).capture(transaction, userId, events),
          async dispatch(job) {
            const queued = await runtime.composeJobScheduler.enqueue(job);
            if (queued.isErr()) throw new Error('Unable to enqueue campaign welcome');
          },
        },
        onUserCreated: makeChronosSignupWelcomeHandler({
          db,
          logger,
          composeJobScheduler: runtime.composeJobScheduler,
        }),
      };
      return;
    }

    let running: { outboxId: string; runtime: Promise<NotificationDeliveryRuntime> } | undefined;
    scope.addHook('onClose', async () => {
      if (running !== undefined) await (await running.runtime).stop();
    });
    const target = campaignTarget(rehearsal.ownerId);
    const dispatch: ChronosDevCampaignWelcome['dispatch'] = async (job) => {
      if (running !== undefined && running.outboxId !== job.outboxId) {
        throw new Error('Chronos dev mail runtime is already scoped to a different outbox');
      }
      running ??= {
        outboxId: job.outboxId,
        runtime: startScopedDelivery(
          db,
          logger,
          send,
          environment,
          undefined,
          target,
          job.outboxId
        ).catch((error: unknown) => {
          running = undefined;
          throw error;
        }),
      };
      const runtime = await running.runtime;
      const queued = await runtime.composeJobScheduler.enqueue(job);
      if (queued.isErr()) throw new Error('Unable to enqueue Chronos dev test delivery');
    };

    const capture = makeChronosDevCampaignWelcomeCapture({
      ownerId: rehearsal.ownerId,
      entityRepo,
      logger,
    });
    delivery = { campaignWelcome: { capture: (...args) => capture.capture(...args), dispatch } };
    if (rehearsal.replay !== undefined) {
      const job = await capture.replay(db, rehearsal.replay);
      if (job === undefined) logger.info('Saved campaign event has no eligible pending welcome');
      else await dispatch(job);
    }
  });
  return delivery;
}

async function startScopedDelivery(
  db: UserDbClient,
  logger: Logger,
  send: SendConfig,
  environment: string,
  fetchNewsletterData?: DataFetcher['fetchNewsletterData'],
  target?: DeliveryTarget,
  outboxId?: string
) {
  const rehearsal = outboxId !== undefined;
  const deliveryRepo = makeDeliveryRepo({
    db,
    logger,
    ...(!rehearsal && { recoverNativeWelcomesOnly: true }),
    ...(send.digest !== undefined && { recoverNativeAnafForexebugDigests: true }),
  });
  const allowOutbox = async (id: string): Promise<boolean> => {
    const result = await deliveryRepo.findById(id);
    if (result.isErr()) throw new Error('Unable to check notification delivery scope');
    const delivery = result.value;
    if (delivery === null) return false;
    if (delivery.notificationType === digestType && send.digest === undefined) return false;
    const target = nativeTarget(delivery.userId, delivery.notificationType, delivery.metadata);
    return (
      target?.key === delivery.deliveryKey &&
      matchesNative(target, delivery.metadata, delivery.scopeKey, delivery.referenceId)
    );
  };
  const userEmailFetcher = rehearsal
    ? {
        getEmail: () => Promise.resolve(ok(null)),
        getEmailsByUserIds: () => Promise.resolve(ok(new Map())),
      }
    : makeClerkUserEmailFetcher({
        secretKey: send.clerkSecretKey ?? '',
        logger,
        positiveCacheTtlMs: 0,
        negativeCacheTtlMs: 0,
      });
  return startNotificationDeliveryRuntime({
    redisUrl: send.redis.url,
    ...(send.redis.username === undefined ? {} : { redisUsername: send.redis.username }),
    redisPassword: send.redis.password,
    redisTls: {
      ca: readFileSync(send.redis.caFile),
      rejectUnauthorized: true,
      servername: new URL(send.redis.url).hostname,
    },
    bullmqPrefix: rehearsal
      ? 'chronos-dev-campaign-welcome'
      : `native-campaign-welcome:${environment}`,
    ...(outboxId === undefined ? { allowOutbox } : { onlyOutboxId: outboxId }),
    logger,
    concurrency: 1,
    intervalMinutes: 5,
    thresholdMinutes: 10,
    workerDeps: {
      deliveryRepo,
      notificationsRepo: makeExtendedNotificationsRepo({ db, logger }),
      emailSender: makeChronosDevTestSender(
        db,
        outboxId,
        {
          apiKey: send.apiKey,
          from: send.from,
          logger,
          ...(send.digest !== undefined && { digestFrom: send.digest.from }),
          ...(!rehearsal && { verifiedEmail: userEmailFetcher }),
        },
        fetch,
        target
      ),
      emailRenderer: makeEmailRenderer({ logger }),
      tokenSigner: makeUnsubscribeTokenSigner(send.unsubscribeSecret),
      userEmailFetcher,
      dataFetcher: {
        fetchNewsletterData:
          fetchNewsletterData ??
          (() => Promise.resolve(err(createValidationError('Newsletter delivery is unavailable')))),
        fetchAlertData: () =>
          Promise.resolve(err(createValidationError('Alert delivery is unavailable'))),
      },
      apiBaseUrl: send.apiBaseUrl,
      platformBaseUrl: send.clientBaseUrl,
      environment,
      maxSendRps: 1,
    },
  });
}
