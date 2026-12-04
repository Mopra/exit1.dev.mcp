#!/usr/bin/env node
// Credentials must never leave for a host that is not exit1's. Covers the
// EXIT1_API_URL / EXIT1_APP_URL vetting, the binding of saved tokens to the
// origins that issued them, and the no-redirect rule. Needs no network: the
// "attacker" is a server on 127.0.0.1. Run after `npm run build`.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { Exit1ApiClient } = await import("../dist/api-client.js");
const { vetServiceUrl, resolveAppOrigin, resolveApiBaseOverride, DEFAULT_API_BASE } = await import("../dist/origins.js");
const { refreshCredentials } = await import("../dist/credentials.js");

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

server.close();
if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\norigin guard: all checks passed");
