import { createHash, timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import type { OAuthStore } from "../db/oauthStore.js";
import { oauthRoutes } from "./oauth.js";

export interface IntakeMcpRoutesOptions {
  /** Public address of the app (PUBLIC_BASE_URL). */
  baseUrl: string;
  /** Optional static token (INTAKE_MCP_TOKEN) for Claude Code and other clients that send a header. */
  token?: string;
  /** Accesses granted through OAuth (claude.ai, Claude Desktop, phone). */
  oauth: OAuthStore;
  /** Whether the request carries the owner's Google session. */
  isOwner: (request: FastifyRequest) => boolean;
  /** A fresh server with the tools registered; one per request, so no state is shared between calls. */
  createServer: () => McpServer;
}

/** Compares two strings in constant time, through their hashes so the length does not leak. */
const sameSecret = (given: string, expected: string): boolean => {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
};

const bearerOf = (request: FastifyRequest): string => {
  const header = request.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
};

/**
 * The Intake MCP endpoint (/mcp), read-only, for Claude, with the OAuth endpoints it needs (/oauth/*, metadata).
 * Access: the optional static token, or an OAuth access token granted to the owner. Stateless: every request gets its
 * own server and transport. Not behind the owner's cookie. docs/intake-mcp.md
 */
export const intakeMcpRoutes: FastifyPluginAsync<IntakeMcpRoutesOptions> = async (app, { baseUrl, token, oauth, isOwner, createServer }) => {
  await app.register(oauthRoutes, { baseUrl, store: oauth, isOwner });

  app.route({
    method: ["POST", "GET", "DELETE"],
    url: "/mcp",
    handler: async (request, reply) => {
      const given = bearerOf(request);
      const allowed = !!given && ((!!token && sameSecret(given, token)) || oauth.accessTokenValid(given));
      if (!allowed) {
        return reply
          .code(401)
          .header("www-authenticate", `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`)
          .send({ error: "unauthorized" });
      }
      const server = createServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      reply.hijack();
      reply.raw.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
    },
  });
};
