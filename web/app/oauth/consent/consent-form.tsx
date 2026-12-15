"use client";

import { useEffect, useState } from "react";
import type { User } from "firebase/auth";
import { useAuthUser } from "@/features/auth/hooks/use-auth-user";

type Consent = { clientName: string; scopes: string[] };
type Pending = "google" | "approval" | "denial" | null;
type ConsentEvent = "google_sign_in_started" | "google_sign_in_failed" | "google_sign_in_completed"
  | "consent_submitted" | "credential_failed";

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function ConsentForm({ flow }: { flow: string }) {
  const { user, authError, signIn, isConfigured } = useAuthUser();
  const [consent, setConsent] = useState<Consent | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<Pending>(null);
  const [returnUrl, setReturnUrl] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    async function loadConsent() {
      try {
        const response = await fetch(`/oauth/authorize?flow=${encodeURIComponent(flow)}`, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
        });
        if (!response.ok) {
          if (!controller.signal.aborted) {
            setError(response.status === 400
              ? "This connection request has expired. Start again from your assistant."
              : "Profectus could not load this request. Try again from your assistant.");
          }
          return;
        }
        setConsent(await response.json());
      } catch {
        if (!controller.signal.aborted) {
          setError("Profectus could not load this request. Try again from your assistant.");
        }
      }
    }
    void loadConsent();
    return () => controller.abort();
  }, [flow]);

  function report(event: ConsentEvent) {
    void fetch("/oauth/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ flow, event }),
      keepalive: true,
    }).catch(() => {});
  }

  async function finish(decision: "approve" | "deny", account?: User) {
    setPending(decision === "approve" ? "approval" : "denial");
    let idToken: string | undefined;
    if (account) {
      try {
        idToken = await withTimeout(account.getIdToken(), 15_000);
      } catch {
        report("credential_failed");
        setError("Could not verify your Google session. Try again.");
        setPending(null);
        return;
      }
    }
    report("consent_submitted");
    try {
      const response = await fetch("/oauth/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ flow, decision, idToken, firebaseRefreshToken: account?.refreshToken }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) {
        if (response.status === 401) {
          setError("Profectus could not verify this Google session. Sign in to Profectus again and retry.");
        } else if (response.status === 400) {
          setError("This connection request has expired. Start again from your assistant.");
        } else {
          setError("Profectus could not finish connecting. Try again from your assistant.");
        }
        return;
      }
      const { redirectTo } = await response.json();
      setReturnUrl(redirectTo);
      window.location.assign(redirectTo);
    } catch {
      setError("Profectus could not finish connecting. Try again from your assistant.");
    } finally {
      setPending(null);
    }
  }

  async function approve() {
    setError("");
    if (user) {
      await finish("approve", user);
      return;
    }
    setPending("google");
    report("google_sign_in_started");
    try {
      // Use the identity returned by the popup instead of waiting for the auth observer.
      const account = await withTimeout(signIn(), 120_000);
      if (account) {
        report("google_sign_in_completed");
        await finish("approve", account);
        return;
      }
    } catch {
      setError("Google sign-in did not finish. Try again.");
    }
    report("google_sign_in_failed");
    setPending(null);
  }

  return (
    <main className="authShell">
      <section className="authCard" aria-labelledby="consent-heading">
        <div className="authCardCopy">
          <h1 id="consent-heading">Connect to Profectus</h1>
          {error || authError ? <p className="formError" role="alert">{error || authError}</p> : null}
          {consent && returnUrl ? (
            <p role="status"><a className="signInButton" href={returnUrl}>Return to {consent.clientName}</a></p>
          ) : consent ? (
            <>
              <p><strong>{consent.clientName}</strong> is requesting access to your Profectus account.</p>
              <p>Access renews while you use this connection, for up to one year.</p>
              <ul>
                {consent.scopes.includes("profectus:read") && <li>Read your daily briefs and quests</li>}
                {consent.scopes.includes("profectus:write") && <li>Create quests and write or replace daily briefs</li>}
              </ul>
              {user && <p>Signed in as {user.email || user.displayName || "your Profectus account"}.</p>}
              <button className="signInButton" disabled={!isConfigured || user === undefined || pending !== null}
                onClick={() => void approve()}>
                {user ? "Allow access" : "Sign in with Google and allow access"}
              </button>
              {pending && <p role="status">
                {pending === "google" ? "Finish signing in with Google." : "Finishing authorization…"}
              </p>}
              <p><button className="accountTextButton" disabled={pending !== null} onClick={() => {
                setError("");
                void finish("deny");
              }}>
                Deny access
              </button></p>
            </>
          ) : !error && <p role="status">Loading connection request…</p>}
        </div>
      </section>
    </main>
  );
}
