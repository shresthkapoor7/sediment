"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ARTIFACT_SANDBOX_INTERACTIVE,
  ARTIFACT_SANDBOX_STATIC,
  buildArtifactDocument,
  readArtifactTheme,
  resolveVariableAttributes,
} from "@/lib/artifact";

/**
 * The app's colours where the frame sits (the canvas has its own palette), re-read when the theme changes. Null
 * until read: the frame is only made once they are known, so its first and only document already has them.
 */
function useArtifactTheme(anchor: HTMLElement | null) {
  const [theme, setTheme] = useState<Record<string, string> | null>(null);
  useEffect(() => {
    if (!anchor) return;
    const update = () => setTheme((current) => {
      const next = readArtifactTheme(anchor);
      return current && JSON.stringify(current) === JSON.stringify(next) ? current : next;
    });
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme"] });
    return () => observer.disconnect();
  }, [anchor]);
  return theme;
}

/** A short fingerprint of a document, so a changed artifact gets a new frame instead of a reused one. */
function fingerprint(text: string): string {
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) hash = (hash * 31 + text.charCodeAt(index)) | 0;
  return `${text.length}:${hash}`;
}

/**
 * An artifact's HTML in a sandboxed frame (see `lib/artifact.ts` for why it is safe). `interactive` lets its scripts
 * run; without it the frame is a still picture, which is how artifacts appear on the canvas.
 */
export function ArtifactFrame({ html, title, interactive = false, style }: {
  html: string;
  title: string;
  interactive?: boolean;
  style?: React.CSSProperties;
}) {
  const [anchor, setAnchor] = useState<HTMLSpanElement | null>(null);
  const theme = useArtifactTheme(anchor);
  const document = useMemo(
    () => theme && buildArtifactDocument(resolveVariableAttributes(html), theme),
    [html, theme],
  );
  const loads = useRef(0);
  const [stopped, setStopped] = useState(false);

  useEffect(() => {
    // A new document is a fresh start: its first load is ours.
    loads.current = 0;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- A changed artifact may run again.
    setStopped(false);
  }, [document]);

  if (!document) return <span ref={setAnchor} style={{ display: "block", ...style }} />;

  if (stopped) {
    return (
      <div style={{ ...style, display: "grid", placeItems: "center", padding: "1rem", color: "var(--text-tertiary)", fontSize: "0.75rem", textAlign: "center" }}>
        This artifact tried to open another page, so it was stopped.
      </div>
    );
  }

  return (
    <span ref={setAnchor} style={{ display: "contents" }}>
    <iframe
      key={fingerprint(document)}
      title={title}
      srcDoc={document}
      sandbox={interactive ? ARTIFACT_SANDBOX_INTERACTIVE : ARTIFACT_SANDBOX_STATIC}
      referrerPolicy="no-referrer"
      // Anything after the first load means the frame left the document it was given.
      onLoad={() => { loads.current += 1; if (loads.current > 1) setStopped(true); }}
      style={{ display: "block", width: "100%", border: "none", background: "transparent", colorScheme: "normal", ...style }}
    />
    </span>
  );
}
