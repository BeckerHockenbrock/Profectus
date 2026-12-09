function encodeValue(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") {
    if (Number.isInteger(value)) return { integerValue: String(value) };
    return { doubleValue: value };
  }
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map(encodeValue) } };
  }
  if (typeof value === "object") {
    const fields = {};
    for (const [key, nested] of Object.entries(value)) {
      fields[key] = encodeValue(nested);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(value) };
}

function decodeValue(node) {
  if (!node || typeof node !== "object") return null;
  if ("stringValue" in node) return node.stringValue;
  if ("booleanValue" in node) return node.booleanValue;
  if ("integerValue" in node) return Number(node.integerValue);
  if ("doubleValue" in node) return Number(node.doubleValue);
  if ("nullValue" in node) return null;
  if ("arrayValue" in node) return (node.arrayValue.values || []).map(decodeValue);
  if ("mapValue" in node) {
    const out = {};
    for (const [key, nested] of Object.entries(node.mapValue.fields || {})) {
      out[key] = decodeValue(nested);
    }
    return out;
  }
  return null;
}

function decodeDocument(doc) {
  if (!doc) return null;
  const fields = {};
  for (const [key, nested] of Object.entries(doc.fields || {})) {
    fields[key] = decodeValue(nested);
  }
  const parts = String(doc.name || "").split("/");
  return { id: parts[parts.length - 1] || "", ...fields };
}

function encodeFields(data) {
  const fields = {};
  for (const [key, value] of Object.entries(data)) {
    fields[key] = encodeValue(value);
  }
  return fields;
}

async function firestore(session, path, { method = "GET", body, query } = {}) {
  const url = new URL(
    `https://firestore.googleapis.com/v1/projects/${session.projectId}/databases/(default)/documents/${path}`,
  );
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
  }

  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${session.idToken}`,
      "content-type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Firestore returned non-JSON (${response.status}): ${text.slice(0, 200)}`);
  }

  if (!response.ok) {
    if (response.status === 404) return null;
    throw new Error(data.error?.message || `Firestore error (${response.status})`);
  }

  return data;
}

export async function getBrief(session, date) {
  const doc = await firestore(session, `users/${encodeURIComponent(session.uid)}/briefs/${date}`);
  if (!doc) return { ok: true, date, brief: null, uid: session.uid };
  return { ok: true, date, brief: decodeDocument(doc), uid: session.uid };
}

export async function setBrief(session, { date, title = "", body }) {
  const updatedAt = Date.now();
  const payload = {
    title,
    body,
    updatedAt,
    updatedBy: "bot",
  };

  const saved = await firestore(session, `users/${encodeURIComponent(session.uid)}/briefs/${date}`, {
    method: "PATCH",
    body: {
      fields: encodeFields(payload),
    },
  });

  return {
    ok: true,
    uid: session.uid,
    brief: decodeDocument(saved) || { id: date, ...payload },
  };
}

export async function listQuests(session, { completed, limit = 50 } = {}) {
  const pageSize = Math.min(Math.max(Number(limit) || 50, 1), 200);

  // Structured query keeps filtering server-side when possible.
  const filters = [];
  if (typeof completed === "boolean") {
    filters.push({
      fieldFilter: {
        field: { fieldPath: "completed" },
        op: "EQUAL",
        value: { booleanValue: completed },
      },
    });
  }

  const response = await fetch(
    `https://firestore.googleapis.com/v1/projects/${session.projectId}/databases/(default)/documents/users/${encodeURIComponent(session.uid)}:runQuery`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${session.idToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: "quests" }],
          ...(filters.length
            ? {
                where:
                  filters.length === 1
                    ? filters[0]
                    : { compositeFilter: { op: "AND", filters } },
              }
            : {}),
          orderBy: [{ field: { fieldPath: "createdAt" }, direction: "DESCENDING" }],
          limit: pageSize,
        },
      }),
    },
  );

  const rows = await response.json();
  if (!response.ok) {
    throw new Error(rows.error?.message || `Quest query failed (${response.status})`);
  }

  const quests = (Array.isArray(rows) ? rows : [])
    .map((row) => (row.document ? decodeDocument(row.document) : null))
    .filter(Boolean)
    .map((quest) => ({
      id: quest.id,
      title: String(quest.title ?? ""),
      description: String(quest.description ?? ""),
      category: String(quest.category ?? "General"),
      dueDate: String(quest.dueDate ?? ""),
      completed: Boolean(quest.completed),
      focusMinutes: Number(quest.focusMinutes ?? 0),
      createdAt: Number(quest.createdAt ?? 0),
      order: typeof quest.order === "number" ? quest.order : undefined,
    }));

  return { ok: true, uid: session.uid, quests };
}

export async function createQuest(session, { title, description = "", category = "General", dueDate = "" }) {
  const cleanTitle = String(title || "").trim();
  const cleanCategory = String(category || "General").trim().slice(0, 80) || "General";
  const cleanDescription = String(description || "").trim().slice(0, 1000);
  const cleanDueDate = String(dueDate || "").trim();

  if (!cleanTitle || cleanTitle.length > 160) {
    throw new Error("title is required and must be <= 160 characters");
  }
  if (cleanDueDate && !/^\d{4}-\d{2}-\d{2}$/.test(cleanDueDate)) {
    throw new Error("dueDate must be YYYY-MM-DD or empty");
  }

  const existing = await listQuests(session, { limit: 50 });
  const minOrder = existing.quests.reduce(
    (min, quest) => Math.min(min, typeof quest.order === "number" ? quest.order : 0),
    0,
  );
  const createdAt = Date.now();

  const created = await firestore(session, `users/${encodeURIComponent(session.uid)}/quests`, {
    method: "POST",
    body: {
      fields: encodeFields({
        title: cleanTitle,
        description: cleanDescription,
        category: cleanCategory,
        dueDate: cleanDueDate,
        completed: false,
        focusMinutes: 0,
        order: minOrder - 1,
        createdAt,
        subtasks: [],
      }),
    },
  });

  const quest = decodeDocument(created);
  return {
    ok: true,
    uid: session.uid,
    quest: {
      id: quest?.id,
      title: cleanTitle,
      description: cleanDescription,
      category: cleanCategory,
      dueDate: cleanDueDate,
      completed: false,
      focusMinutes: 0,
      createdAt,
      order: minOrder - 1,
    },
  };
}

export function todayUtcDateId() {
  return new Date().toISOString().slice(0, 10);
}

export function isValidDateId(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export async function consumeAuthorizationCode(session, codeId, expiresAt) {
  const url = new URL(
    `https://firestore.googleapis.com/v1/projects/${session.projectId}/databases/(default)/documents/users/${encodeURIComponent(session.uid)}/mcpOAuthCodes`,
  );
  url.searchParams.set("documentId", codeId);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${session.idToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      fields: { expiresAt: { timestampValue: new Date(expiresAt * 1000).toISOString() } },
    }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });

  if (response.ok) return "created";
  if (response.status === 409) return "already_used";
  if (response.status === 403) return "permission_denied";
  return "unavailable";
}
