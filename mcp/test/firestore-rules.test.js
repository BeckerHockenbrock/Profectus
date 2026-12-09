import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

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
});
