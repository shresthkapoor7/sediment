"use client";

import { useEffect, useRef, useState, type ComponentType, type KeyboardEvent, type ReactNode, type SVGProps } from "react";
import type { OAuthGrant } from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase";
import { ChatGptMark } from "./ChatGptMark";
import { ClaudeMark } from "./ClaudeMark";
import { GeminiMark } from "./GeminiMark";
import styles from "./AccountView.module.css";

/** The connector address with a copy button, which shows a tick for a moment once copied. */
function ConnectorUrl() {
  const url = `${window.location.origin}/api/mcp`;
  const [result, setResult] = useState<"copied" | "failed" | null>(null);

  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(null), 2000);
    return () => clearTimeout(timer);
  }, [result]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setResult("copied");
    } catch {
      setResult("failed");
    }
  };

  return (
    <div className={styles.connector}>
      <span className={styles.url}>{url}</span>
      <button type="button" className={styles.copy} aria-label="Copy connector URL" title="Copy" onClick={() => void copy()}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {result === "copied"
            ? <path d="M3 8.5l3.25 3.25L13 5" />
            : <><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" /></>}
        </svg>
      </button>
      <span role="status" className={result === "failed" ? styles.copyFailed : styles.srOnly}>
        {result === "copied" ? "Copied" : result === "failed" ? "Couldn’t copy" : ""}
      </span>
    </div>
  );
}

/** How to add the connector in each app. ChatGPT and Gemini are empty until their steps are written. */
const GUIDES: { id: string; name: string; Mark: ComponentType<SVGProps<SVGSVGElement>>; steps: ReactNode[] }[] = [
  {
    id: "claude",
    name: "Claude",
    Mark: ClaudeMark,
    steps: [
      <>In Claude, open <b>Settings</b>, then <b>Plugins</b>.</>,
      <>Click <b>Find and add more plugins</b> at the bottom of the list.</>,
      <>Click <b>Add</b> at the top right, then <b>Add custom connector</b>.</>,
      <>Paste the URL above into <b>Server URL</b> and click <b>Continue</b>.</>,
      <>Leave the detected settings as they are and click <b>Add</b>.</>,
      <>When Sediment opens, sign in if asked and click <b>Allow</b>.</>,
    ],
  },
  { id: "chatgpt", name: "ChatGPT", Mark: ChatGptMark, steps: [] },
  { id: "gemini", name: "Gemini", Mark: GeminiMark, steps: [] },
];

function ConnectGuide() {
  const [selected, setSelected] = useState(0);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const guide = GUIDES[selected];

  const onKeyDown = (event: KeyboardEvent) => {
    const last = GUIDES.length - 1;
    const next = event.key === "ArrowRight" ? (selected === last ? 0 : selected + 1)
      : event.key === "ArrowLeft" ? (selected === 0 ? last : selected - 1)
      : event.key === "Home" ? 0
      : event.key === "End" ? last
      : null;
    if (next === null) return;
    event.preventDefault();
    setSelected(next);
    tabs.current[next]?.focus();
  };

  return (
    <>
      <div className={styles.tabs} role="tablist" aria-label="How to connect" onKeyDown={onKeyDown}>
        {GUIDES.map((item, index) => (
          <button
            key={item.id}
            ref={(element) => { tabs.current[index] = element; }}
            type="button"
            role="tab"
            id={`connect-tab-${item.id}`}
            aria-selected={index === selected}
            aria-controls="connect-panel"
            tabIndex={index === selected ? 0 : -1}
            className={styles.tab}
            data-app={item.id}
            onClick={() => setSelected(index)}
          >
            <item.Mark width="15" height="15" />
            {item.name}
          </button>
        ))}
      </div>
      <div id="connect-panel" role="tabpanel" aria-labelledby={`connect-tab-${guide.id}`}>
        {guide.steps.length > 0 && (
          <ol className={styles.steps}>
            {guide.steps.map((step, index) => <li key={index}>{step}</li>)}
          </ol>
        )}
      </div>
    </>
  );
}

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
          <>
            <p className={styles.note}>
              No apps connected. To use your canvases from Claude or another MCP client, add this URL as a connector.
            </p>
            <ConnectorUrl />
            <ConnectGuide />
          </>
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
