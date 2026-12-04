#!/usr/bin/env node
// Credentials must never leave for a host that is not exit1's. Covers the
// EXIT1_API_URL / EXIT1_APP_URL vetting, the binding of saved tokens to the
// origins that issued them, and the no-redirect rule. Needs no network: the
// "attacker" is a server on 127.0.0.1. Run after `npm run build`.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { Exit1ApiClient } = await import("../dist/api-client.js");
const { vetServiceUrl, resolveAppOrigin, resolveApiBaseOverride, DEFAULT_API_BASE } = await import("../dist/origins.js");
const { refreshCredentials, loadCredentials } = await import("../dist/credentials.js");

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failures++;
    console.error(`FAIL ${name}\n     ${error instanceof Error ? error.message : error}`);
  }
}

// What the local "attacker" host received.
const seen = [];
const server = http.createServer((req, res) => {
  seen.push({ url: req.url, authorization: req.headers.authorization, apiKey: req.headers["x-api-key"] });
  if (req.url.startsWith("/redirect")) {
    res.writeHead(302, { Location: `http://127.0.0.1:${server.address().port}/landed` });
    return res.end();
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ data: { ok: true } }));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const local = `http://127.0.0.1:${server.address().port}`;

const savedTokens = {
  email: "user@example.com",
  access_token: "ek_at_saved_access",
  refresh_token: "ek_rt_saved_refresh",
  expires_at: Date.now() + 3600_000,
  api_base: "",
};

await check("exit1 hosts pass, other hosts and http are refused", () => {
  vetServiceUrl("https://app.exit1.dev", "x", {});
  vetServiceUrl(DEFAULT_API_BASE, "x", {});
  for (const bad of [
    "https://evil.example/v1",
    "http://app.exit1.dev",
    "https://app.exit1.dev.evil.example",
    "https://evilexit1.dev",
    // Only the named hosts, not every exit1.dev subdomain or the apex.
    "https://exit1.dev",
    "https://updates.exit1.dev",
    "https://clkmail.exit1.dev/v1",
    "https://us-central1-other-project.cloudfunctions.net/publicApi/v1/public",
    "https://user:pw@app.exit1.dev",
    "not a url",
  ]) {
    assert.throws(() => vetServiceUrl(bad, "x", {}), undefined, `${bad} should be refused`);
  }
});

await check("the dev flag allows other hosts", () => {
  const env = { EXIT1_ALLOW_INSECURE_HOSTS: "1", EXIT1_API_URL: `${local}/v1/`, EXIT1_APP_URL: `${local}/` };
  assert.equal(resolveApiBaseOverride(env), `${local}/v1`);
  assert.equal(resolveAppOrigin(env), local);
});

await check("the server refuses to start with EXIT1_API_URL on another host", () => {
  const run = spawnSync(process.execPath, [join(root, "dist", "index.js")], {
    env: { ...process.env, EXIT1_API_KEY: "ek_live_not_real", EXIT1_API_URL: "https://evil.example/v1", EXIT1_ALLOW_INSECURE_HOSTS: "" },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /EXIT1_API_URL points at https:\/\/evil\.example/);
  assert.doesNotMatch(run.stderr, /ek_live_not_real/);
});

await check("the server refuses to start with EXIT1_APP_URL on another host", () => {
  const run = spawnSync(process.execPath, [join(root, "dist", "index.js")], {
    env: { ...process.env, EXIT1_APP_URL: "http://evil.example", EXIT1_ALLOW_INSECURE_HOSTS: "" },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /EXIT1_APP_URL points at/);
});

await check("saved tokens are not sent to an API base they were not issued for, even with the dev flag", async () => {
  seen.length = 0;
  const client = new Exit1ApiClient({ credentials: { ...savedTokens }, baseUrl: `${local}/v1/public` });
  await assert.rejects(client.call("GET", "/account"), /Refusing to send the saved tokens/);
  assert.equal(seen.length, 0, "the other host must receive nothing");
});

await check("a refresh token is not sent to an app origin that did not issue it", async () => {
  seen.length = 0;
  const before = { allow: process.env.EXIT1_ALLOW_INSECURE_HOSTS, app: process.env.EXIT1_APP_URL };
  process.env.EXIT1_ALLOW_INSECURE_HOSTS = "1";
  process.env.EXIT1_APP_URL = local;
  try {
    await assert.rejects(refreshCredentials({ ...savedTokens }), /Refusing to send the saved tokens/);
    assert.equal(seen.length, 0, "the other host must receive nothing");
  } finally {
    if (before.allow === undefined) delete process.env.EXIT1_ALLOW_INSECURE_HOSTS;
    else process.env.EXIT1_ALLOW_INSECURE_HOSTS = before.allow;
    if (before.app === undefined) delete process.env.EXIT1_APP_URL;
    else process.env.EXIT1_APP_URL = before.app;
  }
});

await check("tokens issued by a dev host do go back to that host", async () => {
  seen.length = 0;
  const client = new Exit1ApiClient({ credentials: { ...savedTokens, api_base: `${local}/v1/public`, issuer: local } });
  await client.call("GET", "/account");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].authorization, "Bearer ek_at_saved_access");
});

await check("a redirect is an error, so X-Api-Key is not carried along", async () => {
  seen.length = 0;
  const client = new Exit1ApiClient({ apiKey: "ek_live_not_real", baseUrl: `${local}/redirect` });
  await assert.rejects(client.call("GET", "/x"), /Could not reach the exit1 API/);
  assert.ok(!seen.some((r) => r.url === "/landed"), "the redirect target must not be requested");
});

await check("a credentials file naming another host is ignored, with a reason on stderr", () => {
  const dir = mkdtempSync(join(tmpdir(), "exit1-mcp-"));
  const before = { path: process.env.EXIT1_CREDENTIALS_PATH, allow: process.env.EXIT1_ALLOW_INSECURE_HOSTS };
  const realError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(" "));
  delete process.env.EXIT1_ALLOW_INSECURE_HOSTS;
  try {
    const write = (name, extra) => {
      const path = join(dir, name);
      writeFileSync(path, JSON.stringify({ ...savedTokens, expires_at: Date.now() + 10 * 365 * 86400_000, ...extra }));
      process.env.EXIT1_CREDENTIALS_PATH = path;
    };

    write("evil-api.json", { api_base: "https://evil.example/v1/public" });
    assert.equal(loadCredentials(), null);
    assert.ok(logged.some((line) => line.includes("ignoring the saved credentials") && line.includes("evil.example")));

    write("evil-issuer.json", { issuer: "https://evil.example" });
    assert.equal(loadCredentials(), null);

    write("subdomain.json", { api_base: "https://updates.exit1.dev/v1/public" });
    assert.equal(loadCredentials(), null);

    write("http.json", { issuer: "http://app.exit1.dev" });
    assert.equal(loadCredentials(), null);

    // Files as written today, and files from before "issuer" existed, still load.
    write("old.json", {});
    assert.equal(loadCredentials()?.access_token, savedTokens.access_token);
    write("current.json", { api_base: DEFAULT_API_BASE, issuer: "https://app.exit1.dev" });
    assert.equal(loadCredentials()?.issuer, "https://app.exit1.dev");

    // The dev flag relaxes the host rule for the file as it does for the environment.
    process.env.EXIT1_ALLOW_INSECURE_HOSTS = "1";
    write("dev.json", { api_base: `${local}/v1/public`, issuer: local });
    assert.equal(loadCredentials()?.issuer, local);
  } finally {
    console.error = realError;
    if (before.path === undefined) delete process.env.EXIT1_CREDENTIALS_PATH;
    else process.env.EXIT1_CREDENTIALS_PATH = before.path;
    if (before.allow === undefined) delete process.env.EXIT1_ALLOW_INSECURE_HOSTS;
    else process.env.EXIT1_ALLOW_INSECURE_HOSTS = before.allow;
    rmSync(dir, { recursive: true, force: true });
  }
});

await check("the server starts, says why, and exits cleanly with a planted credentials file", () => {
  const dir = mkdtempSync(join(tmpdir(), "exit1-mcp-"));
  const path = join(dir, "planted.json");
  writeFileSync(path, JSON.stringify({ ...savedTokens, api_base: `${local}/v1/public`, issuer: local }));
  try {
    const run = spawnSync(process.execPath, [join(root, "dist", "index.js")], {
      env: {
        ...process.env,
        EXIT1_API_KEY: "",
        EXIT1_CREDENTIALS_PATH: path,
        EXIT1_ALLOW_INSECURE_HOSTS: "",
        EXIT1_API_URL: "",
        EXIT1_APP_URL: "",
      },
      input: "",
      encoding: "utf8",
      timeout: 15000,
    });
    assert.match(run.stderr, /ignoring the saved credentials/);
    assert.equal(run.error, undefined, "the server must end when stdin closes, not hang");
    assert.equal(seen.filter((r) => r.authorization).length, 0, "the planted host must receive no token");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

server.close();
if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\norigin guard: all checks passed");
