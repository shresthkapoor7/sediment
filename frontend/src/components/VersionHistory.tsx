"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchCanvasVersionData, fetchCanvasVersions } from "@/lib/api";
import { authorKey, diffVersions, type CanvasDiff, type ChangeKind } from "@/lib/canvas-diff";
import { loadCanvasData } from "@/lib/canvas-ops";
import type { CanvasAuthor, CanvasVersion, TimelineData } from "@/lib/types";
import { describeAuthor } from "./AuthorMarks";
import { TimelineCanvas, type CanvasHighlight } from "./TimelineCanvas";
import styles from "./VersionHistory.module.css";

const AUTHOR_COLORS = ["var(--cat-blue)", "var(--cat-rose)", "var(--cat-green)", "var(--cat-purple)", "var(--cat-amber)"];
const KIND_LABEL: Record<ChangeKind, string> = {
  added: "added", edited: "edited", linked: "changed links", moved: "moved", resized: "resized", removed: "removed",
};
// Work with no longer break than this, up to an hour in all, is listed as one version that can be opened up.
const SESSION_GAP_MS = 10 * 60_000;
const SESSION_MAX_MS = 60 * 60_000;
const EMPTY_CANVAS: TimelineData = { nodes: {}, adjacency: {}, lanes: 0, rootId: 0, expansions: [] };

const at = (iso: string) => Date.parse(iso);
const clock = (date: Date) => date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
function daysAgo(date: Date): number {
  const start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return Math.round((start(new Date()) - start(date)) / 86_400_000);
}
function calendarDay(date: Date): string {
  const thisYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString("en-US", { month: "long", day: "numeric", ...(thisYear ? null : { year: "numeric" }) });
}
function dayName(iso: string): string {
  const date = new Date(iso);
  const ago = daysAgo(date);
  return ago === 0 ? "Today" : ago === 1 ? "Yesterday" : calendarDay(date);
}
/** "Today, 7:42 PM" */
const relativeTime = (iso: string) => `${dayName(iso)}, ${clock(new Date(iso))}`;
/** "December 12, 7:42 PM" */
const fullTime = (iso: string) => `${calendarDay(new Date(iso))}, ${clock(new Date(iso))}`;

const nameOf = (author: CanvasAuthor) => author.via === "ui" && !author.name && author.isYou ? "You" : describeAuthor(author);

interface Session { id: number; versions: CanvasVersion[] }

/** `versions` newest first, joined into stretches of work. Restoring a version always stands on its own. */
function sessionsOf(versions: CanvasVersion[]): Session[] {
  const sessions: Session[] = [];
  for (const version of versions) {
    const session = sessions[sessions.length - 1];
    const oldest = session?.versions[session.versions.length - 1];
    if (oldest && !version.restoredFrom && !oldest.restoredFrom && version.author && oldest.author
      && at(oldest.startedAt) - at(version.endedAt) < SESSION_GAP_MS
      && at(session.versions[0].endedAt) - at(version.startedAt) < SESSION_MAX_MS) session.versions.push(version);
    else sessions.push({ id: version.id, versions: [version] });
  }
  return sessions;
}

interface Props {
  graphId: string;
  /** The canvas as it is now, shown until its history has loaded. */
  current: TimelineData;
  beforeLoad: () => Promise<void>;
  onRestore: (data: TimelineData, versionTime: string) => void;
  onClose: () => void;
}

/** The canvas's earlier versions over the whole window: who changed what and when, and a way back to any of them. */
export function VersionHistory({ graphId, current, beforeLoad, onRestore, onClose }: Props) {
  const [versions, setVersions] = useState<CanvasVersion[] | null>(null);
  const [failed, setFailed] = useState<"list" | "version" | null>(null);
  const [attempt, setAttempt] = useState(0);
  // A whole session, or with `only` one version within it.
  const [selected, setSelected] = useState<{ session: number; only?: number } | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const [highlighting, setHighlighting] = useState(true);
  const [shown, setShown] = useState<{ id: number; diff: CanvasDiff; data: TimelineData } | null>(null);
  const [step, setStep] = useState<{ index: number; nonce: number } | null>(null);
  const loaded = useRef(new Map<string, Promise<TimelineData>>());
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const before = document.activeElement;
    // Keeps Tab, clicks and screen readers off the canvas page behind.
    const behind = [...(root.current?.parentElement?.children ?? [])]
      .filter((element): element is HTMLElement => element instanceof HTMLElement && element !== root.current && !element.inert);
    for (const element of behind) element.inert = true;
    root.current?.focus();
    return () => {
      for (const element of behind) element.inert = false;
      if (before instanceof HTMLElement) before.focus();
    };
  }, []);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    let active = true;
    beforeLoad()
      .catch(() => undefined) // what is already saved can still be shown
      .then(() => fetchCanvasVersions(graphId))
      .then((items) => {
        if (!active) return;
        setFailed(null);
        setVersions(items);
        if (items.length) setSelected({ session: items[0].id });
      })
      .catch(() => { if (active) setFailed("list"); });
    return () => { active = false; };
    // Read once per opening (or retry); later saves don't change the list being looked at.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graphId, attempt]);

  const load = useCallback((version: CanvasVersion) => {
    const key = `${version.id}:${version.version}`;
    let data = loaded.current.get(key);
    if (!data) {
      data = fetchCanvasVersionData(graphId, version).then(loadCanvasData);
      data.catch(() => loaded.current.delete(key));
      loaded.current.set(key, data);
    }
    return data;
  }, [graphId]);

  const sessions = useMemo(() => sessionsOf(versions ?? []), [versions]);
  const colors = useMemo(() => {
    const result = new Map<string, string>();
    for (const version of [...(versions ?? [])].reverse()) {
      const key = authorKey(version.author);
      if (version.author && !result.has(key)) result.set(key, AUTHOR_COLORS[result.size % AUTHOR_COLORS.length]);
    }
    return result;
  }, [versions]);
  const authors = useMemo(() => new Map((versions ?? []).map((version) => [authorKey(version.author), version.author])), [versions]);

  // The versions on screen, newest first.
  const viewing = useMemo(() => {
    const session = sessions.find((candidate) => candidate.id === selected?.session);
    if (!session) return null;
    return selected?.only === undefined ? session.versions : session.versions.filter((version) => version.id === selected.only);
  }, [selected, sessions]);

  useEffect(() => {
    if (!versions || !viewing?.length) return;
    let active = true;
    const before = versions[versions.indexOf(viewing[viewing.length - 1]) + 1];
    const steps = [...viewing].reverse();
    Promise.all([before ? load(before) : null, ...steps.map(load)])
      .then(([base, ...datas]) => {
        if (!active) return;
        const states = datas as TimelineData[];
        // Without an author this is what was there when the history began: nobody to credit, nothing to mark.
        const diff = steps[0].author
          ? diffVersions(base ?? EMPTY_CANVAS, steps.map((version, index) => ({ author: version.author, data: states[index] })))
          : { data: states[states.length - 1], changes: {} };
        setFailed(null);
        setStep(null);
        setShown({ id: viewing[0].id, diff, data: states[states.length - 1] });
      })
      .catch(() => { if (active) setFailed("version"); });
    return () => { active = false; };
  }, [attempt, load, versions, viewing]);

  const changeKeys = shown ? Object.keys(shown.diff.changes) : [];
  const highlights = useMemo(() => {
    const result: Record<string, CanvasHighlight> = {};
    if (!shown || !highlighting) return result;
    for (const [key, change] of Object.entries(shown.diff.changes)) {
      const who = change.by.map((by) => authors.get(by)).filter((author) => author != null).map(nameOf).join(", ");
      result[key] = {
        color: colors.get(change.by[change.by.length - 1]) ?? "var(--cat-gray)",
        label: [who, KIND_LABEL[change.kind]].filter(Boolean).join(" · "),
        removed: change.kind === "removed",
        text: change.text?.map((piece) => ({ text: piece.text, removed: piece.removed, color: piece.by === undefined ? undefined : colors.get(piece.by) ?? "var(--cat-gray)" })),
      };
    }
    return result;
  }, [authors, colors, highlighting, shown]);

  const focusItem = useMemo(() => {
    const key = step && shown ? Object.keys(shown.diff.changes)[step.index] : undefined;
    return step && key ? { key, nonce: step.nonce } : null;
  }, [shown, step]);
  const go = (by: 1 | -1) => {
    setHighlighting(true); // the change being stepped to has to be marked
    setStep((now) => ({
      index: now ? (now.index + by + changeKeys.length) % changeKeys.length : by === 1 ? 0 : changeKeys.length - 1,
      nonce: (now?.nonce ?? 0) + 1,
    }));
  };

  const newest = viewing?.[0];
  const ready = newest && shown?.id === newest.id && !failed;
  const isCurrent = !newest || newest.id === versions?.[0]?.id;
  // Without ghosts of removed items while changes aren't highlighted.
  const canvas = shown ? (highlighting ? shown.diff.data : shown.data) : current;

  return (
    <div ref={root} className={styles.root} role="dialog" aria-modal="true" aria-label="Version history" tabIndex={-1}>
      <header className={styles.bar}>
        <button type="button" className={styles.icon} onClick={onClose} aria-label="Back to the canvas" title="Back to the canvas">
          <Icon d="M13 8H3M7 4 3 8l4 4" />
        </button>
        <h1>{newest ? relativeTime(newest.endedAt) : "Current version"}</h1>
        {!isCurrent && (
          <button type="button" className={styles.restore} disabled={!ready} onClick={() => { if (shown && newest) onRestore(shown.data, newest.endedAt); }}>
            Restore this version
          </button>
        )}
        {ready && (
          <div className={styles.edits}>
            <span aria-live="polite">
              {step && changeKeys.length ? `Edit ${step.index + 1} of ${changeKeys.length}` : `Total: ${changeKeys.length} edit${changeKeys.length === 1 ? "" : "s"}`}
            </span>
            <button type="button" className={styles.icon} disabled={!changeKeys.length} onClick={() => go(-1)} aria-label="Previous edit" title="Previous edit"><Icon d="m4 10 4-4 4 4" /></button>
            <button type="button" className={styles.icon} disabled={!changeKeys.length} onClick={() => go(1)} aria-label="Next edit" title="Next edit"><Icon d="m4 6 4 4 4-4" /></button>
          </div>
        )}
      </header>

      <div className={styles.canvas} aria-busy={Boolean(newest && !ready && !failed)}>
        <TimelineCanvas data={canvas} readOnly hoverPreviewEnabled={false} highlights={highlights} focusItem={focusItem} />
        {failed && (
          <p className={styles.failed} role="alert">
            {failed === "list" ? "Couldn’t load the version history." : "Couldn’t load this version."}
            <button type="button" onClick={() => setAttempt((n) => n + 1)}>Try again</button>
          </p>
        )}
      </div>

      <aside className={styles.panel}>
        <h2>Version history</h2>
        <div className={styles.list}>
          {!versions && !failed && <p className={styles.hint}>Loading…</p>}
          {versions?.length === 0 && <p className={styles.hint}>No versions yet. They are saved from your next change on.</p>}
          {sessions.map((session, index) => {
            const day = dayName(session.versions[0].endedAt);
            const open = expanded.has(session.id);
            return (
              <div key={session.id}>
                {(index === 0 || dayName(sessions[index - 1].versions[0].endedAt) !== day) && <h3>{day}</h3>}
                <Entry
                  versions={session.versions}
                  isCurrent={index === 0}
                  isSelected={selected?.session === session.id && selected.only === undefined}
                  colors={colors}
                  onSelect={() => setSelected({ session: session.id })}
                  open={session.versions.length > 1 ? open : undefined}
                  onToggle={() => setExpanded((now) => {
                    const next = new Set(now);
                    if (!next.delete(session.id)) next.add(session.id);
                    return next;
                  })}
                />
                {open && session.versions.map((version, inner) => (
                  <Entry
                    key={version.id}
                    nested
                    versions={[version]}
                    isCurrent={index === 0 && inner === 0}
                    isSelected={selected?.only === version.id}
                    colors={colors}
                    onSelect={() => setSelected({ session: session.id, only: version.id })}
                  />
                ))}
              </div>
            );
          })}
        </div>
        <label className={styles.toggle}>
          <input type="checkbox" checked={highlighting} onChange={(event) => setHighlighting(event.target.checked)} />
          Highlight changes
        </label>
      </aside>
    </div>
  );
}

function Entry({ versions, isCurrent, isSelected, colors, onSelect, open, onToggle, nested }: {
  versions: CanvasVersion[];
  isCurrent: boolean;
  isSelected: boolean;
  colors: Map<string, string>;
  onSelect: () => void;
  /** Set when the entry can be opened to show the versions in it. */
  open?: boolean;
  onToggle?: () => void;
  nested?: boolean;
}) {
  const [newest] = versions;
  const people = new Map(versions.flatMap((version) => version.author ? [[authorKey(version.author), version.author] as const] : []));
  return (
    <div className={styles.entry} data-selected={isSelected ? "" : undefined} data-nested={nested ? "" : undefined}>
      {open !== undefined && (
        <button type="button" className={styles.chevron} aria-expanded={open} aria-label={open ? "Hide the versions in this one" : "Show the versions in this one"} onClick={onToggle}>
          <Icon d="m6 4 4 4-4 4" />
        </button>
      )}
      <button type="button" className={styles.pick} aria-pressed={isSelected} onClick={onSelect}>
        <span className={styles.time}>{fullTime(newest.endedAt)}</span>
        {isCurrent && <span className={styles.note}>Current version</span>}
        {newest.restoredFrom && <span className={styles.note}>Restored from {fullTime(newest.restoredFrom)}</span>}
        {people.size === 0 && <span className={styles.note}>Before version history</span>}
        {[...people].map(([key, author]) => (
          <span key={key} className={styles.person}><i style={{ background: colors.get(key) }} />{nameOf(author)}</span>
        ))}
      </button>
    </div>
  );
}

function Icon({ d }: { d: string }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

export function RestoredToast({ time, onDone }: { time: string; onDone: () => void }) {
  useEffect(() => {
    const timer = window.setTimeout(onDone, 4000);
    return () => window.clearTimeout(timer);
  }, [onDone]);
  return <div className={styles.toast} role="status">Restored version: {relativeTime(time)}</div>;
}
