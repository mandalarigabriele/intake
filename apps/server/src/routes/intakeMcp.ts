import { createHash, timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FastifyPluginAsync } from "fastify";

export interface IntakeMcpRoutesOptions {
  /** The bearer token Claude sends (INTAKE_MCP_TOKEN). */
  token: string;
  /** A fresh server with the tools registered; one per request, so no state is shared between calls. */
  createServer: () => McpServer;
}

/** Compares two strings in constant time, through their hashes so the length does not leak. */
const sameSecret = (given: string, expected: string): boolean => {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
};

/**
 * The Intake MCP endpoint (/mcp), read-only, for Claude. Stateless: every request is answered by its own server and
 * transport. Not behind the owner's sign-in cookie: it is protected by the bearer token instead. docs/intake-mcp.md
 */
export const intakeMcpRoutes: FastifyPluginAsync<IntakeMcpRoutesOptions> = async (app, { token, createServer }) => {
  app.route({
    method: ["POST", "GET", "DELETE"],
    url: "/mcp",
    handler: async (request, reply) => {
      const header = request.headers.authorization ?? "";
      const given = header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
      if (!given || !sameSecret(given, token)) {
        return reply.code(401).header("www-authenticate", 'Bearer realm="intake"').send({ error: "unauthorized" });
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
