# Intake MCP server

Intake exposes a small **read-only** MCP server at `/mcp`, so Claude can read your plan and today's meals: "what is my next meal", "what do I eat at lunch", "how much is left for today". It works from Claude Code, Claude Desktop, claude.ai on the web and the Claude app on the phone.

It reads the same data as Oggi and the Timeline: the plan from Intake's database, and the meals and totals from Nutrition. It never writes, not to Intake and not to Nutrition.

## How Claude gets access

Two ways, both protected by the owner:

1. **OAuth (claude.ai, Claude Desktop, the phone).** Claude discovers the endpoints from `/.well-known/…`, registers itself, and sends you to Intake. There you sign in with the Google account of `OWNER_EMAIL`, as for the app, and Claude receives an access token that renews itself. Access tokens last an hour; the refresh token a month. Only hashes of codes and tokens are stored, in the database.
2. **A static token (Claude Code, scripts).** Optional: a random string in the server's `.env` as `INTAKE_MCP_TOKEN` (at least 32 characters, e.g. `openssl rand -hex 32`). Sent as `Authorization: Bearer <token>`.

Either one opens `/mcp`. Without both, `/mcp` answers 401 and points to the metadata.

## Connecting

**claude.ai (web and phone):** Settings → Connectors → Add custom connector, with the URL `https://<your-host>/mcp`. Claude then asks you to sign in with Google on Intake. The connector works from the phone too.

**Claude Code:**
```
claude mcp add --transport http intake https://<your-host>/mcp --header "Authorization: Bearer <token>"
```

**Not verified yet:** the exact screens of claude.ai's connector and whether it needs any setting beyond the URL. The flow follows the MCP authorization specification and is covered by tests, but the first real connection from claude.ai still has to be tried on your account.

If the site sits behind Cloudflare Access, add a bypass for `/mcp` and for `/.well-known/` and `/oauth/` as for `/api/health/ingest` (see [deployment.md](deployment.md)). The endpoints check their own credentials, so the bypass is safe with them.

## Tools

| Tool | What it answers | Input |
| --- | --- | --- |
| `next_meal` | The next planned meal of today that is neither eaten nor skipped, and the one after it | none |
| `day_plan` | Every planned meal of a day with its status (todo, planned, eaten, skipped, free) and the meals logged that day | `date` (YYYY-MM-DD or `today`) |
| `day_totals` | What is eaten in a day against its goals, and what is left | `date` |

Each answer is text (JSON) and structured content, so every client can read it.

## Adding a tool

Tools live in `apps/server/src/mcp/intakeTools.ts`: each one reads through `getDayView` or another existing service, validates its input with zod, and returns `answer(...)`. A new group of tools goes in its own file and is registered in `index.ts` next to the others. Keep the rule: **read-only**. A tool that changes data (for example "mark this meal as skipped") needs its own decision and a confirmation in the app, not a silent write.

## Where the code is

- `routes/intakeMcp.ts`: the `/mcp` endpoint and the access check.
- `routes/oauth.ts`: metadata, dynamic client registration, authorization (through the owner's Google session), token exchange with PKCE.
- `db/oauthStore.ts`: clients, one-time codes and hashed tokens (tables `oauth_clients`, `oauth_codes`, `oauth_tokens`).

Tests: `intake-mcp.test.ts` (the tools, the static token, a real connection with the MCP client of the SDK) and `oauth-mcp.test.ts` (metadata, registration, sign-in redirect, PKCE exchange, one-time codes, refresh, 401).
