import { readFileSync } from "node:fs";
import { mealPlanSchema } from "@intake/shared";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { openDatabase } from "../src/db/database.js";
import { OAuthStore } from "../src/db/oauthStore.js";
import { PlanStore } from "../src/db/planStore.js";
import { parseGoalProgress } from "../src/parsers/goalProgress.js";
import { parseMeals } from "../src/parsers/meals.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { registerIntakeTools } from "../src/mcp/intakeTools.js";
import { authOptions } from "./helpers.js";
import { fixture } from "./parsers/fixtures.js";

const TOKEN = "t".repeat(40);
const plan = mealPlanSchema.parse(JSON.parse(readFileSync(new URL("../../../examples/meal-plan.example.json", import.meta.url), "utf8")));
const clock = { timezone: "Europe/Rome", localDate: "2026-11-05", localTime: "09:00:00", utc: "2026-11-05T08:00:00Z" };

function setup() {
  const plans = new PlanStore(openDatabase(":memory:"));
  plans.add(plan);
  const api = {
    clock: async () => clock,
    goalProgress: async () => parseGoalProgress(JSON.parse(fixture("goal-progress.json"))).value,
    mealsByDate: vi.fn(async () => parseMeals(fixture("meals-full-today.txt")).value),
    // Only reads: the endpoint must never write to Nutrition
    logMeal: vi.fn(async () => ({ id: "x" })),
    addWater: vi.fn(async () => {}),
  };
  return { plans, api };
}

async function call(app: Awaited<ReturnType<typeof buildApp>>, body: object, token = TOKEN) {
  const response = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
    payload: body,
  });
  return response;
}

describe("Intake MCP server", () => {
  it("answers 401 without the token or with a wrong one, and is off when no token is configured", async () => {
    const { plans, api } = setup();
    const app = await buildApp({ auth: authOptions(), intakeMcp: { baseUrl: "https://intake.example.com", oauth: new OAuthStore(openDatabase(":memory:")), token: TOKEN, createServer: () => { const s = new McpServer({ name: "intake", version: "0.1.0" }); registerIntakeTools(s, { api, plans }); return s; } } });
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } };
    expect((await app.inject({ method: "POST", url: "/mcp", payload: init })).statusCode).toBe(401);
    expect((await call(app, init, "wrong")).statusCode).toBe(401);
    const off = await buildApp({ auth: authOptions() });
    expect((await off.inject({ method: "POST", url: "/mcp", headers: { authorization: `Bearer ${TOKEN}` }, payload: init })).statusCode).toBe(404);
  });

  it("lists the read-only tools and answers next_meal, day_plan and day_totals from the plan and Nutrition", async () => {
    const { plans, api } = setup();
    const app = await buildApp({ auth: authOptions(), intakeMcp: { baseUrl: "https://intake.example.com", oauth: new OAuthStore(openDatabase(":memory:")), token: TOKEN, createServer: () => { const s = new McpServer({ name: "intake", version: "0.1.0" }); registerIntakeTools(s, { api, plans }); return s; } } });
    const list = (await call(app, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })).json();
    const names = list.result?.tools?.map((t: { name: string }) => t.name) ?? [];
    expect(names.sort()).toEqual(["day_plan", "day_totals", "next_meal"]);

    const next = (await call(app, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "next_meal", arguments: {} } })).json();
    const nextData = next.result?.structuredContent;
    expect(nextData).toMatchObject({ date: "2026-11-05", now: "09:00", hasPlan: true });
    expect(nextData.next).toMatchObject({ title: expect.any(String), status: expect.stringMatching(/^(todo|planned)$/) });
    expect(nextData.next.time >= "09:00" || nextData.next.status === "todo").toBe(true);

    const day = (await call(app, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "day_plan", arguments: { date: "2026-11-05" } } })).json();
    expect(day.result.structuredContent.planned.length).toBeGreaterThan(0);

    const totals = (await call(app, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "day_totals", arguments: {} } })).json();
    expect(totals.result.structuredContent).toMatchObject({ goals: expect.any(Object), eaten: expect.any(Object), remaining: expect.any(Object) });

    const bad = (await call(app, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "day_plan", arguments: { date: "domani" } } })).json();
    expect(bad.result?.isError ?? bad.error).toBeTruthy();

    // Read-only: nothing was written to Nutrition
    expect(api.logMeal).not.toHaveBeenCalled();
    expect(api.addWater).not.toHaveBeenCalled();
  });

  it("works with the MCP client of the SDK over a real HTTP connection, the way Claude connects", async () => {
    const { plans, api } = setup();
    const app = await buildApp({ auth: authOptions(), intakeMcp: { baseUrl: "https://intake.example.com", oauth: new OAuthStore(openDatabase(":memory:")), token: TOKEN, createServer: () => { const s = new McpServer({ name: "intake", version: "0.1.0" }); registerIntakeTools(s, { api, plans }); return s; } } });
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const client = new Client({ name: "test-client", version: "0.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(`${address}/mcp`), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } });
      await client.connect(transport);
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name).sort()).toEqual(["day_plan", "day_totals", "next_meal"]);
      const result = await client.callTool({ name: "next_meal", arguments: {} });
      expect(result.structuredContent).toMatchObject({ date: "2026-11-05", hasPlan: true });
      await client.close();
    } finally {
      await app.close();
    }
  });
});
