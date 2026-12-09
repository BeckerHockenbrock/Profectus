"use client";

import { useEffect, useState } from "react";
import { useAuthUser } from "@/features/auth/hooks/use-auth-user";

type Consent = { clientName: string; scopes: string[] };

export function ConsentForm({ flow }: { flow: string }) {
  const { user, authError, signIn, isConfigured } = useAuthUser();
  const [consent, setConsent] = useState<Consent | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    async function loadConsent() {
      try {
        const response = await fetch(`/oauth/authorize?flow=${encodeURIComponent(flow)}`, {
          signal: controller.signal,
        });
        if (!response.ok) throw new Error();
        setConsent(await response.json());
      } catch {
        if (!controller.signal.aborted) {
          setError("This connection request has expired. Start again from your assistant.");
        }
      }
    }
    void loadConsent();
    return () => controller.abort();
  }, [flow]);

  async function finish(decision: "approve" | "deny") {
    setPending(true);
    setError("");
    try {
      const idToken = decision === "approve" ? await user?.getIdToken(true) : undefined;
      const response = await fetch("/oauth/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ flow, decision, idToken }),
      });
      if (!response.ok) throw new Error();
      const { redirectTo } = await response.json();
      window.location.assign(redirectTo);
    } catch {
      setError("Could not finish connecting. Try again from your assistant.");
      setPending(false);
    }
  }

  return (
    <main className="authShell">
      <section className="authCard" aria-labelledby="consent-heading">
        <div className="authCardCopy">
          <h1 id="consent-heading">Connect to Profectus</h1>
          {error || authError ? <p className="formError" role="alert">{error || authError}</p> : null}
          {consent ? (
            <>
              <p><strong>{consent.clientName}</strong> is requesting access to your Profectus account.</p>
              <ul>
                {consent.scopes.includes("profectus:read") && <li>Read your daily briefs and quests</li>}
                {consent.scopes.includes("profectus:write") && <li>Create quests and write or replace daily briefs</li>}
              </ul>
              {user && <p>Signed in as {user.email || user.displayName || "your Profectus account"}.</p>}
              {user ? (
                <button className="signInButton" disabled={pending} onClick={() => void finish("approve")}>
                  Allow access
                </button>
              ) : (
                <button className="signInButton" disabled={!isConfigured || user === undefined || pending}
                  onClick={() => void signIn()}>
                  Continue with Google
                </button>
              )}
              <p><button className="accountTextButton" disabled={pending} onClick={() => void finish("deny")}>
                Deny access
              </button></p>
            </>
          ) : !error && <p role="status">Loading connection request…</p>}
        </div>
      </section>
    </main>
  );
}
