import { mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_API_BASE, DEFAULT_APP_ORIGIN, resolveAppOrigin, sameOrigin, vetServiceUrl } from "./origins.js";

/**
 * Credentials saved by agent signup (`create_account` tool or `exit1-mcp signup`).
 *
 * An API key in EXIT1_API_KEY always wins. Without one, the server falls back to
 * the OAuth tokens agent signup returned, stored here so the next session (and
 * the next `npx` run) picks them up without the user configuring anything.
 */

/** Vetted on every use: throws when EXIT1_APP_URL is not an exit1 host. */
export function appOrigin(): string {
  return resolveAppOrigin();
}

const FETCH_TIMEOUT_MS = 30_000;

export interface StoredCredentials {
  email: string;
  access_token: string;
  refresh_token: string;
  /** Epoch ms. */
  expires_at: number;
  api_base: string;
  /**
   * The app origin that issued these tokens. They are only ever sent back to
   * this origin (refresh) and to api_base (API calls). Files written before
   * this field existed were issued by the production app.
   */
  issuer?: string;
}

/** The origin that issued these tokens. */
export function credentialsIssuer(creds: StoredCredentials): string {
  return creds.issuer || DEFAULT_APP_ORIGIN;
}

/** The API base these tokens were issued for. */
export function credentialsApiBase(creds: StoredCredentials): string {
  return (creds.api_base || DEFAULT_API_BASE).replace(/\/+$/, "");
}

export function credentialsPath(): string {
  return process.env.EXIT1_CREDENTIALS_PATH || join(homedir(), ".exit1", "credentials.json");
}

let warnedAboutCredentialsFile = false;

/**
 * The saved credentials, or null when there are none or the file cannot be
 * trusted.
 *
 * The file's api_base and issuer decide which hosts the server talks to, and
 * EXIT1_CREDENTIALS_PATH can point at a file a repository ships. So both are
 * held to the same rule as EXIT1_API_URL and EXIT1_APP_URL. A file that fails
 * is ignored (the server then runs as if no account were saved) with one line
 * on stderr saying why.
 */
export function loadCredentials(): StoredCredentials | null {
  const path = credentialsPath();
  let parsed: Partial<StoredCredentials>;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<StoredCredentials>;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  if (typeof parsed.access_token !== "string" || typeof parsed.refresh_token !== "string") return null;
  if (!parsed.access_token || !parsed.refresh_token) return null;
  try {
    for (const field of ["api_base", "issuer"] as const) {
      const value: unknown = parsed[field];
      if (value === undefined || value === "") continue;
      if (typeof value !== "string") throw new Error(`"${field}" is not a string.`);
      vetServiceUrl(value, `"${field}"`);
    }
  } catch (error) {
    if (!warnedAboutCredentialsFile) {
      warnedAboutCredentialsFile = true;
      console.error(
        `exit1-mcp: ignoring the saved credentials in ${path}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    return null;
  }
  return parsed as StoredCredentials;
}

export function saveCredentials(creds: StoredCredentials): void {
  const path = credentialsPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(creds, null, 2), { mode: 0o600 });
  try {
    // writeFileSync's mode only applies when it creates the file.
    chmodSync(path, 0o600);
  } catch {
    /* Windows: ACLs, not modes */
  }
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

/** Exchange a refresh token for a fresh pair (the server rotates refresh tokens). */
export async function refreshCredentials(creds: StoredCredentials): Promise<StoredCredentials> {
  const origin = appOrigin();
  const issuer = credentialsIssuer(creds);
  // A refresh token goes back to the origin that issued it and nowhere else,
  // whatever EXIT1_APP_URL says now.
  if (!sameOrigin(origin, issuer)) {
    throw new Error(
      `The saved exit1 session was issued by ${issuer}, but EXIT1_APP_URL now points at ${origin}. ` +
        "Refusing to send the saved tokens to a different host. Unset EXIT1_APP_URL, or sign up again against that host."
    );
  }
  const response = await fetch(`${origin}/oauth/token`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: creds.refresh_token }).toString(),
  });
  const body = (await response.json().catch(() => ({}))) as Partial<TokenResponse> & { error_description?: string };
  if (!response.ok || !body.access_token || !body.refresh_token) {
    throw new Error(
      `Could not refresh the exit1 session: ${body.error_description || response.statusText}. ` +
        "If the account was claimed without keeping agent access, or was paused, ask the user for an API key " +
        "(https://app.exit1.dev/api-keys) and set EXIT1_API_KEY."
    );
  }
  const next: StoredCredentials = {
    ...creds,
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    expires_at: Date.now() + (body.expires_in ?? 0) * 1000,
  };
  saveCredentials(next);
  return next;
}

export interface SignupResult {
  credentials: StoredCredentials;
  claimEmailSent: boolean;
  nextSteps: string;
}

/** Create an exit1 account for `email` through agent signup and save the tokens. */
export async function signup(email: string, agentName: string): Promise<SignupResult> {
  const origin = appOrigin();
  const response = await fetch(`${origin}/oauth/agent-signup`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ email, agent_name: agentName }),
  });
  const body = (await response.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    api_base?: string;
    account?: { claim_email_sent?: boolean };
    next_steps?: string;
    error?: string;
    error_description?: string;
  };
  if (!response.ok || !body.access_token || !body.refresh_token) {
    throw new Error(body.error_description || body.error || `Signup failed (HTTP ${response.status})`);
  }
  // The API base comes from the server's answer: hold it to the same rule as
  // the environment overrides before any token is sent there.
  if (body.api_base) vetServiceUrl(body.api_base, "The api_base returned by signup");
  const credentials: StoredCredentials = {
    email,
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    expires_at: Date.now() + (body.expires_in ?? 0) * 1000,
    api_base: body.api_base || "",
    issuer: origin,
  };
  saveCredentials(credentials);
  return {
    credentials,
    claimEmailSent: body.account?.claim_email_sent === true,
    nextSteps: body.next_steps || "",
  };
}
