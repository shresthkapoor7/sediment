import type { ArtifactSource, CanvasArtifact, TimelineNote } from "./types";

/**
 * How an artifact is shown safely. Its HTML comes from a model, so it is treated as hostile:
 *
 * - It only ever runs in the researcher's browser, never on a server; the backend only stores its text.
 * - It sits in an iframe with `sandbox`. Without `allow-same-origin` the frame gets an opaque origin: it cannot read
 *   the app's cookies, storage, session or page, nor call the API as the researcher. Without `allow-top-navigation`,
 *   `allow-popups`, `allow-forms` and `allow-modals` it cannot leave the page, open windows, submit forms or show
 *   dialogs.
 * - A Content-Security-Policy put first in the document blocks every network request (fetch, images, fonts, scripts
 *   from elsewhere), so nothing can be loaded or sent anywhere. A later policy in the artifact can only add limits.
 * - On the canvas, scripts are off too (`sandbox=""`): the card is a still picture. Scripts run only once the
 *   researcher opens the artifact.
 * - If the frame navigates away from the document we gave it (a link, `location = …`, a meta refresh), the viewer
 *   notices the second load and takes the frame down.
 */
export const ARTIFACT_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
].join("; ");

export const ARTIFACT_SANDBOX_INTERACTIVE = "allow-scripts";
export const ARTIFACT_SANDBOX_STATIC = "";

export const MAX_ARTIFACT_HTML_CHARS = 30_000;
export const ARTIFACT_DEFAULT_WIDTH = 420;
export const ARTIFACT_MIN_HEIGHT = 300;
export const ARTIFACT_DEFAULT_HEIGHT = 380;

export function isArtifactNote(note: Pick<TimelineNote, "kind" | "artifact">): boolean {
  return note.kind === "artifact" || Boolean(note.artifact);
}

/** App colours the artifact may use, read from the page so it follows light and dark mode. */
const THEME_VARIABLES: Array<[string, string]> = [
  ["--text", "--text-primary"],
  ["--muted", "--text-secondary"],
  ["--subtle", "--text-tertiary"],
  ["--border", "--border"],
  ["--surface", "--bg-secondary"],
  ["--surface-2", "--bg-tertiary"],
  ["--accent", "--accent"],
  ["--chart-1", "--cat-blue"],
  ["--chart-2", "--cat-green"],
  ["--chart-3", "--cat-amber"],
  ["--chart-4", "--cat-purple"],
  ["--chart-5", "--cat-rose"],
  ["--chart-6", "--cat-gray"],
];

const COLOR_VALUE = /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%deg]+\))$/i;

export function readArtifactTheme(element?: Element): Record<string, string> {
  if (typeof document === "undefined") return {};
  const style = getComputedStyle(element ?? document.documentElement);
  const theme: Record<string, string> = {};
  for (const [name, source] of THEME_VARIABLES) {
    const value = style.getPropertyValue(source).trim();
    // Only plain colours go into the frame's stylesheet, so nothing read from the page can break out of it.
    if (COLOR_VALUE.test(value)) theme[name] = value;
  }
  return theme;
}

const VAR_ATTRIBUTES = ["fill", "stroke", "stop-color", "flood-color", "lighting-color", "color", "font-family"];

/**
 * SVG attributes don't resolve CSS variables (`fill="var(--text)"` draws black), but the same value as a style does.
 * Moves such attributes into `style`. Uses DOMParser, which never runs scripts or loads anything.
 */
export function resolveVariableAttributes(html: string): string {
  if (typeof DOMParser === "undefined" || !html.includes("var(")) return html;
  const doc = new DOMParser().parseFromString(`<!DOCTYPE html><html><body>${html}</body></html>`, "text/html");
  let changed = false;
  for (const element of Array.from(doc.body.querySelectorAll("*"))) {
    for (const name of VAR_ATTRIBUTES) {
      const value = element.getAttribute(name);
      if (!value || !value.includes("var(")) continue;
      const style = element.getAttribute("style");
      // An inline style already setting the property wins, as it would have anyway.
      if (!style || !new RegExp(`(^|;)\\s*${name}\\s*:`).test(style)) {
        element.setAttribute("style", `${name}:${value};${style ?? ""}`);
      }
      element.removeAttribute(name);
      changed = true;
    }
  }
  return changed ? doc.body.innerHTML : html;
}

/** The whole document given to the frame: our policy and base styles first, the artifact's HTML after. */
export function buildArtifactDocument(html: string, theme: Record<string, string>): string {
  // Checked again here, so no value can close the stylesheet whatever the caller passes.
  const variables = Object.entries(theme)
    .filter(([name, value]) => /^--[a-z0-9-]+$/.test(name) && COLOR_VALUE.test(value))
    .map(([name, value]) => `${name}:${value};`)
    .join("");
  return `<!DOCTYPE html><html><head><meta charset="utf-8">`
    + `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}">`
    + `<style>:root{${variables}--radius:8px;`
    + `--font-sans:Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;`
    + `--font-mono:"Geist Mono",ui-monospace,SFMono-Regular,Menlo,monospace;color-scheme:light dark}`
    + `html,body{margin:0;background:transparent}`
    + `body{padding:12px;color:var(--text);font:13px/1.5 var(--font-sans);-webkit-font-smoothing:antialiased}`
    + `*{box-sizing:border-box}svg text{font-family:var(--font-sans)}`
    + `table{border-collapse:collapse;width:100%}th,td{padding:6px 8px;border-bottom:1px solid var(--border);text-align:left}`
    + `th{color:var(--muted);font-weight:500}</style></head><body>`
    + html.slice(0, MAX_ARTIFACT_HTML_CHARS)
    + `</body></html>`;
}

/** Sources with only a link the researcher can safely open: http(s), nothing else. */
export function safeSourceUrl(source: ArtifactSource): string | null {
  if (!source.url) return null;
  try {
    const url = new URL(source.url);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/** Checks an artifact that arrived from the agent, MCP or a saved canvas; anything malformed is dropped. */
export function cleanArtifact(value: unknown): CanvasArtifact | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const title = typeof raw.title === "string" ? raw.title.trim().slice(0, 120) : "";
  const html = typeof raw.html === "string" ? raw.html : "";
  if (!title || !html.trim() || html.length > MAX_ARTIFACT_HTML_CHARS) return null;
  const sources = (Array.isArray(raw.sources) ? raw.sources : [])
    .flatMap((item): ArtifactSource[] => {
      if (!item || typeof item !== "object") return [];
      const source = item as Record<string, unknown>;
      const label = typeof source.label === "string" ? source.label.trim().slice(0, 200) : "";
      if (!label) return [];
      return [{
        label,
        ...(typeof source.paperId === "string" && source.paperId ? { paperId: source.paperId } : {}),
        ...(typeof source.url === "string" && source.url ? { url: source.url } : {}),
      }];
    })
    .slice(0, 12);
  return {
    title,
    description: typeof raw.description === "string" ? raw.description.trim().slice(0, 400) : "",
    html,
    sources,
  };
}
