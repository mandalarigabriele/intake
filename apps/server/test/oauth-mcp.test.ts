import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mealPlanSchema } from "@intake/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { openDatabase } from "../src/db/database.js";
import { OAuthStore } from "../src/db/oauthStore.js";
import { PlanStore } from "../src/db/planStore.js";
import { parseGoalProgress } from "../src/parsers/goalProgress.js";
import { parseMeals } from "../src/parsers/meals.js";
import { registerIntakeTools } from "../src/mcp/intakeTools.js";
import { authOptions, signIn } from "./helpers.js";
import { fixture } from "./parsers/fixtures.js";

const BASE = "https://intake.example.com";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const plan = mealPlanSchema.parse(JSON.parse(readFileSync(new URL("../../../examples/meal-plan.example.json", import.meta.url), "utf8")));
const clock = { timezone: "Europe/Rome", localDate: "2026-11-05", localTime: "09:00:00", utc: "2026-11-05T08:00:00Z" };

async function setup(token?: string) {
  const plans = new PlanStore(openDatabase(":memory:"));
  plans.add(plan);
  const api = {
    clock: async () => clock,
    goalProgress: async () => parseGoalProgress(JSON.parse(fixture("goal-progress.json"))).value,
    mealsByDate: vi.fn(async () => parseMeals(fixture("meals-full-today.txt")).value),
    logMeal: vi.fn(async () => ({ id: "x" })),
    addWater: vi.fn(async () => {}),
  };
  const oauth = new OAuthStore(openDatabase(":memory:"));
  const app = await buildApp({
    auth: authOptions(),
    intakeMcp: {
      baseUrl: BASE,
      oauth,
      token,
      createServer: () => {
        const s = new McpServer({ name: "intake", version: "0.1.0" });
        registerIntakeTools(s, { api, plans });
        return s;
      },
    },
  });
  const { cookie } = await signIn(app);
  return { app, oauth, cookie, api };
}

const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

async function register(app: Awaited<ReturnType<typeof setup>>["app"]) {
  const r = await app.inject({ method: "POST", url: "/oauth/register", payload: { client_name: "Claude", redirect_uris: [REDIRECT] } });
  expect(r.statusCode).toBe(201);
  return r.json().client_id as string;
}

const authorizeUrl = (clientId: string, verifier: string, state = "st-123") =>
  `/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=${challengeOf(verifier)}&code_challenge_method=S256&state=${state}`;

const toolsList = (token: string) => ({ method: "POST" as const, url: "/mcp", headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", "content-type": "application/json" }, payload: { jsonrpc: "2.0", id: 9, method: "tools/list", params: {} } });

describe("OAuth for the Intake MCP server", () => {
  it("publishes the metadata Claude reads, with the right addresses", async () => {
    const { app } = await setup();
    const resource = (await app.inject({ method: "GET", url: "/.well-known/oauth-protected-resource" })).json();
    expect(resource).toMatchObject({ resource: `${BASE}/mcp`, authorization_servers: [BASE] });
    // The path-specific address must answer with the same JSON, not with the app's page
    const byPath = await app.inject({ method: "GET", url: "/.well-known/oauth-protected-resource/mcp" });
    expect(byPath.headers["content-type"]).toContain("application/json");
    expect(byPath.json()).toEqual(resource);
    const server = (await app.inject({ method: "GET", url: "/.well-known/oauth-authorization-server" })).json();
    expect(server).toMatchObject({ issuer: BASE, authorization_endpoint: `${BASE}/oauth/authorize`, token_endpoint: `${BASE}/oauth/token`, registration_endpoint: `${BASE}/oauth/register`, code_challenge_methods_supported: ["S256"] });
  });

  it("answers the browser of claude.ai: cross-origin access to the metadata, the registration and /mcp", async () => {
    const { app } = await setup();
    const origin = { origin: "https://claude.ai" };
    const metadata = await app.inject({ method: "GET", url: "/.well-known/oauth-protected-resource/mcp", headers: origin });
    expect(metadata.headers["access-control-allow-origin"]).toBe("*");
    const preflight = await app.inject({ method: "OPTIONS", url: "/oauth/register", headers: { ...origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type" } });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe("*");
    expect(preflight.headers["access-control-allow-headers"]).toContain("content-type");
    const mcpPreflight = await app.inject({ method: "OPTIONS", url: "/mcp", headers: origin });
    expect(mcpPreflight.statusCode).toBe(204);
    const unauthorized = await app.inject({ method: "POST", url: "/mcp", headers: { ...origin, accept: "application/json, text/event-stream" }, payload: {} });
    expect(unauthorized.headers["access-control-expose-headers"]).toContain("www-authenticate");
  });

  it("registers a client only with https or a local redirect address", async () => {
    const { app } = await setup();
    expect((await app.inject({ method: "POST", url: "/oauth/register", payload: { redirect_uris: ["http://evil.example/cb"] } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/oauth/register", payload: { redirect_uris: ["http://localhost:8080/cb"] } })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: "/oauth/register", payload: {} })).statusCode).toBe(400);
  });

  it("sends a signed-out browser to Google sign-in first, then returns a one-time code to Claude", async () => {
    const { app, cookie } = await setup();
    const clientId = await register(app);
    const verifier = "v".repeat(50);
    const signedOut = await app.inject({ method: "GET", url: authorizeUrl(clientId, verifier) });
    expect(signedOut.statusCode).toBe(302);
    expect(signedOut.headers.location).toMatch(/^\/auth\/google\?returnTo=/);
    const signedIn = await app.inject({ method: "GET", url: authorizeUrl(clientId, verifier), headers: { cookie } });
    const location = new URL(signedIn.headers.location as string);
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
    expect(location.searchParams.get("state")).toBe("st-123");
    expect(location.searchParams.get("code")).toBeTruthy();
  });

  it("refuses an unknown client or redirect address without redirecting anywhere", async () => {
    const { app, cookie } = await setup();
    const clientId = await register(app);
    const other = `/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent("https://evil.example/cb")}&code_challenge=x&code_challenge_method=S256`;
    const r = await app.inject({ method: "GET", url: other, headers: { cookie } });
    expect(r.statusCode).toBe(400);
    expect(r.headers.location).toBeUndefined();
  });

  it("exchanges the code for tokens with PKCE, the code works once, and the access token opens /mcp", async () => {
    const { app, cookie } = await setup();
    const clientId = await register(app);
    const verifier = "w".repeat(50);
    const back = new URL((await app.inject({ method: "GET", url: authorizeUrl(clientId, verifier), headers: { cookie } })).headers.location as string);
    const code = back.searchParams.get("code")!;
    const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
    const exchange = (fields: Record<string, string>) => app.inject({ method: "POST", url: "/oauth/token", headers: { "content-type": "application/x-www-form-urlencoded" }, payload: form(fields) });

    // A wrong verifier does not get tokens, and it uses the code up
    expect((await exchange({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: "nope" })).statusCode).toBe(400);
    expect((await exchange({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier })).statusCode).toBe(400);

    // A fresh code with the right verifier works, once
    const again = new URL((await app.inject({ method: "GET", url: authorizeUrl(clientId, verifier), headers: { cookie } })).headers.location as string).searchParams.get("code")!;
    const ok = await exchange({ grant_type: "authorization_code", code: again, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier });
    expect(ok.statusCode).toBe(200);
    const tokens = ok.json();
    expect(tokens).toMatchObject({ token_type: "Bearer", scope: "mcp" });
    expect((await exchange({ grant_type: "authorization_code", code: again, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier })).statusCode).toBe(400);

    // The access token opens the tools; a made-up one does not
    const list = await app.inject(toolsList(tokens.access_token));
    expect(list.json().result.tools.map((t: { name: string }) => t.name).sort()).toEqual(["day_plan", "day_totals", "next_meal"]);
    expect((await app.inject(toolsList("not-a-token-but-long-enough-0000000000"))).statusCode).toBe(401);
  });

  it("renews the access token with the refresh token, which then stops working", async () => {
    const { app, cookie } = await setup();
    const clientId = await register(app);
    const verifier = "r".repeat(50);
    const code = new URL((await app.inject({ method: "GET", url: authorizeUrl(clientId, verifier), headers: { cookie } })).headers.location as string).searchParams.get("code")!;
    const first = (await app.inject({ method: "POST", url: "/oauth/token", headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier }).toString() })).json();
    const renewed = await app.inject({ method: "POST", url: "/oauth/token", headers: { "content-type": "application/json" }, payload: { grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: clientId } });
    expect(renewed.statusCode).toBe(200);
    expect((await app.inject(toolsList(renewed.json().access_token))).statusCode).toBe(200);
    const reused = await app.inject({ method: "POST", url: "/oauth/token", headers: { "content-type": "application/json" }, payload: { grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: clientId } });
    expect(reused.statusCode).toBe(400);
  });

  it("answers 401 with the pointer to the metadata when /mcp is called without a valid token", async () => {
    const { app } = await setup();
    const r = await app.inject({ method: "POST", url: "/mcp", headers: { accept: "application/json, text/event-stream" }, payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } });
    expect(r.statusCode).toBe(401);
    expect(r.headers["www-authenticate"]).toContain(`${BASE}/.well-known/oauth-protected-resource`);
  });
});
