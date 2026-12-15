import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createRemoteHandlers } from "../src/remote.js";

const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
const project = "demo-profectus";

test("Firestore owner rules and create-only code markers", {
  skip: !authHost || !firestoreHost,
}, async () => {
  const authUrl = `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-key`;
  async function signIn() {
    const response = await fetch(authUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: `${randomBytes(12).toString("hex")}@example.test`,
        password: "emulator-test-password",
        returnSecureToken: true,
      }),
    });
    assert.equal(response.status, 200);
    return response.json();
  }

  const [alice, bob] = await Promise.all([signIn(), signIn()]);
  const base = `http://${firestoreHost}/v1/projects/${project}/databases/(default)/documents/users/${alice.localId}`;
  function request(path, method, token, fields) {
    return fetch(`${base}/${path}`, {
      method,
      headers: {
        ...(token && { Authorization: `Bearer ${token}` }),
        "Content-Type": "application/json",
      },
      body: fields ? JSON.stringify({ fields }) : undefined,
    });
  }

  const briefPath = "briefs/2026-12-09";
  const brief = {
    title: { stringValue: "Daily brief" },
    body: { stringValue: "Private" },
    updatedAt: { integerValue: String(Date.now()) },
    updatedBy: { stringValue: "bot" },
  };
  assert.equal((await request(briefPath, "PATCH", alice.idToken, brief)).status, 200);
  assert.equal((await request(briefPath, "GET", alice.idToken)).status, 200);
  assert.equal((await request(briefPath, "GET", bob.idToken)).status, 403);
  assert.equal((await request(briefPath, "GET")).status, 403);
  assert.equal((await request(briefPath, "PATCH", bob.idToken, brief)).status, 403);

  const questPath = "quests/test-quest";
  const quest = {
    title: { stringValue: "Private quest" },
    description: { stringValue: "" },
    category: { stringValue: "General" },
    dueDate: { stringValue: "" },
    completed: { booleanValue: false },
    focusMinutes: { integerValue: "0" },
    createdAt: { integerValue: String(Date.now()) },
  };
  assert.equal((await request(questPath, "PATCH", bob.idToken, quest)).status, 403);
  assert.equal((await request(questPath, "PATCH", alice.idToken, quest)).status, 200);
  assert.equal((await request(questPath, "GET", alice.idToken)).status, 200);
  assert.equal((await request(questPath, "GET", bob.idToken)).status, 403);

  const codeId = randomBytes(32).toString("hex");
  const marker = { expiresAt: { timestampValue: new Date(Date.now() + 300_000).toISOString() } };
  const createMarker = `mcpOAuthCodes?documentId=${codeId}`;
  const markerPath = `mcpOAuthCodes/${codeId}`;
  assert.equal((await request(createMarker, "POST", bob.idToken, marker)).status, 403);
  assert.equal((await request(createMarker, "POST", alice.idToken, { ...marker, extra: { stringValue: "x" } })).status, 403);
  assert.equal((await request(createMarker, "POST", alice.idToken, { expiresAt: { timestampValue: "2099-01-01T00:00:00Z" } })).status, 403);
  assert.equal((await request(createMarker, "POST", alice.idToken, marker)).status, 200);
  assert.equal((await request(createMarker, "POST", alice.idToken, marker)).status, 409);
  assert.equal((await request(markerPath, "GET", alice.idToken)).status, 403);
  assert.equal((await request(markerPath, "PATCH", alice.idToken, marker)).status, 403);
  assert.equal((await request(markerPath, "DELETE", alice.idToken)).status, 403);

  const grantPath = `mcpOAuthGrants/${codeId}`;
  const grant = {
    expiresAt: { timestampValue: new Date(Date.now() + 86400_000).toISOString() },
    generationHash: { stringValue: randomBytes(32).toString("hex") },
    revoked: { booleanValue: false },
  };
  assert.equal((await request(grantPath, "PATCH", bob.idToken, grant)).status, 403);
  assert.equal((await request(grantPath, "PATCH", alice.idToken, grant)).status, 200);
  assert.equal((await request(grantPath, "GET", bob.idToken)).status, 403);
  assert.equal((await request(grantPath, "GET")).status, 403);
  assert.equal((await request(grantPath, "GET", alice.idToken)).status, 200);
  assert.equal((await request(grantPath, "PATCH", alice.idToken, { ...grant, secret: { stringValue: "x" } })).status, 403);
  const revoked = { ...grant, revoked: { booleanValue: true } };
  assert.equal((await request(grantPath, "PATCH", alice.idToken, revoked)).status, 200);
  assert.equal((await request(grantPath, "PATCH", alice.idToken, grant)).status, 403);
});

test("OAuth exchange fails with the prior rules and initializes MCP with the corrected rules", {
  skip: ![authHost, firestoreHost].every((host) => /^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(host ?? "")),
}, async (t) => {
  const issuer = "https://profectus.example";
  const resource = `${issuer}/mcp`;
  const redirectUri = "https://client.example/return";
  const clientId = "test-client";
  const apiKey = "demo-key";
  const verifier = randomBytes(32).toString("base64url");
  const authBase = `http://${authHost}/identitytoolkit.googleapis.com`;
  const firestoreBase = `http://${firestoreHost}`;
  const user = randomBytes(12).toString("hex");
  const emulatedFirebase = await fetch(`${authBase}/v1/accounts:signInWithIdp?key=${apiKey}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      requestUri: issuer,
      returnSecureToken: true,
      postBody: new URLSearchParams({
        providerId: "google.com",
        id_token: JSON.stringify({ sub: user, email: `${user}@example.test`, email_verified: true }),
      }).toString(),
    }),
  });
  assert.equal(emulatedFirebase.status, 200);
  const { idToken, refreshToken: firebaseRefreshToken } = await emulatedFirebase.json();

  const realFetch = fetch;
  t.mock.method(globalThis, "fetch", (input, init) => {
    const url = new URL(input);
    if (url.hostname === "identitytoolkit.googleapis.com" && url.pathname === "/v1/accounts:lookup") {
      return realFetch(`${authBase}${url.pathname}${url.search}`, init);
    }
    if (url.hostname === "securetoken.googleapis.com" && url.pathname === "/v1/token") {
      return realFetch(`http://${authHost}/securetoken.googleapis.com${url.pathname}${url.search}`, init);
    }
    assert.equal(url.hostname, "firestore.googleapis.com");
    assert(url.pathname.startsWith(`/v1/projects/${project}/`));
    return realFetch(`${firestoreBase}${url.pathname}${url.search}`, init);
  });

  const events = [];
  const handlers = createRemoteHandlers({
    issuer, key: randomBytes(32), firebaseConfig: { projectId: project, apiKey },
    clients: { [clientId]: { name: "Test client", redirectUris: [redirectUri] } },
    diagnostic: (event) => events.push(event),
  });
  const params = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: "code", resource,
    code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    state: "test-state", scope: "profectus:read",
  });
  const start = await handlers.authorize(new Request(`${issuer}/oauth/authorize?${params}`));
  assert.equal(start.status, 303);
  const flow = new URL(start.headers.get("location")).searchParams.get("flow");
  const cookie = start.headers.get("set-cookie").split(";")[0];
  const consent = await handlers.completeConsent(new Request(`${issuer}/oauth/authorize`, {
    method: "POST",
    headers: { origin: issuer, cookie, "content-type": "application/json" },
    body: JSON.stringify({ flow, decision: "approve", idToken, firebaseRefreshToken }),
  }));
  assert.equal(consent.status, 200);
  const callback = new URL((await consent.json()).redirectTo);
  assert.equal(callback.searchParams.get("iss"), issuer);
  assert.equal(callback.searchParams.get("state"), "test-state");
  const exchange = () => handlers.exchange(new Request(`${issuer}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, grant_type: "authorization_code", resource,
      code: callback.searchParams.get("code"), code_verifier: verifier,
    }),
  }));

  const rules = await readFile(new URL("../../web/firestore.rules", import.meta.url), "utf8");
  const priorRules = rules.replace(/    \/\/ A redeemed OAuth code[\s\S]*?(?=    match \/users\/\{accountId\}\/quests)/, "");
  assert(!priorRules.includes("mcpOAuthCodes"));
  async function loadRules(content) {
    const response = await realFetch(`${firestoreBase}/emulator/v1/projects/${project}:securityRules`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rules: { files: [{ name: "firestore.rules", content }] } }),
    });
    assert.equal(response.status, 200);
  }
  try {
    await loadRules(priorRules);
    const denied = await exchange();
    assert.equal(denied.status, 503);
    assert.deepEqual(await denied.json(), { error: "temporarily_unavailable" });
    assert(events.some((event) => event.reason === "firestore_marker_permission_denied"));
  } finally {
    await loadRules(rules);
  }
  const token = await exchange();
  assert.equal(token.status, 200);
  const { access_token: accessToken, token_type: type, refresh_token: refreshToken } = await token.json();
  assert.equal(type, "Bearer");
  assert(refreshToken && refreshToken !== firebaseRefreshToken);
  assert.equal((await exchange()).status, 400);
  const refresh = () => handlers.exchange(new Request(`${issuer}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken }),
  }));
  const renewed = await refresh();
  assert.equal(renewed.status, 200);
  const { access_token: renewedAccess, refresh_token: renewedRefresh } = await renewed.json();
  assert.notEqual(renewedRefresh, refreshToken);
  assert(renewedAccess);

  const client = new Client({ name: "emulator-probe", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(resource), {
    requestInit: { headers: { authorization: `Bearer ${renewedAccess}` } },
    fetch: (input, init) => handlers.mcp(new Request(input, init)),
  }));
  assert.equal((await client.listTools()).tools.length, 4);
  const brief = await client.callTool({ name: "get_brief", arguments: { date: "2026-12-09" } });
  assert.equal(JSON.parse(brief.content[0].text).brief, null);
  assert.equal((await refresh()).status, 400);
  for (const bearer of [accessToken, renewedAccess, renewedRefresh]) {
    const response = await handlers.mcp(new Request(resource, { headers: { authorization: `Bearer ${bearer}` } }));
    assert.equal(response.status, 401);
  }
});
