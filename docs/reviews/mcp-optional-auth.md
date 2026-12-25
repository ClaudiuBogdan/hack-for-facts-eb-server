# Optional MCP sign-in on dev

A user can check whether their MCP client has a valid Transparenta.eu OAuth access token.
No existing tool asks for a new permission. The API does not associate calls with accounts,
spend credits, or change paging, privacy, rate limits, widgets or in-process agent access.

## Setup

1. Use the Clerk **Development** instance that signs the dev site's sessions. Review existing OAuth
   clients before changing instance settings. Register the exact external URL
   `https://dev-api.transparenta.eu/api/v1/mcp` in **Agents → MCP servers**. Include audience,
   require S256 PKCE, use JWT access tokens and keep consent enabled. Allow only reviewed clients.
   Request `profile`. No email, organization or custom metadata scope is needed. Leave DCR off.
2. On the standalone dev API, set `TRANSPARENTA_MCP_OAUTH_RESOURCE` to that exact URL.
   Use the existing Clerk issuer and public verification key. No new secret is needed.
   The embedded entrypoint ignores the switch. Phoenix dev overrides its deployment through
   the Argo application patch. Check the live image digest and the effective resource URL.
3. Confirm `GET /.well-known/oauth-protected-resource/api/v1/mcp` is reachable from the host,
   returns HTTP 200 JSON and identifies the expected issuer and exact resource. Check the
   issuer's authorization server metadata. A gateway HTML response blocks discovery even
   if a port-forward to the pod works. Never pass a gateway credential to a model.
4. Confirm the full pre-existing catalog and a public first page still work anonymously.
   Explicitly call `check_mcp_connection` to test sign-in. A host may also offer Connect
   during setup. The only new tool takes no arguments and returns `{"connected":true}`
   after verification. It never echoes user details. The server challenges this operation
   alone with HTTP 401, or 403 for insufficient scope, plus a Bearer challenge in the
   response header and Apps SDK tool error. Check actual host handling of non-2xx bodies.

## Acceptance checks

Run `pnpm exec vitest run tests/integration/mcp-oauth.test.ts tests/integration/shared/mcp-sdk-client.test.ts tests/unit/infra/redesign-env.test.ts tests/unit/auth/configured-jwt-provider.test.ts`.
The SDK test uses a local signing key, synthetic consent and a simulated issuer.
The app and discovery route are real. This does not establish that a hosted client connected.

For ChatGPT, Claude and a custom MCP client separately, record anonymous discovery, public call,
consent UI, successful retry with a real dev token, refresh, disconnect and return to anonymous use.
Keep the authorization code, verifier, tokens, cookies and subject out of traces. Never put them
in tool arguments. A client without sign-in support must still work for existing public calls.

Only a signed RS256 access JWT for this issuer and audience with an expiry, user, client ID
and `profile` scope qualifies. Clerk can use `scp` or `scope`. A website session cannot
pass the connection check. A linked client cannot use its OAuth token as a browser session
or unlock later pages. The dev dashboard warns that issued JWTs can remain valid for 24 hours
after disconnection. Reassess immediate revocation before granting any protected capability.

## Rollback

Remove only the MCP resource variable and verify the extra tool and metadata are absent.
Keep the existing Clerk session settings and the shadow flag. To undo the provider pilot,
remove only its test registrations and dev resource after checking for other clients.
Initial OAuth settings were opaque tokens, audience off, PKCE enforcement off, CIMD and DCR
off and refresh grace off. Review dependencies before restoring any shared instance settings.

[Clerk MCP setup](https://clerk.com/docs/expressjs/guides/ai/mcp/build-mcp-server) ·
[Clerk verification](https://clerk.com/docs/guides/configure/auth-strategies/oauth/verify-oauth-tokens) ·
[OpenAI authentication](https://developers.openai.com/plugins/build/auth) ·
[Claude authentication](https://claude.com/docs/connectors/building/authentication)
