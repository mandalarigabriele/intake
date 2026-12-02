import { createHash } from "node:crypto";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import type { OAuthStore } from "../db/oauthStore.js";

export interface OAuthRoutesOptions {
  /** Public address of the app (PUBLIC_BASE_URL), used in the metadata and the redirects. */
  baseUrl: string;
  store: OAuthStore;
  /** Whether the request carries the owner's Google session (the one-time approval of a client). */
  isOwner: (request: FastifyRequest) => boolean;
}

/** Redirect addresses a client may register: https, or a local address for tools running on this machine. */
const allowedRedirect = (value: string): boolean => {
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  } catch {
    return false;
  }
};

/** PKCE (RFC 7636, S256): the code verifier must hash to the challenge sent with the authorization request. */
const pkceMatches = (verifier: string, challenge: string): boolean =>
  createHash("sha256").update(verifier).digest("base64url") === challenge;

/**
 * The OAuth endpoints Claude uses to connect to /mcp: metadata, dynamic client registration, authorization (approved
 * by the owner's Google sign-in) and token exchange with PKCE. Written against the MCP authorization specification.
 */
export const oauthRoutes: FastifyPluginAsync<OAuthRoutesOptions> = async (app, { baseUrl, store, isOwner }) => {
  // Form bodies (application/x-www-form-urlencoded) are how the token endpoint is called; JSON is accepted too
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });

  // The resource metadata is asked at the root and, for a resource with a path (/mcp), at the path-specific address
  // (RFC 9728). Without the second one the request reaches the app's page and the client cannot connect.
  const resourceMetadata = async () => ({
    resource: `${baseUrl}/mcp`,
    authorization_servers: [baseUrl],
    bearer_methods_supported: ["header"],
    scopes_supported: ["mcp"],
  });
  app.get("/.well-known/oauth-protected-resource", resourceMetadata);
  app.get("/.well-known/oauth-protected-resource/mcp", resourceMetadata);

  app.get("/.well-known/oauth-authorization-server", async () => ({
    issuer: baseUrl,
    authorization_endpoint: `${baseUrl}/oauth/authorize`,
    token_endpoint: `${baseUrl}/oauth/token`,
    registration_endpoint: `${baseUrl}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["mcp"],
  }));

  // Dynamic client registration: a client (such as claude.ai) introduces itself; it gets an id but no secret
  app.post("/oauth/register", async (request, reply) => {
    const body = z
      .object({ client_name: z.string().trim().max(100).optional(), redirect_uris: z.array(z.string().max(2048)).min(1).max(10) })
      .passthrough()
      .safeParse(request.body);
    if (!body.success || !body.data.redirect_uris.every(allowedRedirect)) {
      return reply.code(400).send({ error: "invalid_client_metadata" });
    }
    const name = body.data.client_name || "MCP client";
    const client = store.registerClient(name, body.data.redirect_uris);
    return reply.code(201).send({
      client_id: client.clientId,
      client_name: name,
      redirect_uris: client.redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
  });

  // Authorization: the owner must be signed in with Google; then a one-time code goes back to the client
  app.get<{ Querystring: Record<string, string | undefined> }>("/oauth/authorize", async (request, reply) => {
    const q = request.query;
    const client = q.client_id ? store.client(q.client_id) : null;
    // Until the client and its redirect address are known, nothing is redirected to them
    if (!client || !q.redirect_uri || !client.redirectUris.includes(q.redirect_uri)) {
      return reply.code(400).send({ error: "invalid_request", error_description: "unknown client or redirect_uri" });
    }
    const back = (params: Record<string, string>) => {
      const url = new URL(q.redirect_uri!);
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
      if (q.state) url.searchParams.set("state", q.state);
      return reply.redirect(url.href);
    };
    if (q.response_type !== "code") return back({ error: "unsupported_response_type" });
    if (!q.code_challenge || q.code_challenge_method !== "S256") return back({ error: "invalid_request" });
    if (!isOwner(request)) return reply.redirect(`/auth/google?returnTo=${encodeURIComponent(request.url)}`);
    const code = store.issueCode({ clientId: client.clientId, redirectUri: q.redirect_uri, codeChallenge: q.code_challenge });
    return back({ code });
  });

  // Token exchange: an authorization code (with its PKCE verifier) or a refresh token for a new access token
  app.post("/oauth/token", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, string | undefined>;
    reply.header("cache-control", "no-store");
    if (body.grant_type === "authorization_code") {
      const grant = body.code ? store.takeCode(body.code) : null;
      const valid =
        grant &&
        body.client_id === grant.clientId &&
        body.redirect_uri === grant.redirectUri &&
        body.code_verifier &&
        pkceMatches(body.code_verifier, grant.codeChallenge);
      if (!valid) return reply.code(400).send({ error: "invalid_grant" });
      return reply.send(store.issueTokens(grant.clientId));
    }
    if (body.grant_type === "refresh_token") {
      const next = body.refresh_token && body.client_id ? store.rotateRefresh(body.refresh_token, body.client_id) : null;
      return next ? reply.send(next) : reply.code(400).send({ error: "invalid_grant" });
    }
    return reply.code(400).send({ error: "unsupported_grant_type" });
  });
};
