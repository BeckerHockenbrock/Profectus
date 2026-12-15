import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createRemoteHandlers, handleRemoteRequest } from "../src/remote.js";

const issuer = "https://profectus.example";
const resource = `${issuer}/mcp`;
const oauthEndpoint = `${issuer}/oauth/authorize`;
const clientId = "https://chatgpt.com/oauth/client.json";
const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
const verifier = "a".repeat(43);
const pkce = createHash("sha256").update(verifier).digest("base64url");
const date = "2026-12-09";

function setup(t) {
  let time = Date.parse("2026-12-09T00:00:00Z");
  const events = [];
  const options = {
    issuer, key: Buffer.alloc(32, 42), clock: () => time,
    diagnostic: (event) => events.push(event),
    firebaseConfig: { projectId: "demo-profectus", apiKey: "test-key" },
    clients: { inspector: { name: "Inspector", redirectUris: ["http://127.0.0.1:6274/oauth/callback"] } },
  };
  const handlers = createRemoteHandlers(options);
  function newFirebaseIdToken(uid, authTime) {
    const token = Buffer.from(JSON.stringify({
      sub: uid, aud: options.firebaseConfig.projectId,
      iss: `https://securetoken.google.com/${options.firebaseConfig.projectId}`,
      exp: time / 1000 + 3600, auth_time: authTime,
      firebase: { sign_in_provider: "google.com" },
    })).toString("base64url");
    return `header.${token}.test-signature`;
  }
  const authTime = time / 1000;
  const accounts = new Map(["alice", "bob"].map((uid) => {
    const idToken = newFirebaseIdToken(uid, authTime);
    return [uid, { uid, idToken, idTokens: new Set([idToken]), refreshToken: `firebase-refresh-${uid}`, enabled: true }];
  }));
  const redeemed = new Set();
  const documents = new Map();
  const firestoreRequests = [];
  let version = 0;

  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    if (url.href === clientId) {
      assert.equal(init.redirect, "error");
      return Response.json({
        client_id: clientId, redirect_uris: [redirectUri], response_types: ["code"],
        token_endpoint_auth_method: "private_key_jwt",
        token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
      });
    }
    if (url.hostname === "securetoken.googleapis.com") {
      const refreshToken = init.body.get("refresh_token");
      const account = [...accounts.values()].find((item) => item.refreshToken === refreshToken);
      if (!account?.enabled) {
        return Response.json({ error: { message: "INVALID_REFRESH_TOKEN" } }, { status: 400 });
      }
      const idToken = newFirebaseIdToken(account.uid, authTime);
      account.idTokens.add(idToken);
      return Response.json({ id_token: idToken, refresh_token: refreshToken, user_id: account.uid });
    }
    const body = init?.body ? JSON.parse(init.body) : undefined;
    if (url.hostname === "identitytoolkit.googleapis.com") {
      assert.equal(url.pathname, "/v1/accounts:lookup");
      const account = [...accounts.values()].find((item) => item.idTokens.has(body.idToken));
      return account?.enabled ? Response.json({ users: [{ localId: account.uid }] })
        : Response.json({ error: { message: "INVALID_ID_TOKEN" } }, { status: 400 });
    }
    assert.equal(url.hostname, "firestore.googleapis.com");
    if (url.pathname.endsWith("/documents:commit")) {
      const [{ update, currentDocument }] = body.writes;
      const key = update.name.split("/documents/")[1];
      const uid = key.split("/")[1];
      assert(accounts.get(uid).idTokens.has(init.headers.authorization.slice(7)));
      const current = documents.get(key);
      if (current?.updateTime !== currentDocument.updateTime) return Response.json({}, { status: 412 });
      documents.set(key, { fields: update.fields, updateTime: String(++version) });
      return Response.json({});
    }
    const path = url.pathname.split("/documents/")[1];
    const [, owner, collection] = path.split("/");
    const uid = owner.replace(/:runQuery$/, "");
    assert(accounts.get(uid).idTokens.has(init.headers.authorization.slice(7)));
    firestoreRequests.push({ path, method: init.method, body });
    if (collection === "mcpOAuthGrants") {
      const key = init.method === "POST" ? `${path}/${url.searchParams.get("documentId")}` : path;
      const current = documents.get(key);
      if (init.method === "GET") return current ? Response.json(current) : Response.json({}, { status: 404 });
      assert.deepEqual(Object.keys(body.fields), ["generationHash", "expiresAt", "revoked"]);
      const updated = { fields: body.fields, updateTime: String(++version) };
      documents.set(key, updated);
      return Response.json(updated);
    }
    if (collection === "mcpOAuthCodes") {
      const id = `${uid}/${url.searchParams.get("documentId")}`;
      assert.deepEqual(Object.keys(body.fields), ["expiresAt"]);
      if (redeemed.has(id)) return Response.json({}, { status: 409 });
      redeemed.add(id);
      return Response.json({});
    }
    if (!collection) {
      assert.equal(body.structuredQuery.from[0].collectionId, "quests");
      return Response.json([...documents].filter(([key]) => key.startsWith(`users/${uid}/quests/`))
        .map(([, document]) => ({ document })));
    }
    if (init.method === "GET") {
      return documents.has(path) ? Response.json(documents.get(path)) : Response.json({}, { status: 404 });
    }
    const key = init.method === "POST" ? `${path}/quest-${documents.size + 1}` : path;
    const document = { name: key, fields: body.fields };
    documents.set(key, document);
    return Response.json(document);
  });

  function start(options = {}) {
    const params = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: "code", resource,
      code_challenge_method: "S256", code_challenge: pkce, state: "original-state",
      scope: "profectus:read profectus:write", ...options,
    });
    return handlers.authorize(new Request(`${oauthEndpoint}?${params}`));
  }

  function consentRequest(flow, cookie, body, origin = issuer) {
    return new Request(oauthEndpoint, {
      method: "POST", headers: { "content-type": "application/json", origin, cookie },
      body: JSON.stringify({ flow, ...body }),
    });
  }

  async function getCode(uid, params) {
    const started = await start(params);
    assert.equal(started.status, 303);
    const flow = new URL(started.headers.get("location")).searchParams.get("flow");
    const cookie = started.headers.get("set-cookie").split(";")[0];
    const consent = await handlers.completeConsent(consentRequest(flow, cookie, {
      decision: "approve", idToken: accounts.get(uid).idToken,
      firebaseRefreshToken: accounts.get(uid).refreshToken,
    }));
    assert.equal(consent.status, 200);
    assert.match(consent.headers.get("set-cookie"), /Max-Age=0/);
    const callback = new URL((await consent.json()).redirectTo);
    assert.equal(callback.searchParams.get("iss"), issuer);
    assert.equal(callback.searchParams.get("state"), "original-state");
    assert(!callback.href.includes(accounts.get(uid).idToken));
    assert(!callback.href.includes(accounts.get(uid).refreshToken));
    return callback.searchParams.get("code");
  }

  function exchange(code, params, instance = handlers) {
    return instance.exchange(new Request(`${issuer}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code", client_id: clientId, redirect_uri: redirectUri,
        resource, code, code_verifier: verifier, ...params,
      }),
    }));
  }

  function refresh(refreshToken, params, instance = handlers) {
    return instance.exchange(new Request(`${issuer}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken, ...params }),
    }));
  }

  async function tokensFor(uid, params) {
    const response = await exchange(await getCode(uid, params));
    assert.equal(response.status, 200);
    const tokens = await response.json();
    assert.deepEqual(Object.keys(tokens).sort(), ["access_token", "expires_in", "refresh_token", "scope", "token_type"]);
    assert(!JSON.stringify(tokens).includes(accounts.get(uid).idToken));
    assert(!JSON.stringify(tokens).includes(accounts.get(uid).refreshToken));
    return tokens;
  }

  return {
    options, handlers, start, consentRequest, getCode, exchange, refresh, tokensFor, accounts, firestoreRequests, events,
    accessToken: async (uid, params) => (await tokensFor(uid, params)).access_token,
    advance: (seconds) => { time += seconds * 1000; },
  };
}

async function connect(t, handlers, token) {
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: (input, init) => handlers.mcp(new Request(input, init)),
  });
  const client = new Client({ name: "profectus-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(transport);
  return client;
}

function readResult(result) {
  assert.notEqual(result.isError, true, result.content[0].text);
  return JSON.parse(result.content[0].text);
}

test("serves the configured public host when Next.js supplies an internal request URL", async (t) => {
  const env = {
    PROFECTUS_MCP_ORIGIN: issuer,
    PROFECTUS_MCP_KEY: "ab".repeat(32),
    FIREBASE_API_KEY: "test-key",
    FIREBASE_PROJECT_ID: "demo-profectus",
  };
  for (const [key, value] of Object.entries(env)) {
    const original = process.env[key];
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
    process.env[key] = value;
  }
  const internal = "http://localhost/.well-known/oauth-protected-resource/mcp";
  const discovery = await handleRemoteRequest("protectedResource", new Request(internal, {
    headers: { host: "profectus.example" },
  }));
  assert.equal(discovery.status, 200);
  assert.equal((await discovery.json()).resource, resource);
  const wrongHost = await handleRemoteRequest("protectedResource", new Request(internal, {
    headers: { host: "another.example" },
  }));
  assert.equal(wrongHost.status, 404);
});

test("discovers OAuth, challenges missing or invalid credentials and rejects other origins", async (t) => {
  const { handlers, accounts, firestoreRequests } = setup(t);
  const response = await handlers.mcp(new Request(resource, {
    method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }));
  assert.equal(response.status, 401);
  assert.match(response.headers.get("www-authenticate"), /oauth-protected-resource\/mcp/);
  const metadata = await handlers.protectedResource().json();
  assert.equal(metadata.resource, resource);
  assert.deepEqual(metadata.authorization_servers, [issuer]);
  const authServer = await handlers.authorizationServer().json();
  assert.equal(authServer.issuer, issuer);
  assert.equal(authServer.authorization_response_iss_parameter_supported, true);
  assert.deepEqual(authServer.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(authServer.token_endpoint_auth_methods_supported, ["none"]);
  assert.deepEqual(authServer.grant_types_supported, ["authorization_code", "refresh_token"]);
  assert.equal((await handlers.mcp(new Request(resource, { headers: {
    authorization: `Bearer ${accounts.get("alice").idToken}`,
  } }))).status, 401);
  assert.equal((await handlers.mcp(new Request(resource, {
    headers: { origin: "https://other.example" },
  }))).status, 403);
  assert.equal(firestoreRequests.length, 0);
});

test("binds consent, issuer, resource, client, redirect and PKCE and consumes each code once", async (t) => {
  const { handlers, start, getCode, exchange, consentRequest, options, accounts, events } = setup(t);
  assert.equal((await start({ client_id: "https://unregistered.example/client.json" })).status, 400);
  assert.equal((await start({ redirect_uri: `${redirectUri}?other=true` })).status, 400);
  assert.equal((await start({ client_id: "inspector", redirect_uri: "http://127.0.0.1:6274/oauth/callback" })).status, 303);
  const badMethod = new URL((await start({ code_challenge_method: "plain" })).headers.get("location"));
  assert.equal(badMethod.searchParams.get("error"), "invalid_request");
  assert.equal(badMethod.searchParams.get("iss"), issuer);
  const started = await start();
  const flow = new URL(started.headers.get("location")).searchParams.get("flow");
  const cookieHeader = started.headers.get("set-cookie");
  assert.match(cookieHeader, /^__Host-.*; HttpOnly; SameSite=Lax;.*; Secure$/);
  const cookie = cookieHeader.split(";")[0];
  const details = await handlers.authorize(new Request(`${oauthEndpoint}?flow=${flow}`, { headers: { cookie } }));
  assert.equal((await details.json()).clientName, "ChatGPT");
  assert.equal((await handlers.completeConsent(consentRequest(flow, cookie, {
    event: "google_sign_in_started",
  }))).status, 204);
  assert.equal((await handlers.completeConsent(consentRequest(flow, cookie, {
    event: "attacker-controlled-log-input",
  }))).status, 400);
  assert.equal((await handlers.completeConsent(consentRequest(flow, "", { decision: "deny" }))).status, 400);
  assert.equal((await handlers.completeConsent(consentRequest(flow, cookie, { decision: "deny" }, "https://other.example"))).status, 403);
  const forgedIdentity = accounts.get("alice").idToken.replace("test-signature", "forged");
  assert.equal((await handlers.completeConsent(consentRequest(flow, cookie, {
    decision: "approve", idToken: forgedIdentity,
  }))).status, 401);
  assert.equal((await handlers.completeConsent(consentRequest(flow, cookie, {
    decision: "approve", idToken: accounts.get("alice").idToken, firebaseRefreshToken: accounts.get("bob").refreshToken,
  }))).status, 401);
  const denied = await handlers.completeConsent(consentRequest(flow, cookie, { decision: "deny" }));
  const errorCallback = new URL((await denied.json()).redirectTo);
  assert.equal(errorCallback.searchParams.get("error"), "access_denied");
  assert.equal(errorCallback.searchParams.get("iss"), issuer);

  const code = await getCode("alice");
  for (const [params, error] of [
    [{ resource: `${issuer}/other` }, "invalid_target"],
    [{ client_id: "inspector" }, "invalid_grant"],
    [{ redirect_uri: `${redirectUri}?other=true` }, "invalid_grant"],
    [{ code_verifier: "b".repeat(43) }, "invalid_grant"],
    [{ grant_type: "client_credentials" }, "unsupported_grant_type"],
  ]) {
    const response = await exchange(code, params);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, error);
  }
  const concurrent = await Promise.all([
    exchange(code),
    exchange(code, {}, createRemoteHandlers(options)),
  ]);
  assert.deepEqual(concurrent.map((response) => response.status).sort(), [200, 400]);
  const serializedLogs = JSON.stringify(events);
  for (const privateValue of [flow, cookie, code, verifier, "original-state", forgedIdentity, "attacker-controlled-log-input"]) {
    assert(!serializedLogs.includes(privateValue));
  }
  const callbackEvent = events.find((event) => event.stage === "callback" && event.reason === "authorization_code");
  const exchangeEvent = events.find((event) => event.outcome === "access_token_issued");
  assert.match(callbackEvent.trace, /^[\da-f]{16}$/);
  assert.equal(exchangeEvent.trace, callbackEvent.trace);
});

test("checks expiry, audience, integrity and active Firebase identity", async (t) => {
  const { handlers, options, getCode, exchange, accessToken, advance, accounts } = setup(t);
  const code = await getCode("alice");
  advance(121);
  assert.equal((await exchange(code)).status, 400);
  const access = await accessToken("alice");
  const check = (token) => handlers.mcp(new Request(resource, {
    headers: { authorization: `Bearer ${token}` },
  }));
  assert.equal((await check(access)).status, 405);
  const other = createRemoteHandlers({ ...options, issuer: "https://other.example" });
  assert.equal((await other.mcp(new Request("https://other.example/mcp", {
    headers: { authorization: `Bearer ${access}` },
  }))).status, 401);
  assert.equal((await check(`${access[0] === "A" ? "B" : "A"}${access.slice(1)}`)).status, 401);
  accounts.get("alice").enabled = false;
  assert.equal((await check(access)).status, 401);
  accounts.get("alice").enabled = true;
  advance(3301);
  assert.equal((await check(access)).status, 401);
});

test("automatically renews after the Firebase ID token expires and preserves the original user and scopes", async (t) => {
  const { handlers, options, tokensFor, refresh, advance, events, accounts } = setup(t);
  const tokens = await tokensFor("alice", { scope: "profectus:read" });
  const bearer = (token) => handlers.mcp(new Request(resource, {
    headers: { authorization: `Bearer ${token}` },
  }));
  assert.equal((await bearer(tokens.refresh_token)).status, 401);
  advance(3700);
  assert.equal((await bearer(tokens.access_token)).status, 401);
  assert.equal((await refresh(tokens.refresh_token, { client_id: "inspector" })).status, 400);
  assert.equal((await refresh(tokens.refresh_token, { resource: "https://other.example/mcp" })).status, 400);
  assert.equal((await refresh(tokens.refresh_token, { scope: "profectus:write" })).status, 400);

  const instance = createRemoteHandlers(options);
  const responses = await Promise.all([
    refresh(tokens.refresh_token, {}, instance),
    refresh(tokens.refresh_token),
  ]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 503]);
  const renewed = await responses.find((response) => response.ok).json();
  assert.notEqual(renewed.refresh_token, tokens.refresh_token);
  assert.equal(renewed.scope, "profectus:read");
  assert(!JSON.stringify(renewed).includes(accounts.get("alice").refreshToken));

  const alice = await connect(t, handlers, renewed.access_token);
  const result = await alice.callTool({ name: "get_brief", arguments: { date, uid: "bob" } });
  assert.equal(readResult(result).uid, "alice");
  assert.equal((await refresh(tokens.refresh_token)).status, 400);
  assert.equal((await refresh(renewed.refresh_token)).status, 400);
  assert.equal((await bearer(renewed.access_token)).status, 401);
  assert(events.some((entry) => entry.reason === "token_reuse"));
  assert(!JSON.stringify(events).includes(renewed.refresh_token));
});

test("ends grants after inactivity, the maximum lifetime, or Firebase revocation", async (t) => {
  const { tokensFor, refresh, advance, accounts } = setup(t);
  const idle = await tokensFor("bob");
  let active = await tokensFor("alice");
  const day = 86400;
  for (let i = 0; i < 4; i++) {
    advance(89 * day);
    const response = await refresh(active.refresh_token);
    assert.equal(response.status, 200);
    active = await response.json();
  }
  assert.equal((await refresh(idle.refresh_token)).status, 400);
  accounts.get("alice").enabled = false;
  assert.equal((await refresh(active.refresh_token)).status, 400);
  accounts.get("alice").enabled = true;
  advance(10 * day);
  assert.equal((await refresh(active.refresh_token)).status, 400);
});

test("lists annotated tools and isolates concurrent brief and quest calls by verified identity", async (t) => {
  const { handlers, accessToken, firestoreRequests, events } = setup(t);
  const [aliceToken, bobToken] = await Promise.all([
    accessToken("alice"),
    accessToken("bob", { scope: "profectus:read" }),
  ]);
  const [alice, bob] = await Promise.all([connect(t, handlers, aliceToken), connect(t, handlers, bobToken)]);
  const { tools } = await alice.listTools();
  assert.deepEqual(tools.map((tool) => [
    tool.name, tool.annotations.readOnlyHint, tool.annotations.destructiveHint, tool._meta.securitySchemes[0].scopes[0],
  ]), [
    ["get_brief", true, false, "profectus:read"],
    ["set_brief", false, true, "profectus:write"],
    ["list_quests", true, false, "profectus:read"],
    ["create_quest", false, false, "profectus:write"],
  ]);
  const call = (client, name, args = {}) => client.callTool({ name, arguments: args });
  const write = await call(alice, "set_brief", { date, body: "Alice's brief", uid: "bob" });
  assert.equal(readResult(write).uid, "alice");
  const [own, other, quest, denied] = await Promise.all([
    call(alice, "get_brief", { date }),
    call(bob, "get_brief", { date, uid: "alice" }),
    call(alice, "create_quest", { title: "Alice's quest", uid: "bob" }),
    call(bob, "set_brief", { date, body: "Should fail" }),
  ]);
  assert.equal(readResult(own).brief.body, "Alice's brief");
  assert.deepEqual(readResult(other), { ok: true, date, brief: null, uid: "bob" });
  assert.equal(readResult(quest).quest.title, "Alice's quest");
  assert.equal(denied.isError, true);
  assert.match(denied._meta["mcp/www_authenticate"][0], /insufficient_scope/);
  assert(!firestoreRequests.some(({ path, method }) => path.startsWith("users/bob/briefs/") && method === "PATCH"));
  const [aliceQuests, bobQuests] = await Promise.all([call(alice, "list_quests"), call(bob, "list_quests")]);
  assert.equal(readResult(aliceQuests).quests[0].title, "Alice's quest");
  assert.deepEqual(readResult(bobQuests).quests, []);
  const initialize = events.find((event) => event.stage === "mcp_request" && event.method === "initialize");
  assert.match(initialize.trace, /^[\da-f]{16}$/);
  assert.equal(initialize.status, 200);
});

test("preserves stdio discovery without remote OAuth metadata", async (t) => {
  const client = new Client({ name: "stdio-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["src/index.js"],
  }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name), ["get_brief", "set_brief", "list_quests", "create_quest"]);
  assert(tools.every(({ _meta }) => !_meta?.securitySchemes));
});
