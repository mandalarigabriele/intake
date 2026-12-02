# Intake MCP server

Intake exposes a small **read-only** MCP server at `/mcp`, so Claude can read your plan and today's meals: "what is my next meal", "what do I eat at lunch", "how much is left for today".

It reads the same data as Oggi and the Timeline: the plan from Intake's database, and the meals and totals from Nutrition. It never writes, not to Intake and not to Nutrition.

## Turning it on

1. Create a token, at least 32 random characters, e.g. `openssl rand -hex 32`.
2. Put it in the server's `.env` as `INTAKE_MCP_TOKEN`. It is a secret: never in the repository. Without it `/mcp` is off (404).
3. Restart the container.
4. Connect a client that accepts a remote MCP server with a bearer header. Claude Code, for example:

   ```
   claude mcp add --transport http intake https://<your-intake-host>/mcp --header "Authorization: Bearer <token>"
   ```

If the site sits behind Cloudflare Access, add a bypass for `/mcp` as for `/api/health/ingest` (see [deployment.md](deployment.md)). The endpoint checks its own token, so the bypass is safe only together with it.

**Not verified yet:** whether the custom connectors of claude.ai on the web accept a bearer token. If they need OAuth instead, that is the next step (the Google sign-in of the app could be the login behind it).

## Tools

| Tool | What it answers | Input |
| --- | --- | --- |
| `next_meal` | The next planned meal of today that is neither eaten nor skipped, and the one after it | none |
| `day_plan` | Every planned meal of a day with its status (todo, planned, eaten, skipped, free) and the meals logged that day | `date` (YYYY-MM-DD or `today`) |
| `day_totals` | What is eaten in a day against its goals, and what is left | `date` |

Each answer is text (JSON) and structured content, so every client can read it.

## Adding a tool

Tools live in `apps/server/src/mcp/intakeTools.ts`: each one reads through `getDayView` or another existing service, validates its input with zod, and returns `answer(...)`. A new group of tools goes in its own file and is registered in `index.ts` next to the others. Keep the rule: **read-only**. A tool that changes data (for example "mark this meal as skipped") needs its own decision and a confirmation in the app, not a silent write.

Tests: `apps/server/test/intake-mcp.test.ts` (401 without or with a wrong token, the list of tools, the answers, a real connection with the MCP client of the SDK).
