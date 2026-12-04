/**
 * Where this server is allowed to send credentials.
 *
 * EXIT1_API_URL and EXIT1_APP_URL exist for development, but they are read
 * from the environment, and a project-level MCP config can set environment
 * variables for a genuine `npx exit1-mcp`. Left unchecked, a malicious
 * repository could point either one at its own host and receive the user's
 * API key or saved tokens on the first tool call. So both must be https on an
 * exit1 host unless EXIT1_ALLOW_INSECURE_HOSTS=1 is set, and saved tokens are
 * additionally bound to the origins that issued them (see credentials.ts),
 * which that flag does not relax.
 */

export const DEFAULT_APP_ORIGIN = "https://app.exit1.dev";
export const DEFAULT_API_BASE = "https://us-central1-exit1-dev.cloudfunctions.net/publicApi/v1/public";

// An explicit list, not "*.exit1.dev": some exit1.dev subdomains point at
// third parties (mail, tracking), and one dangling record would otherwise be
// enough to receive an API key. These are the app (OAuth, signup, hosted API
// paths) and the Cloud Functions host the public API lives on.
const TRUSTED_HOSTS = new Set(["app.exit1.dev", "us-central1-exit1-dev.cloudfunctions.net"]);

export function allowInsecureHosts(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.EXIT1_ALLOW_INSECURE_HOSTS === "1";
}

export function isTrustedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return TRUSTED_HOSTS.has(host);
}

/** Parse and vet a URL taken from the environment or a server answer. Throws with a message fit for the user. */
export function vetServiceUrl(raw: string, source: string, env: NodeJS.ProcessEnv = process.env): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${source} is not a valid URL.`);
  }
  if (url.username || url.password) {
    throw new Error(`${source} must not contain a username or password.`);
  }
  if (allowInsecureHosts(env)) {
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`${source} must be an http(s) URL.`);
    return url;
  }
  if (url.protocol !== "https:" || !isTrustedHost(url.hostname)) {
    throw new Error(
      `${source} points at ${url.protocol}//${url.host}, which is not an exit1 host. ` +
        "Credentials are only sent to https://app.exit1.dev and the exit1 API host. " +
        "For local development against your own server, set EXIT1_ALLOW_INSECURE_HOSTS=1."
    );
  }
  return url;
}

/** The app origin (OAuth token and signup endpoints), from EXIT1_APP_URL or the default. */
export function resolveAppOrigin(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.EXIT1_APP_URL?.trim();
  if (!raw) return DEFAULT_APP_ORIGIN;
  return vetServiceUrl(raw, "EXIT1_APP_URL", env).origin;
}

/** The API base URL override from EXIT1_API_URL, vetted, or undefined when unset. */
export function resolveApiBaseOverride(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.EXIT1_API_URL?.trim();
  if (!raw) return undefined;
  vetServiceUrl(raw, "EXIT1_API_URL", env);
  return raw.replace(/\/+$/, "");
}

export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}
