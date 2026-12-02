import { nextMeals, type DayView, type PlannedEntry } from "@intake/shared";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getDayView, isValidDate, type DayApi, type DayPlans } from "../services/dayView.js";

export interface IntakeToolDeps {
  api: DayApi;
  plans: DayPlans;
}

/** The date a tool was asked about: YYYY-MM-DD, or "today" (the Nutrition profile's day). */
const dateInput = z.string().optional().describe('Day as YYYY-MM-DD, or "today" (default). Uses the Nutrition profile timezone.');

const plannedLine = (entry: PlannedEntry) => ({
  time: entry.time,
  title: entry.title,
  type: entry.type,
  status: entry.status,
  dish: entry.foods,
  foods: entry.lines,
  macros: entry.macros,
});

const totalsOf = (view: DayView) => ({
  goals: view.goals,
  eaten: view.totals,
  remaining: {
    kcal: view.goals.kcal === null ? null : Math.round(view.goals.kcal - view.totals.kcal),
    protein: view.goals.protein === null ? null : Math.round((view.goals.protein - view.totals.protein) * 10) / 10,
    carbs: view.goals.carbs === null ? null : Math.round((view.goals.carbs - view.totals.carbs) * 10) / 10,
    fat: view.goals.fat === null ? null : Math.round((view.goals.fat - view.totals.fat) * 10) / 10,
    fiber: view.goals.fiber === null ? null : Math.round((view.goals.fiber - view.totals.fiber) * 10) / 10,
  },
});

/** A tool answer: the same data as text (for any client) and as structured content (for clients that read it). */
const answer = (data: Record<string, unknown>) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  structuredContent: data,
});

/**
 * The read-only tools of the Intake MCP server. Each one reads the same data as the app's Oggi and Timeline (the plan
 * in Intake, the meals and totals from Nutrition), and none of them writes. Add a tool here, and a new file of tools
 * registers its own with the same pattern. Rules in docs/intake-mcp.md.
 */
export function registerIntakeTools(server: McpServer, deps: IntakeToolDeps): void {
  const view = (date: string | undefined) => {
    const requested = date ?? "today";
    if (requested !== "today" && !isValidDate(requested)) throw new Error("date must be YYYY-MM-DD or today");
    return getDayView(deps.api, deps.plans, requested);
  };

  server.registerTool(
    "next_meal",
    {
      title: "Next planned meal",
      description: "The next planned meal of today that is neither eaten nor skipped, with the one after it. Use it for \"what is my next meal\" or \"what do I eat at lunch\".",
      inputSchema: {},
    },
    async () => {
      const today = await view(undefined);
      const [next, after] = nextMeals(today.planned);
      return answer({
        date: today.date,
        now: today.clock.localTime.slice(0, 5),
        hasPlan: today.hasPlan,
        next: next ? plannedLine(next) : null,
        after: after ? plannedLine(after) : null,
      });
    },
  );

  server.registerTool(
    "day_plan",
    {
      title: "Planned meals of a day",
      description: "Every planned meal of a day with its status (todo, planned, eaten, skipped, free) and dish, and the meals already logged that day.",
      inputSchema: { date: dateInput },
    },
    async ({ date }) => {
      const day = await view(date);
      return answer({
        date: day.date,
        hasPlan: day.hasPlan,
        planned: day.planned.map(plannedLine),
        logged: day.meals.map((meal) => ({ time: meal.time, description: meal.description, kcal: meal.nutrients.kcal, type: meal.type })),
      });
    },
  );

  server.registerTool(
    "day_totals",
    {
      title: "Totals of a day against its goals",
      description: "What has been eaten in a day (kcal and macros), the goals, and what is left to eat.",
      inputSchema: { date: dateInput },
    },
    async ({ date }) => {
      const day = await view(date);
      return answer({ date: day.date, ...totalsOf(day) });
    },
  );
}
