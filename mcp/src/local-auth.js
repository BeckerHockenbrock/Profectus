import { homedir } from "node:os";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getFirebaseConfig } from "./firebase-config.js";

export { getFirebaseConfig } from "./firebase-config.js";

const CREDENTIALS_PATH =
  process.env.PROFECTUS_CREDENTIALS_PATH ||
  join(homedir(), ".config", "profectus", "credentials.json");

function tryLoadEnv() {
  if (typeof process.loadEnvFile !== "function") return;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "..", ".env"),
    join(here, "..", "..", "web", ".env.local"),
    ".env",
  ];
  for (const file of candidates) {
    try {
      process.loadEnvFile(file);
    } catch {
      // ignore missing files
    }
  }
}

tryLoadEnv();

export async function loadStoredCredentials() {
  try {
    const raw = await readFile(CREDENTIALS_PATH, "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed.refreshToken === "string" && parsed.refreshToken) {
      return {
        refreshToken: parsed.refreshToken,
        uid: typeof parsed.uid === "string" ? parsed.uid : null,
        email: typeof parsed.email === "string" ? parsed.email : null,
      };
    }
  } catch {
    // no stored credentials
  }
  return null;
}

export async function saveCredentials(credentials) {
  await mkdir(dirname(CREDENTIALS_PATH), { recursive: true });
  await writeFile(CREDENTIALS_PATH, `${JSON.stringify(credentials, null, 2)}\n`, {
    mode: 0o600,
  });
  return CREDENTIALS_PATH;
}

export function credentialsPath() {
  return CREDENTIALS_PATH;
}

let cachedSession = null;

export async function getUserSession() {
  if (cachedSession && cachedSession.expiresAt > Date.now() + 60_000) {
    return cachedSession;
  }

  const { apiKey, projectId } = getFirebaseConfig();
  const envToken = process.env.PROFECTUS_FIREBASE_REFRESH_TOKEN?.trim();
  const stored = envToken ? null : await loadStoredCredentials();
  const refreshToken = envToken || stored?.refreshToken;

  if (!refreshToken) {
    throw new Error(
      `No Firebase user credentials. In Profectus → Account, copy your assistant refresh token, then run: node mcp/src/login.js <token>`,
    );
  }

  const response = await fetch(`https://securetoken.googleapis.com/v1/token?key=${apiKey}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
  });

  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error?.message || `Firebase token refresh failed (${response.status})`);
  }

  const session = {
    apiKey,
    projectId,
    idToken: data.id_token,
    refreshToken: data.refresh_token || refreshToken,
    uid: data.user_id,
    expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000,
  };

  if (!envToken) {
    await saveCredentials({
      refreshToken: session.refreshToken,
      uid: session.uid,
      email: stored?.email ?? null,
      updatedAt: new Date().toISOString(),
    });
  }

  cachedSession = session;
  return session;
}
