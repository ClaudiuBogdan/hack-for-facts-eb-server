/**
 * The API's usage signals: search yes, AI answers yes, training no (the policy the web client
 * states for the site).
 *
 * Every response carries two headers:
 *  - `Content-Signal` (Content Signals, draft-romm-aipref-contentsignals);
 *  - `tdm-reservation` (TDM Reservation Protocol, a W3C Community Group report), which the host
 *    also states in `/.well-known/tdmrep.json`.
 *
 * The app serves no `/robots.txt`: the host's is managed at the edge, and a second one from here
 * would add a group that contradicts it.
 *
 * One request hook sets the headers, first in line at the root of each app, on the underlying
 * response and not on the reply. So they are also on what never passes the reply: a route that
 * takes the response over (the streamed ones), and an answer given by a later request hook (a
 * preflight, a refusal). A URL the router cannot decode is answered outside every hook; that
 * handler is wrapped below.
 */

import { cnpSafeFrameworkErrors } from './cnp-mask.js';

import type { FastifyInstance } from 'fastify';

export const CONTENT_SIGNAL = 'search=yes, ai-input=yes, ai-train=no';
export const TDM_RESERVATION = '1';

/** One rule for every path of the host. */
export const TDMREP_JSON = JSON.stringify([{ location: '/', 'tdm-reservation': 1 }]);

const REGISTERED = 'usageSignalsRegistered';

const setUsageSignals = (response: {
  setHeader: (name: string, value: string) => unknown;
}): void => {
  response.setHeader('content-signal', CONTENT_SIGNAL);
  response.setHeader('tdm-reservation', TDM_RESERVATION);
};

/** Fastify's `frameworkErrors` handler of both apps: the existing one, with the signals. */
export const usageSignalFrameworkErrors: typeof cnpSafeFrameworkErrors = (
  error,
  request,
  reply
) => {
  setUsageSignals(reply.raw);
  cnpSafeFrameworkErrors(error, request, reply);
};

/**
 * Adds the signals to `app`, once per process tree. Call it before every other hook, plugin and
 * route: a request hook added earlier could answer without them.
 */
export const registerUsageSignals = (app: FastifyInstance): void => {
  if (app.hasDecorator(REGISTERED)) return;
  app.decorate(REGISTERED, true);

  app.addHook('onRequest', (_request, reply, done) => {
    setUsageSignals(reply.raw);
    done();
  });

  app.get('/.well-known/tdmrep.json', (_request, reply) =>
    reply.type('application/json; charset=utf-8').send(TDMREP_JSON)
  );
};
