/**
 * Redesign server entrypoint (foundation §10).
 *
 * Boots the kernel-only Fastify app and listens on PORT. Does NOT load the
 * legacy modules or require legacy envs. Run via:
 *   tsx watch --env-file=.claude/redesign-prod.env src/redesign-api.ts
 */

import { buildRedesignApp } from './app/build-redesign-app.js';
import { loadChronosDevEmailConfig } from './app/chronos-dev-notification-delivery.js';
import { loadRedesignConfig } from './infra/config/redesign-env.js';
import { makeUserDataClient } from './infra/database/user-client.js';
import { clerkCookieScope, makeConfiguredJWTProvider } from './modules/auth/index.js';

const main = async (): Promise<void> => {
  const config = loadRedesignConfig(process.env);
  const email = loadChronosDevEmailConfig(
    process.env,
    config.kernel.clientBaseUrl,
    config.queueRedis
  );
  if (email !== undefined && config.userData === undefined)
    throw new Error('Chronos dev notification delivery requires the user database');
  const authProvider =
    config.auth === undefined ? undefined : await makeConfiguredJWTProvider(config.auth);

  const authCookieScope =
    config.auth === undefined
      ? undefined
      : clerkCookieScope(config.auth.issuer, config.auth.publishableKey);

  const auth = config.auth;
  const authDocument =
    auth?.publishableKey !== undefined &&
    auth.secretKey !== undefined &&
    auth.relayKey !== undefined
      ? {
          ...auth,
          publishableKey: auth.publishableKey,
          secretKey: auth.secretKey,
          relayKey: auth.relayKey,
        }
      : undefined;

  const userDb = config.userData === undefined ? undefined : makeUserDataClient(config.userData);
  const { app, kernel } = await buildRedesignApp({
    kernelConfig: config.kernel,
    ...(config.queueRedis !== undefined && { queueRedis: config.queueRedis }),
    reportedExecutionSummaries: config.reportedExecutionSummaries,
    ...(userDb !== undefined &&
      config.userData !== undefined && {
        userData: {
          db: userDb,
          signingSecret: config.userData.webhookSigningSecret,
          ...(email !== undefined && { email }),
          ...(config.userData.unsubscribeHmacSecret === undefined
            ? {}
            : { unsubscribeHmacSecret: config.userData.unsubscribeHmacSecret }),
          ...(config.userData.clerkSecretKey === undefined
            ? {}
            : { clerkSecretKey: config.userData.clerkSecretKey }),
        },
      }),
    ...(authProvider !== undefined && { authProvider }),
    ...(authCookieScope !== undefined && { authCookieScope }),
    ...(authDocument !== undefined && { authDocument }),
    logLevel: config.logLevel,
    corsAllowedOrigins: config.corsAllowedOrigins,
    trustProxy: config.trustProxy,
    procurement: config.procurement,
    ngoRegistryEnabled: config.ngoRegistryEnabled ?? false,
    publicEnterprisesEnabled: config.publicEnterprisesEnabled ?? false,
    electionsEnabled: config.electionsEnabled ?? false,
    pagingAuthEnforced: config.pagingAuthEnforced,
    ...(config.legalSearch !== undefined && { legalSearch: config.legalSearch }),
    ...(config.legalSource !== undefined && { legalSource: config.legalSource }),
    ...(config.companiesAnalytics !== undefined && {
      companiesAnalytics: config.companiesAnalytics,
    }),
    ...(config.kernel.clientBaseUrl !== undefined && {
      clientBaseUrl: config.kernel.clientBaseUrl,
    }),
  }).catch(async (error: unknown) => {
    await userDb?.destroy();
    throw error;
  });

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, 'shutting down redesign server');
    try {
      await app.close();
      process.exit(0);
    } catch (error) {
      app.log.error({ err: error }, 'error during shutdown');
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  try {
    const address = await app.listen({ port: config.port, host: config.host });
    const cap = kernel.searchCapabilities.engines;
    app.log.info(
      { address, meili: cap.meili, opensearch: cap.opensearch },
      'redesign server listening'
    );
  } catch (error) {
    app.log.fatal({ err: error }, 'failed to start redesign server');
    await app.close().catch(() => undefined);
    process.exit(1);
  }
};

await main().catch((error: unknown) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
