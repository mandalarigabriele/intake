import { readFileSync } from "node:fs";
import { mealPlanSchema } from "@intake/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { openDatabase } from "../src/db/database.js";
import { OAuthStore } from "../src/db/oauthStore.js";
import { PlanStore } from "../src/db/planStore.js";
import { registerIntakeTools } from "../src/mcp/intakeTools.js";
import { parseGoalProgress } from "../src/parsers/goalProgress.js";
import { parseMeals } from "../src/parsers/meals.js";
import { authOptions, signIn } from "./helpers.js";
import { fixture } from "./parsers/fixtures.js";

const PORT = 47231;
const BASE = `http://127.0.0.1:${PORT}`;
const CALLBACK = "http://localhost:9999/cb";
const plan = mealPlanSchema.parse(JSON.parse(readFileSync(new URL("../../../examples/meal-plan.example.json", import.meta.url), "utf8")));
const clock = { timezone: "Europe/Rome", localDate: "2026-11-05", localTime: "09:00:00", utc: "2026-11-05T08:00:00Z" };

describe("the SDK's own OAuth client against the Intake MCP server (how a spec-following client sees it)", () => {
  it("discovers, registers, asks for the owner's approval, and gets tokens", async () => {
    const plans = new PlanStore(openDatabase(":memory:"));
    plans.add(plan);
    const api = {
      clock: async () => clock,
      goalProgress: async () => parseGoalProgress(JSON.parse(fixture("goal-progress.json"))).value,
      mealsByDate: async () => parseMeals(fixture("meals-full-today.txt")).value,
      logMeal: vi.fn(async () => ({ id: "x" })),
      addWater: vi.fn(async () => {}),
    };
    const app = await buildApp({
      auth: authOptions(),
      intakeMcp: {
        baseUrl: BASE,
        oauth: new OAuthStore(openDatabase(":memory:")),
        createServer: () => {
          const s = new McpServer({ name: "intake", version: "0.1.0" });
          registerIntakeTools(s, { api, plans });
          return s;
        },
      },
    });
    const address = await app.listen({ port: PORT, host: "127.0.0.1" });
    try {
      const { cookie } = await signIn(app);
      let clientInfo: OAuthClientInformationMixed | undefined;
      let verifier = "";
      let tokens: OAuthTokens | undefined;
      let authorizeUrl: URL | undefined;
      const provider: OAuthClientProvider = {
        get redirectUrl() { return CALLBACK; },
        get clientMetadata(): OAuthClientMetadata { return { client_name: "Test client", redirect_uris: [CALLBACK], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }; },
        clientInformation: () => clientInfo,
        saveClientInformation: (info) => { clientInfo = info; },
        tokens: () => tokens,
        saveTokens: (t) => { tokens = t; },
        redirectToAuthorization: (url) => { authorizeUrl = url; },
        saveCodeVerifier: (v) => { verifier = v; },
        codeVerifier: () => verifier,
      };

      const first = await auth(provider, { serverUrl: `${address}/mcp` });
      console.log("step 1 (discovery, registration, redirect):", first, "| client:", clientInfo?.client_id, "| url:", authorizeUrl?.pathname);
      expect(first).toBe("REDIRECT");

      // The owner approves in the browser (signed in); the redirect carries the code
      const approved = await fetch(authorizeUrl!, { headers: { cookie }, redirect: "manual" });
      const location = new URL(approved.headers.get("location") ?? "");
      console.log("step 2 (approval) status:", approved.status, "| location:", location.origin + location.pathname);
      const code = location.searchParams.get("code");
      expect(code).toBeTruthy();

      const second = await auth(provider, { serverUrl: `${address}/mcp`, authorizationCode: code! });
      console.log("step 3 (token exchange):", second, "| has token:", !!tokens?.access_token);
      expect(second).toBe("AUTHORIZED");
    } finally {
      await app.close();
    }
  });
});
