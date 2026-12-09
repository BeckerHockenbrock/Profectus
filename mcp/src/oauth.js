import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { verifyFirebaseSession } from "./firebase-identity.js";
import { consumeAuthorizationCode } from "./firebase.js";
import { writeOAuthDiagnostic } from "./oauth-diagnostics.js";
import { READ_SCOPE, WRITE_SCOPE } from "./server.js";

const CHATGPT_CLIENT_ID = "https://chatgpt.com/oauth/client.json";
const CHATGPT_REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
const SCOPES = [READ_SCOPE, WRITE_SCOPE];
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const FLOW_ID = /^[A-Za-z0-9_-]{32}$/;
const FLOW_LIFETIME = 600;
const CODE_LIFETIME = 120;
const ACCESS_LIFETIME = 3300;
const NO_STORE = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
const CONSENT_EVENTS = new Set([
  "google_sign_in_started", "google_sign_in_failed", "google_sign_in_completed",
  "consent_submitted", "credential_failed",
]);

function json(body, status = 200, headers = {}) {
  return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

function redirect(location, headers = {}) {
  return new Response(null, { status: 303, headers: { ...NO_STORE, Location: location, ...headers } });
}

function oauthError(error, status = 400) {
  return json({ error }, status);
}

function formValue(params, name) {
  return params.getAll(name).length === 1 ? params.get(name) : null;
}

function validRedirect(uri) {
  if (typeof uri !== "string" || uri.length > 512) return false;
  try {
    const url = new URL(uri);
    const loopback = ["127.0.0.1", "[::1]"].includes(url.hostname);
    return !url.hash && !url.username && !url.password
      && (url.protocol === "https:" || (loopback && url.protocol === "http:" && !!url.port));
  } catch {
    return false;
  }
}

export function createOAuth({
  issuer, key, firebaseConfig, clients = {}, clock = Date.now, diagnostic = writeOAuthDiagnostic,
}) {
  const resource = `${issuer}/mcp`;
  const metadataUrl = `${issuer}/.well-known/oauth-protected-resource/mcp`;
  const secure = issuer.startsWith("https:");
  const now = () => Math.floor(clock() / 1000);

  function log(stage, outcome, reason, trace) {
    diagnostic({ stage, outcome, reason, trace });
  }

  // Log only a short, non-redeemable correlation ID and server-controlled labels.
  function flowHash(flow) {
    return createHash("sha256").update(flow).digest("hex");
  }

  function seal(purpose, claims) {
    // Purpose and deployment binding keep codes, browser transactions and access tokens separate.
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(`profectus-mcp:v1:${purpose}:${resource}`));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(claims)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
  }

  function unseal(purpose, value) {
    if (typeof value !== "string" || value.length > 14_000 || !/^[\w-]+$/.test(value)) return null;
    try {
      const data = Buffer.from(value, "base64url");
      const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
      cipher.setAAD(Buffer.from(`profectus-mcp:v1:${purpose}:${resource}`));
      cipher.setAuthTag(data.subarray(12, 28));
      const claims = JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]));
      return claims.exp > now() ? claims : null;
    } catch {
      return null;
    }
  }

  function challenge(scope = SCOPES.join(" "), error) {
    const fields = [`resource_metadata="${metadataUrl}"`, `scope="${scope}"`];
    if (error) fields.push(`error="${error}"`);
    return `Bearer ${fields.join(", ")}`;
  }

  // CIMD is allowlisted to a single official URL. Other clients use exact preregistered redirects.
  async function getClient(clientId, redirectUri) {
    if (!validRedirect(redirectUri)) return null;
    if (clientId === CHATGPT_CLIENT_ID) {
      if (redirectUri !== CHATGPT_REDIRECT) return null;
      const response = await fetch(CHATGPT_CLIENT_ID, {
        redirect: "error", signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error("ChatGPT client metadata is unavailable.");
      const metadata = await response.json();
      const methods = metadata.token_endpoint_auth_methods_supported
        ?? [metadata.token_endpoint_auth_method ?? "none"];
      return metadata.client_id === clientId
        && metadata.redirect_uris?.includes(redirectUri)
        && metadata.response_types?.includes("code")
        && methods.includes("none") ? { name: "ChatGPT" } : null;
    }
    const client = Object.hasOwn(clients, clientId) ? clients[clientId] : null;
    return client?.redirectUris.includes(redirectUri) ? client : null;
  }

  function authorizationResponse({ redirectUri, state }, result) {
    const url = new URL(redirectUri);
    for (const [key, value] of Object.entries({ ...result, iss: issuer, state })) {
      if (value !== null) url.searchParams.set(key, value);
    }
    return url.href;
  }

  function cookieName(flow) {
    return `${secure ? "__Host-" : ""}profectus-mcp-${flow}`;
  }

  function flowCookie(flow, value, maxAge) {
    return `${cookieName(flow)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  }

  function readFlow(request, flow) {
    if (!FLOW_ID.test(flow ?? "")) return null;
    const prefix = `${cookieName(flow)}=`;
    const cookie = request.headers.get("cookie")?.split(";").map((value) => value.trim())
      .find((value) => value.startsWith(prefix));
    const claims = unseal("consent", cookie?.slice(prefix.length));
    return claims?.flow === flow ? claims : null;
  }

  async function authorize(request) {
    const query = new URL(request.url).searchParams;
    const flow = formValue(query, "flow");
    if (flow !== null) {
      const consent = readFlow(request, flow);
      log("consent_details", consent ? "served" : "rejected",
        consent ? undefined : "missing_or_invalid_flow_cookie",
        FLOW_ID.test(flow) ? flowHash(flow).slice(0, 16) : undefined);
      return consent ? json({ clientName: consent.clientName, scopes: consent.scopes })
        : oauthError("invalid_request");
    }

    const clientId = formValue(query, "client_id");
    const redirectUri = formValue(query, "redirect_uri");
    if (!clientId || clientId.length > 200 || !redirectUri) {
      log("authorization", "rejected", "missing_client_or_redirect");
      return oauthError("invalid_request");
    }
    let client;
    try {
      client = await getClient(clientId, redirectUri);
    } catch {
      log("client_metadata", "failed", "cimd_unavailable");
      return oauthError("temporarily_unavailable", 503);
    }
    if (!client) {
      log("client_metadata", "rejected", "unregistered_client_or_redirect");
      return oauthError("invalid_client");
    }
    log("client_metadata", "validated", clientId === CHATGPT_CLIENT_ID ? "chatgpt_cimd" : "preregistered");

    const state = formValue(query, "state");
    if ((state?.length ?? 0) > 512 || query.getAll("state").length > 1) {
      log("authorization", "rejected", "invalid_state");
      return oauthError("invalid_request");
    }
    const callback = { redirectUri, state };
    const deny = (error, reason = error) => {
      log("authorization", "rejected", reason);
      return redirect(authorizationResponse(callback, { error }));
    };
    if (formValue(query, "response_type") !== "code") return deny("unsupported_response_type");
    if (formValue(query, "resource") !== resource) return deny("invalid_target");
    const codeChallenge = formValue(query, "code_challenge");
    if (!PKCE_CHALLENGE.test(codeChallenge ?? "")
        || formValue(query, "code_challenge_method") !== "S256") return deny("invalid_request", "invalid_pkce_challenge");

    const requestedScope = formValue(query, "scope");
    const scopes = requestedScope ? [...new Set(requestedScope.split(" "))] : SCOPES;
    if (query.getAll("scope").length > 1 || !scopes.every((scope) => SCOPES.includes(scope))) {
      return deny("invalid_scope");
    }

    const flowId = randomBytes(24).toString("base64url");
    const consent = seal("consent", {
      flow: flowId, clientId, clientName: client.name, redirectUri, state, codeChallenge,
      scopes, exp: now() + FLOW_LIFETIME,
    });
    log("authorization", "redirected_to_consent", undefined, flowHash(flowId).slice(0, 16));
    return redirect(`${issuer}/oauth/consent?flow=${flowId}`, {
      "Set-Cookie": flowCookie(flowId, consent, FLOW_LIFETIME),
    });
  }

  async function completeConsent(request) {
    if (request.headers.get("origin") !== issuer) {
      log("consent", "rejected", "invalid_origin");
      return oauthError("invalid_request", 403);
    }
    if (request.headers.get("content-type")?.split(";")[0] !== "application/json") {
      log("consent", "rejected", "invalid_content_type");
      return oauthError("invalid_request");
    }
    const body = await request.json().catch(() => null);
    const consent = readFlow(request, typeof body?.flow === "string" ? body.flow : null);
    if (!consent) {
      log("consent", "rejected", "missing_or_invalid_flow_cookie");
      return oauthError("invalid_request");
    }
    const id = flowHash(consent.flow);
    const trace = id.slice(0, 16);
    if (body.event !== undefined) {
      if (!CONSENT_EVENTS.has(body.event)) return oauthError("invalid_request");
      log("consent_browser", body.event, undefined, trace);
      return new Response(null, { status: 204, headers: NO_STORE });
    }
    if (!["approve", "deny"].includes(body.decision)) {
      log("consent", "rejected", "invalid_decision", trace);
      return oauthError("invalid_request");
    }

    let result = { error: "access_denied" };
    log("consent", body.decision === "approve" ? "approval_received" : "denied", undefined, trace);
    if (body.decision === "approve") {
      let session;
      try {
        session = await verifyFirebaseSession(body.idToken, firebaseConfig, now());
      } catch {
        log("firebase_identity", "failed", "lookup_unavailable", trace);
        return oauthError("temporarily_unavailable", 503);
      }
      if (!session) {
        log("firebase_identity", "rejected", "invalid_firebase_session", trace);
        return oauthError("invalid_token", 401);
      }
      log("firebase_identity", "validated", undefined, trace);
      const { clientId, redirectUri, codeChallenge, scopes } = consent;
      const exp = Math.min(now() + CODE_LIFETIME, session.expiresAt);
      result = {
        code: seal("code", {
          clientId, redirectUri, codeChallenge, scopes, idToken: session.idToken,
          uid: session.uid, id,
          firebaseExp: session.expiresAt, exp,
        }),
      };
    }
    log("callback", "issued", body.decision === "approve" ? "authorization_code" : "access_denied", trace);
    return json({ redirectTo: authorizationResponse(consent, result) }, 200, {
      "Set-Cookie": flowCookie(consent.flow, "", 0),
    });
  }

  async function exchange(request) {
    log("token_exchange", "received");
    function reject(error, reason = error, trace, status = 400) {
      log("token_exchange", "rejected", reason, trace);
      return oauthError(error, status);
    }
    if (request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded") {
      return reject("invalid_request", "invalid_content_type");
    }
    const body = new URLSearchParams(await request.text());
    if (formValue(body, "grant_type") !== "authorization_code") return reject("unsupported_grant_type");
    if (request.headers.has("authorization") || body.has("client_secret") || body.has("client_assertion")) {
      return reject("invalid_client", "unsupported_client_authentication");
    }
    if (formValue(body, "resource") !== resource) return reject("invalid_target");

    const code = unseal("code", formValue(body, "code"));
    if (!code) return reject("invalid_grant", "missing_invalid_or_expired_code");
    const trace = code.id.slice(0, 16);
    const verifier = formValue(body, "code_verifier");
    if (code.clientId !== formValue(body, "client_id") || code.redirectUri !== formValue(body, "redirect_uri")) {
      return reject("invalid_grant", "client_or_redirect_mismatch", trace);
    }
    if (!PKCE_VERIFIER.test(verifier ?? "")
        || createHash("sha256").update(verifier).digest("base64url") !== code.codeChallenge) {
      return reject("invalid_grant", "pkce_verification_failed", trace);
    }

    const { idToken, uid, id, scopes } = code;
    const session = { projectId: firebaseConfig.projectId, idToken, uid };
    const redemption = await consumeAuthorizationCode(session, id, code.exp + 300).catch(() => "unavailable");
    if (redemption === "already_used") return reject("invalid_grant", "code_already_used", trace);
    if (redemption !== "created") {
      const reason = redemption === "permission_denied" ? "firestore_marker_permission_denied" : "firestore_marker_unavailable";
      return reject("temporarily_unavailable", reason, trace, 503);
    }

    const issuedAt = now();
    const exp = Math.min(issuedAt + ACCESS_LIFETIME, code.firebaseExp);
    if (code.exp <= issuedAt || exp <= issuedAt) return reject("invalid_grant", "expired_during_exchange", trace);
    log("token_exchange", "access_token_issued", undefined, trace);
    return json({
      access_token: seal("access", { idToken, uid, scopes, exp, trace }),
      token_type: "Bearer",
      expires_in: exp - issuedAt,
      scope: scopes.join(" "),
    }, 200, { Pragma: "no-cache" });
  }

  async function authenticate(header) {
    const token = /^Bearer ([\w-]+)$/i.exec(header ?? "")?.[1];
    const access = unseal("access", token);
    if (!access) return null;
    const session = await verifyFirebaseSession(access.idToken, firebaseConfig, now());
    return session?.uid === access.uid ? { ...session, scopes: access.scopes, trace: access.trace } : null;
  }

  return {
    authorize, completeConsent, exchange, authenticate, challenge,
    protectedResource: () => {
      log("protected_resource_discovery", "served");
      return json({
        resource, authorization_servers: [issuer], scopes_supported: SCOPES,
        bearer_methods_supported: ["header"],
      }, 200, { "Access-Control-Allow-Origin": "*" });
    },
    authorizationServer: () => {
      log("authorization_server_discovery", "served");
      return json({
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        scopes_supported: SCOPES,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      }, 200, { "Access-Control-Allow-Origin": "*" });
    },
  };
}
