"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ARTIFACT_SANDBOX_INTERACTIVE,
  ARTIFACT_SANDBOX_STATIC,
  buildArtifactDocument,
  readArtifactTheme,
} from "@/lib/artifact";

/** Re-reads the app's colours when the theme changes, so the artifact follows light and dark mode. */
function useArtifactTheme() {
  const [theme, setTheme] = useState<Record<string, string>>({});
  useEffect(() => {
    const update = () => setTheme(readArtifactTheme());
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme", "style"] });
    return () => observer.disconnect();
  }, []);
  return theme;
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
  const theme = useArtifactTheme();
  const document = useMemo(() => buildArtifactDocument(html, theme), [html, theme]);
  const loads = useRef(0);
  const [stopped, setStopped] = useState(false);

  useEffect(() => {
    // A new document is a fresh start: its first load is ours.
    loads.current = 0;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- A changed artifact may run again.
    setStopped(false);
  }, [document]);

  if (stopped) {
    return (
      <div style={{ ...style, display: "grid", placeItems: "center", padding: "1rem", color: "var(--text-tertiary)", fontSize: "0.75rem", textAlign: "center" }}>
        This artifact tried to open another page, so it was stopped.
      </div>
    );
  }

  return (
    <iframe
      title={title}
      srcDoc={document}
      sandbox={interactive ? ARTIFACT_SANDBOX_INTERACTIVE : ARTIFACT_SANDBOX_STATIC}
      referrerPolicy="no-referrer"
      loading="lazy"
      // Anything after the first load means the frame left the document it was given.
      onLoad={() => { loads.current += 1; if (loads.current > 1) setStopped(true); }}
      style={{ display: "block", width: "100%", border: "none", background: "transparent", colorScheme: "normal", ...style }}
    />
  );
}
