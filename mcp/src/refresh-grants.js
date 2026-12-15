function grantUrl(session, id = "") {
  return new URL(
    `https://firestore.googleapis.com/v1/projects/${session.projectId}/databases/(default)/documents/users/${encodeURIComponent(session.uid)}/mcpOAuthGrants${id ? `/${id}` : ""}`,
  );
}

function grantFields(grant) {
  return {
    generationHash: { stringValue: grant.generationHash },
    expiresAt: { timestampValue: new Date(grant.expiresAt * 1000).toISOString() },
    revoked: { booleanValue: grant.revoked },
  };
}

function requestGrant(session, url, method, body) {
  return fetch(url, {
    method,
    headers: { authorization: `Bearer ${session.idToken}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
}

export async function createRefreshGrant(session, id, grant) {
  const url = grantUrl(session);
  url.searchParams.set("documentId", id);
  const response = await requestGrant(session, url, "POST", { fields: grantFields(grant) });
  if (!response.ok) throw new Error("Could not create MCP grant.");
}

export async function readRefreshGrant(session, id) {
  const response = await requestGrant(session, grantUrl(session, id), "GET");
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("Could not read MCP grant.");
  const { fields, updateTime } = await response.json();
  return {
    generationHash: fields.generationHash.stringValue,
    expiresAt: Date.parse(fields.expiresAt.timestampValue) / 1000,
    revoked: fields.revoked.booleanValue,
    updateTime,
  };
}

export async function updateRefreshGrant(session, id, grant, updateTime) {
  const document = grantUrl(session, id);
  const url = `https://firestore.googleapis.com/v1/projects/${session.projectId}/databases/(default)/documents:commit`;
  const response = await requestGrant(session, url, "POST", {
    writes: [{
      update: { name: document.pathname.slice("/v1/".length), fields: grantFields(grant) },
      currentDocument: { updateTime },
    }],
  });
  if (response.ok) return true;
  if (response.status === 404 || response.status === 409 || response.status === 412) return false;
  if (response.status === 400 && (await response.json()).error?.status === "FAILED_PRECONDITION") return false;
  throw new Error("Could not update MCP grant.");
}
