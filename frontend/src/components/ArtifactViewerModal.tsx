"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, m } from "framer-motion";
import { safeSourceUrl } from "@/lib/artifact";
import type { CanvasArtifact } from "@/lib/types";
import { ArtifactFrame } from "./ArtifactFrame";

interface ArtifactViewerModalProps {
  artifact: CanvasArtifact | null;
  /** The title of a canvas paper a source points at, when it is still on the canvas. */
  paperTitle?: (paperId: string) => string | undefined;
  onClose: () => void;
}

/** An artifact opened from the canvas: running, with its sources under it. */
export function ArtifactViewerModal({ artifact, paperTitle, onClose }: ArtifactViewerModalProps) {
  const [mounted, setMounted] = useState(false);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Portals can only render after the browser document exists.
    setMounted(true);
  }, []);

  useEffect(() => {
    if (!artifact) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const timer = window.setTimeout(() => closeButtonRef.current?.focus(), 0);
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown);
      previous?.focus();
    };
  }, [artifact, onClose]);

  if (!mounted) return null;

  return createPortal(
    <AnimatePresence>
      {artifact && (
        <m.div
          data-canvas-ui="true"
          role="presentation"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onMouseDown={onClose}
          onWheelCapture={(event) => event.stopPropagation()}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 1000,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "1.5rem",
            background: "color-mix(in srgb, var(--bg-primary) 62%, transparent)",
            backdropFilter: "blur(4px)",
          }}
        >
          <m.section
            role="dialog"
            aria-modal="true"
            aria-label={artifact.title}
            initial={{ opacity: 0, y: 20, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 12, scale: 0.985 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            onMouseDown={(event) => event.stopPropagation()}
            style={{
              width: "min(56rem, 100%)",
              height: "min(46rem, 100%)",
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
              borderRadius: "14px",
              background: "var(--bg-secondary)",
              boxShadow: "0 24px 60px rgba(0, 0, 0, .28)",
            }}
          >
            <header style={{ display: "flex", alignItems: "center", gap: "0.375rem", padding: "12px 12px 10px 18px" }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <p style={{ overflow: "hidden", margin: 0, color: "var(--text-primary)", fontSize: "14px", fontWeight: 550, letterSpacing: "-0.01em", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {artifact.title}
                </p>
                {artifact.description && (
                  <p style={{ margin: "0.125rem 0 0", color: "var(--text-tertiary)", fontSize: "12px" }}>{artifact.description}</p>
                )}
              </div>
              <button ref={closeButtonRef} type="button" onClick={onClose} aria-label="Close artifact" className="sn-ghost">
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                  <path d="m4 4 8 8M12 4l-8 8" />
                </svg>
              </button>
            </header>

            <div style={{ minHeight: 0, flex: 1, overflow: "hidden", margin: "0 8px", borderRadius: "10px", background: "var(--bg-primary)" }}>
              <ArtifactFrame html={artifact.html} title={artifact.title} interactive style={{ height: "100%" }} />
            </div>

            <footer style={{ padding: "10px 18px 14px", fontSize: "12px", color: "var(--text-tertiary)" }}>
              <span style={{ fontFamily: "var(--font-mono), monospace", fontSize: "10px", letterSpacing: "0.12em", textTransform: "uppercase" }}>Sources</span>
              {artifact.sources.length ? (
                <ol style={{ margin: "0.375rem 0 0", paddingLeft: "1.1rem", display: "flex", flexDirection: "column", gap: "0.125rem" }}>
                  {artifact.sources.map((source, index) => {
                    const url = safeSourceUrl(source);
                    const onCanvas = source.paperId ? paperTitle?.(source.paperId) : undefined;
                    return (
                      <li key={`${source.label}-${index}`} style={{ color: "var(--text-secondary)" }}>
                        {url ? (
                          <a className="artifact-source" href={url} target="_blank" rel="noopener noreferrer nofollow">{source.label}</a>
                        ) : (
                          <span>{source.label}</span>
                        )}
                        {onCanvas && <span style={{ color: "var(--text-tertiary)" }}> · {onCanvas}</span>}
                      </li>
                    );
                  })}
                </ol>
              ) : (
                <p style={{ margin: "0.375rem 0 0" }}>No sources were given.</p>
              )}
            </footer>
          </m.section>
        </m.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
