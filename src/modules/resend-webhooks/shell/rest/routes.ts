import { Value } from '@sinclair/typebox/value';
import { fromThrowable } from 'neverthrow';

import {
  ResendEmailEventTypeSchema,
  type ResendEmailWebhookEvent,
  type StoredResendEmailEvent,
} from '../../core/types.js';
import { parseResendEmailWebhookEvent } from '../../core/usecases/parse-resend-email-webhook-event.js';

import type {
  ResendWebhookEmailEventsRepository,
  ResendWebhookSideEffect,
  SvixHeaders,
  WebhookVerifier,
} from '../../core/ports.js';
import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import type { Logger } from 'pino';

interface RequestWithRawBody extends FastifyRequest {
  rawBody?: string;
}

const getPayloadType = (payload: unknown): string | null => {
  if (payload === null || typeof payload !== 'object') {
    return null;
  }

  const candidateType = (payload as Record<string, unknown>)['type'];
  return typeof candidateType === 'string' ? candidateType : null;
};

const isSupportedPayloadType = (payloadType: string | null): boolean =>
  payloadType !== null && Value.Check(ResendEmailEventTypeSchema, payloadType);

export type ResendWebhookRoutesDeps = {
  webhookVerifier: WebhookVerifier;
  logger: Logger;
} & (
  | {
      emailEventsRepo: ResendWebhookEmailEventsRepository;
      sideEffect?: ResendWebhookSideEffect;
      onVerifiedEvent?: (
        event: ResendEmailWebhookEvent,
        svixId: string
      ) => Promise<'processed' | 'ignored'>;
      shouldPersistEvent?: (event: ResendEmailWebhookEvent) => boolean;
    }
  | {
      emailEventsRepo?: never;
      sideEffect?: never;
      shouldPersistEvent?: never;
      onVerifiedEvent: (
        event: ResendEmailWebhookEvent,
        svixId: string
      ) => Promise<'processed' | 'ignored'>;
    }
);

export const makeResendWebhookRoutes = (deps: ResendWebhookRoutesDeps): FastifyPluginAsync => {
  const {
    webhookVerifier,
    emailEventsRepo,
    logger,
    sideEffect,
    onVerifiedEvent,
    shouldPersistEvent,
  } = deps;
  const log = logger.child({ routes: 'resend-webhooks' });

  const runSideEffect = async (
    event: ResendEmailWebhookEvent,
    storedEvent: StoredResendEmailEvent,
    svixId: string
  ): Promise<boolean> => {
    if (sideEffect === undefined) {
      return true;
    }

    try {
      await sideEffect.handle({
        event,
        storedEvent,
      });
      return true;
    } catch {
      log.error({ svixId }, 'Resend webhook side effect failed');
      return false;
    }
  };

  return async (fastify) => {
    fastify.addContentTypeParser(
      'application/json',
      { parseAs: 'string' },
      (request: FastifyRequest, body: string, done) => {
        (request as RequestWithRawBody).rawBody = body;
        // SECURITY: Use plain JSON parsing instead of the custom cache
        // deserializer which has revivers that convert {__decimal__: "..."} and
        // {__date__: "..."} markers into Decimal/Date objects. Webhook payloads
        // should not trigger custom type coercion.
        const safeJsonParse = fromThrowable(JSON.parse);
        const parsed = safeJsonParse(body);
        if (parsed.isErr()) {
          done(new Error('Invalid JSON in webhook body'), undefined);
          return;
        }
        done(null, parsed.value);
      }
    );

    fastify.post(
      '/api/v1/webhooks/resend',
      async (request: RequestWithRawBody, reply: FastifyReply) => {
        const svixId = request.headers['svix-id'] as string | undefined;
        const svixTimestamp = request.headers['svix-timestamp'] as string | undefined;
        const svixSignature = request.headers['svix-signature'] as string | undefined;

        if (svixId === undefined || svixTimestamp === undefined || svixSignature === undefined) {
          return reply.status(400).send({ error: 'Missing svix headers' });
        }

        if (request.rawBody === undefined) {
          log.error({ svixId }, 'Raw body unavailable for webhook verification');
          return reply.status(500).send({ error: 'Internal server error' });
        }

        const headers: SvixHeaders = {
          svixId,
          svixTimestamp,
          svixSignature,
        };

        const verifyResult = await webhookVerifier.verify(request.rawBody, headers);
        if (verifyResult.isErr()) {
          log.warn({ svixId, error: verifyResult.error }, 'Resend webhook verification failed');
          return reply.status(401).send({ error: 'Invalid signature' });
        }

        const parsedEvent = parseResendEmailWebhookEvent(verifyResult.value);
        if (parsedEvent.isErr()) {
          const eventType = getPayloadType(verifyResult.value);

          if (!isSupportedPayloadType(eventType)) {
            log.info(
              {
                svixId,
                eventType,
                error: parsedEvent.error,
              },
              'Ignoring unsupported resend webhook payload'
            );
            return reply.status(200).send({ status: 'ignored' });
          }

          log.error(
            {
              svixId,
              eventType,
              error: parsedEvent.error,
            },
            'Failed to parse supported resend webhook payload'
          );
          return reply.status(500).send({ error: 'Internal server error' });
        }

        const event: ResendEmailWebhookEvent = parsedEvent.value;
        if (onVerifiedEvent !== undefined && shouldPersistEvent?.(event) !== true) {
          try {
            const status = await onVerifiedEvent(event, svixId);
            return await reply.status(200).send({ status });
          } catch {
            log.error({ svixId }, 'Failed to reconcile verified Resend event');
            return reply.status(500).send({ error: 'Internal server error' });
          }
        }

        if (emailEventsRepo === undefined) {
          return reply.status(500).send({ error: 'Internal server error' });
        }
        const insertResult = await emailEventsRepo.insert({ svixId, event });

        if (insertResult.isErr()) {
          if (insertResult.error.type === 'DuplicateResendWebhookEvent') {
            const existingResult = await emailEventsRepo.findBySvixId(svixId);
            if (existingResult.isErr()) {
              log.error(
                { svixId, errorType: existingResult.error.type },
                'Failed to load duplicate resend webhook event'
              );
              return reply.status(500).send({ error: 'Internal server error' });
            }

            if (existingResult.value === null) {
              log.error({ svixId }, 'Duplicate resend webhook event missing stored row');
              return reply.status(500).send({ error: 'Internal server error' });
            }

            const replayed = await runSideEffect(event, existingResult.value, svixId);
            if (!replayed) {
              return reply.status(500).send({ error: 'Internal server error' });
            }

            return reply.status(200).send({ status: 'already_processed' });
          }

          log.error(
            { svixId, errorType: insertResult.error.type },
            'Failed to persist resend webhook event'
          );
          return reply.status(500).send({ error: 'Internal server error' });
        }

        const processed = await runSideEffect(event, insertResult.value, svixId);
        if (!processed) {
          return reply.status(500).send({ error: 'Internal server error' });
        }

        return reply.status(200).send({ status: 'processed' });
      }
    );
  };
};
