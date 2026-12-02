import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/** Lifetimes: a code is used once within minutes; an access token lasts an hour; a refresh token a month. */
export const CODE_MS = 5 * 60_000;
export const ACCESS_MS = 60 * 60_000;
export const REFRESH_MS = 30 * 24 * 60 * 60_000;

export const hashSecret = (value: string): string => createHash("sha256").update(value).digest("hex");
const newSecret = (): string => randomBytes(32).toString("base64url");

export interface OAuthClient {
  clientId: string;
  name: string;
  redirectUris: string[];
}

export interface IssuedTokens {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: "mcp";
}

/**
 * Clients, codes and tokens of the Intake MCP server's OAuth (docs/intake-mcp.md). Only hashes of codes and tokens
 * are stored; a code is single-use and short-lived; tokens expire. Nothing here is Nutrition data.
 */
export class OAuthStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {}

  registerClient(name: string, redirectUris: string[]): OAuthClient {
    const clientId = randomUUID();
    this.db
      .prepare("INSERT INTO oauth_clients (client_id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)")
      .run(clientId, name, JSON.stringify(redirectUris), this.now());
    return { clientId, name, redirectUris };
  }

  client(clientId: string): OAuthClient | null {
    const row = this.db.prepare("SELECT client_id, name, redirect_uris FROM oauth_clients WHERE client_id = ?").get(clientId) as
      | { client_id: string; name: string; redirect_uris: string }
      | undefined;
    return row ? { clientId: row.client_id, name: row.name, redirectUris: JSON.parse(row.redirect_uris) as string[] } : null;
  }

  /** A one-time authorization code for an owner who approved the client; returns the code itself (never stored). */
  issueCode(grant: { clientId: string; redirectUri: string; codeChallenge: string }): string {
    const code = newSecret();
    this.db
      .prepare("INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(hashSecret(code), grant.clientId, grant.redirectUri, grant.codeChallenge, this.now() + CODE_MS);
    return code;
  }

  /** Takes a code out of the store: it works once. Null when unknown, used or expired. */
  takeCode(code: string): { clientId: string; redirectUri: string; codeChallenge: string } | null {
    const key = hashSecret(code);
    const row = this.db.prepare("SELECT client_id, redirect_uri, code_challenge, expires_at FROM oauth_codes WHERE code_hash = ?").get(key) as
      | { client_id: string; redirect_uri: string; code_challenge: string; expires_at: number }
      | undefined;
    this.db.prepare("DELETE FROM oauth_codes WHERE code_hash = ?").run(key);
    if (!row || row.expires_at < this.now()) return null;
    return { clientId: row.client_id, redirectUri: row.redirect_uri, codeChallenge: row.code_challenge };
  }

  issueTokens(clientId: string): IssuedTokens {
    const accessToken = newSecret();
    const refreshToken = newSecret();
    const now = this.now();
    const insert = this.db.prepare("INSERT INTO oauth_tokens (token_hash, kind, client_id, expires_at) VALUES (?, ?, ?, ?)");
    insert.run(hashSecret(accessToken), "access", clientId, now + ACCESS_MS);
    insert.run(hashSecret(refreshToken), "refresh", clientId, now + REFRESH_MS);
    return { access_token: accessToken, token_type: "Bearer", expires_in: Math.round(ACCESS_MS / 1000), refresh_token: refreshToken, scope: "mcp" };
  }

  /** Whether an access token is known and not expired. */
  accessTokenValid(token: string): boolean {
    const row = this.db.prepare("SELECT expires_at FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'").get(hashSecret(token)) as
      | { expires_at: number }
      | undefined;
    return !!row && row.expires_at >= this.now();
  }

  /** Exchanges a refresh token for a new pair; the old refresh token stops working. Null when not valid for this client. */
  rotateRefresh(refreshToken: string, clientId: string): IssuedTokens | null {
    const key = hashSecret(refreshToken);
    const row = this.db.prepare("SELECT client_id, expires_at FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'").get(key) as
      | { client_id: string; expires_at: number }
      | undefined;
    if (!row || row.client_id !== clientId || row.expires_at < this.now()) return null;
    this.db.prepare("DELETE FROM oauth_tokens WHERE token_hash = ?").run(key);
    return this.issueTokens(clientId);
  }
}
