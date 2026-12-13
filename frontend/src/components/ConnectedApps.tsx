"use client";

import { useEffect, useState } from "react";
import type { OAuthGrant } from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase";
import styles from "./AccountView.module.css";

/** The MCP clients this account has approved. Supabase Auth owns the grants; disconnecting also ends the app's sessions. */
export function ConnectedApps() {
  const [grants, setGrants] = useState<OAuthGrant[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [problem, setProblem] = useState("");

  useEffect(() => {
    const client = supabase();
    if (!client) return;
    let active = true;
    client.auth.oauth.listGrants()
      .then(({ data, error }) => {
        if (!active) return;
        if (error) setFailed(true);
        else setGrants(data ?? []);
      })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [attempt]);

  const disconnect = async (grant: OAuthGrant) => {
    const client = supabase();
    if (!client) return;
    const name = grant.client.name || "This app";
    if (!window.confirm(`Disconnect ${name}? It will lose access to your canvases until you connect it again.`)) return;
    setRevoking(grant.client.id);
    setProblem("");
    try {
      const { error } = await client.auth.oauth.revokeGrant({ clientId: grant.client.id });
      if (error) throw error;
      setGrants((list) => list?.filter((item) => item.client.id !== grant.client.id) ?? null);
    } catch {
      setProblem(`Couldn’t disconnect ${name}. Try again.`);
    } finally {
      setRevoking(null);
    }
  };

  return (
    <section className={styles.card}>
      <h2>Connected apps</h2>
      {grants ? (
        grants.length ? (
          <ul className={styles.apps}>
            {grants.map((grant) => (
              <li key={grant.client.id} className={styles.retry}>
                <div>
                  <div className={styles.appName}>{grant.client.name || "Unnamed app"}</div>
                  <p className={styles.note}>
                    Connected {new Date(grant.granted_at).toLocaleDateString(undefined, { dateStyle: "medium" })}
                  </p>
                </div>
                <button
                  type="button"
                  className={styles.secondary}
                  disabled={revoking !== null}
                  aria-label={`Disconnect ${grant.client.name || "unnamed app"}`}
                  onClick={() => void disconnect(grant)}
                >
                  {revoking === grant.client.id ? "Disconnecting…" : "Disconnect"}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.note}>
            No apps connected. To use your canvases from Claude or another MCP client, add{" "}
            <code className={styles.url}>{window.location.origin}/api/mcp</code> as a connector.
          </p>
        )
      ) : failed ? (
        <div className={styles.retry}>
          <p className={styles.note} role="alert">Couldn&apos;t load connected apps.</p>
          <button type="button" className={styles.secondary} onClick={() => { setFailed(false); setAttempt((n) => n + 1); }}>Try again</button>
        </div>
      ) : <p className={styles.note}>Loading…</p>}
      {problem && <p className={styles.note} role="alert" style={{ marginTop: ".75rem" }}>{problem}</p>}
    </section>
  );
}
