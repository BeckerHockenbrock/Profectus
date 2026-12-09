import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { getFirebaseConfig } from "./firebase-config.js";
import { createOAuth } from "./oauth.js";
import { writeOAuthDiagnostic } from "./oauth-diagnostics.js";
import { createMcpServer } from "./server.js";

const MCP_DIAGNOSTIC_METHODS = new Set(["initialize", "notifications/initialized", "tools/list", "tools/call"]);

export function createRemoteHandlers(options) {
  const { diagnostic = writeOAuthDiagnostic } = options;
  const oauth = createOAuth({ ...options, diagnostic });

  async function mcp(request) {
    const origin = request.headers.get("origin");
    if (origin && origin !== options.issuer) {
      diagnostic({ stage: "mcp_authentication", outcome: "rejected", reason: "invalid_origin" });
      return new Response(null, { status: 403 });
    }

    const authorization = request.headers.get("authorization");
    const session = await oauth.authenticate(authorization);
    if (!session) {
      diagnostic({
        stage: "mcp_authentication", outcome: "challenged",
        reason: authorization ? "invalid_token" : "missing_token",
      });
      return new Response(null, {
        status: 401,
        headers: {
          "Cache-Control": "no-store",
          "WWW-Authenticate": oauth.challenge(undefined, authorization ? "invalid_token" : undefined),
        },
      });
    }

    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } });
    }

    const server = createMcpServer(() => session, { challenge: oauth.challenge });
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    try {
      await server.connect(transport);
      const handleMessage = transport.onmessage;
      let mcpMethod;
      transport.onmessage = (message, extra) => {
        if (MCP_DIAGNOSTIC_METHODS.has(message.method)) mcpMethod = message.method;
        handleMessage?.(message, extra);
      };
      const response = await transport.handleRequest(request);
      diagnostic({
        stage: "mcp_request", outcome: "handled", method: mcpMethod,
        status: response.status, trace: session.trace,
      });
      response.headers.set("Cache-Control", "no-store");
      return response;
    } finally {
      await server.close();
    }
  }

  return {
    mcp,
    authorizationServer: oauth.authorizationServer,
    protectedResource: oauth.protectedResource,
    authorize: oauth.authorize,
    completeConsent: oauth.completeConsent,
    exchange: oauth.exchange,
  };
}

function fromEnvironment() {
  const issuer = process.env.PROFECTUS_MCP_ORIGIN;
  const encodedKey = process.env.PROFECTUS_MCP_KEY;
  if (!issuer && !encodedKey) return null;

  const url = new URL(issuer);
  if (url.origin !== issuer || (url.protocol !== "https:"
      && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new Error("Invalid PROFECTUS_MCP_ORIGIN.");
  }
  if (!/^[\da-f]{64}$/i.test(encodedKey ?? "")) throw new Error("Invalid PROFECTUS_MCP_KEY.");

  const clients = JSON.parse(process.env.PROFECTUS_MCP_CLIENTS || "{}");
  if (!clients || Array.isArray(clients) || typeof clients !== "object"
      || !Object.values(clients).every((client) => typeof client?.name === "string"
        && client.name.length > 0 && client.name.length <= 80 && Array.isArray(client.redirectUris)
        && client.redirectUris.every((uri) => typeof uri === "string"))) {
    throw new Error("Invalid PROFECTUS_MCP_CLIENTS.");
  }
  return createRemoteHandlers({
    issuer, key: Buffer.from(encodedKey, "hex"), clients, firebaseConfig: getFirebaseConfig(),
  });
}

export async function handleRemoteRequest(handler, request) {
  try {
    const handlers = fromEnvironment();
    if (!handlers) return new Response(null, { status: 404 });
    // Next.js can give Request.url an internal hostname. Build OAuth URLs from configuration.
    const host = request.headers.get("host") ?? new URL(request.url).host;
    if (host !== new URL(process.env.PROFECTUS_MCP_ORIGIN).host) {
      return new Response(null, { status: 404 });
    }
    return await handlers[handler](request);
  } catch {
    writeOAuthDiagnostic({ stage: "remote_handler", outcome: "failed", handler });
    return Response.json({ error: "temporarily_unavailable" }, {
      status: 503, headers: { "Cache-Control": "no-store" },
    });
  }
}
