# Profectus MCP

Profectus offers local stdio for Grok and remote Streamable HTTP for ChatGPT and other OAuth-capable MCP clients. Both transports use the same tools and Firestore operations. Firestore authorizes each operation with the signed-in user's Firebase ID token and the existing owner rules.

## Tools

| Tool | Purpose | Remote scope |
| --- | --- | --- |
| `get_brief` | Read the signed-in user's brief for a date | `profectus:read` |
| `set_brief` | Write or replace that user's brief (`body` required, optional `title` / `date`) | `profectus:write` |
| `list_quests` | List that user's quests | `profectus:read` |
| `create_quest` | Create a quest for that user | `profectus:write` |

The read tools advertise `readOnlyHint`. `set_brief` advertises `destructiveHint` because it can replace a brief. Quest creation is additive.

## Local stdio authentication

1. Sign into Profectus in the browser.
2. Open **Account → Assistant access → Copy refresh token**.
3. Save it once:

```bash
cd mcp
npm install
export FIREBASE_API_KEY=...          # same as NEXT_PUBLIC_FIREBASE_API_KEY
export FIREBASE_PROJECT_ID=...       # same as NEXT_PUBLIC_FIREBASE_PROJECT_ID
node src/login.js <paste-refresh-token>
```

Credentials are stored at `~/.config/profectus/credentials.json` and only authorize that Firebase uid. Another person repeats the same steps with their own login — their bot only touches their data.

You can also set `PROFECTUS_FIREBASE_REFRESH_TOKEN` instead of using the login file.

## Run / Grok connector

```bash
FIREBASE_API_KEY=... FIREBASE_PROJECT_ID=... npm start
```

Example Cursor / Grok **command** connector:

```json
{
  "mcpServers": {
    "profectus": {
      "command": "node",
      "args": ["/absolute/path/to/Profectus/mcp/src/index.js"],
      "env": {
        "FIREBASE_API_KEY": "your-web-api-key",
        "FIREBASE_PROJECT_ID": "your-project-id"
      }
    }
  }
}
```

Writes go to `users/{thatUserUid}/briefs/*` and `users/{thatUserUid}/quests/*` using the user's Firebase ID token, so existing Firestore owner rules are what grant permission.

## Remote deployment on Vercel

The existing Next.js app can serve `/mcp` through Node.js Route Handlers. The MCP SDK serves stateless Streamable HTTP with JSON responses, so each request can run on a different Vercel instance. OAuth code redemption uses an atomic Firestore create, so it also works across instances. The remote endpoint supports the MCP SDK v1 protocol through `2025-11-25`, including the Streamable HTTP initialization flow that ChatGPT supports. [MCP SDK v1](https://ts.sdk.modelcontextprotocol.io/) · [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) · [OpenAI MCP transport support](https://developers.openai.com/plugins/build/mcp-events)

1. Keep `web` as the Vercel project root and enable **Include source files outside of the Root Directory in the Build Step**. The Next.js install packs its local `file:../mcp` dependency using the checked-in npm settings. Use a stable HTTPS domain that external MCP clients can reach through Vercel Deployment Protection. [Vercel monorepos](https://vercel.com/docs/monorepos/monorepo-faq) · [Vercel Deployment Protection](https://vercel.com/docs/deployment-protection)
2. Configure the existing `NEXT_PUBLIC_FIREBASE_*` web settings for the target Firebase project. Add the deployment hostname to Firebase Auth's authorized domains and keep Google sign-in enabled.
3. From `web`, apply the Firestore rules with `firebase deploy --only firestore:rules --project YOUR_FIREBASE_PROJECT_ID`. A Vercel deployment does not publish Firebase rules. OAuth requires the owner-only rules for `mcpOAuthCodes` and `mcpOAuthGrants` under each user's document. Enable a Firestore TTL policy on `expiresAt` for both collection groups to clean up expired markers and grants. These records contain hashes, timestamps, and revocation state. [Firebase rules deployment](https://firebase.google.com/docs/rules/manage-deploy) · [Firestore TTL](https://firebase.google.com/docs/firestore/ttl)
4. Set the server-only environment variables below, then deploy the Next.js app.

| Variable | Value |
| --- | --- |
| `PROFECTUS_MCP_ORIGIN` | Canonical site origin, e.g. `https://profectus.example`, with no trailing slash |
| `PROFECTUS_MCP_KEY` | Secret 32-byte key encoded as 64 hex characters. Generate with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. Use the same key on every instance of the environment and a different key for each environment. Replacing it invalidates outstanding grants. |
| `PROFECTUS_MCP_CLIENTS` | Optional JSON map of preregistered public clients, e.g. `{"my-client":{"name":"My MCP client","redirectUris":["https://client.example/oauth/callback"]}}` |

For local development, set the MCP variables in `web/.env.local` with `PROFECTUS_MCP_ORIGIN=http://localhost:3000`, then run `npm ci` and `npm run dev` from `web`. To register a local public client, use its exact loopback callback with an explicit port. ChatGPT requires a reachable HTTPS URL for a direct connection.

The resource identifier and server URL are both `https://profectus.example/mcp`. An unauthenticated request returns `401` with a `WWW-Authenticate` link to `/.well-known/oauth-protected-resource/mcp`. Authorization server metadata is at `/.well-known/oauth-authorization-server`, with endpoints at `/oauth/authorize` and `/oauth/token`. A client sends the exact resource identifier at authorization and exchange, uses authorization code with S256 PKCE, and sends the OAuth bearer token on each MCP request. [MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization) · [OpenAI authentication](https://developers.openai.com/plugins/build/auth)

The user approves continuing access on the Profectus site using the existing Google sign-in. Remote clients receive an access token valid for up to 55 minutes and an opaque Profectus refresh token. Each successful refresh rotates that token and resets the 90-day inactivity window. A connection lasts up to one year from approval, subject to Firebase account status and grant revocation. Firebase credentials are encrypted in Profectus tokens and are never returned in plaintext. Keep local Grok credentials out of Vercel and ChatGPT settings. Existing access-only connections need to reconnect once to receive a refresh token. [OpenAI authentication](https://developers.openai.com/plugins/build/auth) · [OAuth refresh token protection](https://www.rfc-editor.org/rfc/rfc9700.html#name-refresh-token-protection)

## ChatGPT plugin configuration

1. In [ChatGPT Plugins](https://chatgpt.com/plugins), select **Add custom MCP server** and set the server URL to `https://profectus.example/mcp`. Workspace policies may control access to this menu.
2. Select OAuth. Use the **Client ID Metadata Document (CIMD)** mode if prompted. The server accepts ChatGPT's stable client ID `https://chatgpt.com/oauth/client.json` and callback `https://chatgpt.com/connector_platform_oauth_redirect`. It uses public-client PKCE with token endpoint method `none`.
3. Create the plugin, sign in with Google when prompted, and allow the requested Profectus scopes. Review the discovered tools and test a read and a write in a test account. [OpenAI connection instructions](https://developers.openai.com/plugins/deploy/connect-chatgpt) · [ChatGPT client metadata](https://chatgpt.com/oauth/client.json)

For a packaged plugin, the remote entry in `mcp.json` is:

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  "mcpServers": {
    "profectus": {
      "type": "streamable-http",
      "url": "https://profectus.example/mcp",
      "extensions": {
        "com.openai": {
          "auth": {
            "type": "oauth",
            "authorizationUrl": "https://profectus.example/oauth/authorize",
            "tokenUrl": "https://profectus.example/oauth/token",
            "client": { "mode": "cimd" },
            "baseScopes": ["profectus:read", "profectus:write"]
          }
        }
      }
    }
  }
}
```

[OpenAI plugin packaging](https://developers.openai.com/plugins/build/plugins) · [OpenAI authentication](https://developers.openai.com/plugins/build/auth)

### Diagnosing a connection

Filter Vercel runtime logs for `profectus_mcp_oauth`. The `trace` field correlates a consent request with Firebase verification, the callback, token exchange, and authenticated MCP initialization. Logs use fixed stage and outcome labels, and exclude credentials, tokens, codes, cookies, and account details.

- If the flow stops before `approval_received`, check the consent page and any Google sign-in prompt.
- If `token_exchange` logs `firestore_marker_permission_denied`, verify that the code-redemption rule is published in the same Firebase project the app uses.
- An expired access token can be renewed at `/oauth/token` with `grant_type=refresh_token` and the original `client_id`. The client must retain the replacement refresh token from each successful response. The `token_refresh` logs distinguish rotation from expired or revoked grants and temporary failures. An old access-only connection or a revoked grant requires a new authorization.

## Tests

Run `npm test` in `mcp` for OAuth validation, parallel user isolation, MCP tool discovery, read/write tools and stdio compatibility. The suite uses a fake Firebase REST backend by default. To reproduce code exchange against the prior and current Firestore rules, test the complete path with both emulators using the command below from `web`:

```sh
firebase emulators:exec --only auth,firestore --project demo-profectus "npm --prefix ../mcp test"
```
