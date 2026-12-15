export async function verifyFirebaseSession(idToken, { projectId, apiKey }, now) {
  if (typeof idToken !== "string" || idToken.length > 8192) return null;
  const segments = idToken.split(".");
  if (segments.length !== 3) return null;

  let claims;
  try {
    claims = JSON.parse(Buffer.from(segments[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (claims?.aud !== projectId || claims.iss !== `https://securetoken.google.com/${projectId}`
      || !Number.isSafeInteger(claims.exp) || claims.exp <= now
      || !Number.isSafeInteger(claims.auth_time) || claims.auth_time > now + 5
      || typeof claims.sub !== "string" || !/^[^/]{1,128}$/.test(claims.sub)
      || claims.sub === "." || claims.sub === ".."
      || claims.firebase?.sign_in_provider !== "google.com") return null;

  // Firebase validates the original token. The decoded claims alone confer no identity.
  const url = new URL("https://identitytoolkit.googleapis.com/v1/accounts:lookup");
  url.searchParams.set("key", apiKey);
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ idToken }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  const data = await response.json();
  if (!response.ok) {
    const invalidIdentity = ["INVALID_ID_TOKEN", "TOKEN_EXPIRED", "USER_DISABLED", "USER_NOT_FOUND"];
    if (invalidIdentity.includes(data.error?.message)) return null;
    throw new Error("Firebase Auth could not verify the account.");
  }
  const account = data.users?.[0];
  if (account?.localId !== claims.sub || account.disabled
      || claims.auth_time < Number(account.validSince ?? 0)) return null;
  return { projectId, idToken, uid: account.localId, expiresAt: claims.exp, authTime: claims.auth_time };
}

export async function refreshFirebaseSession(refreshToken, config, now) {
  if (typeof refreshToken !== "string" || refreshToken.length === 0 || refreshToken.length > 4096) return null;
  const url = new URL("https://securetoken.googleapis.com/v1/token");
  url.searchParams.set("key", config.apiKey);
  const response = await fetch(url, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  const data = await response.json();
  if (!response.ok) {
    const invalidGrant = ["TOKEN_EXPIRED", "USER_DISABLED", "USER_NOT_FOUND", "INVALID_REFRESH_TOKEN", "INVALID_GRANT", "PROJECT_NUMBER_MISMATCH"];
    if (invalidGrant.includes(data.error?.message)) return null;
    throw new Error("Firebase Auth could not renew the session.");
  }
  const session = await verifyFirebaseSession(data.id_token, config, now);
  return session && { ...session, firebaseRefreshToken: data.refresh_token || refreshToken };
}
