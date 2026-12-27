"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

const MAX_CITE_CHARS = 1200;

/** Turns a selection into the quote put at the start of the next message. */
export function quoteForMessage(text: string): string {
  return text.trim().slice(0, MAX_CITE_CHARS).split(/\r?\n/).map((line) => `> ${line}`.trimEnd()).join("\n");
}

/** A message that starts with a quote, split into the quoted lines and the rest. */
export function splitLeadingQuote(text: string): { quote: string; rest: string } | null {
  if (!text.startsWith(">")) return null;
  const lines = text.split("\n");
  let end = 0;
  while (end < lines.length && lines[end].startsWith(">")) end += 1;
  return {
    quote: lines.slice(0, end).map((line) => line.replace(/^>\s?/, "")).join("\n"),
    rest: lines.slice(end).join("\n").trim(),
  };
}

/**
 * A "Cite" button over text selected inside `[data-cite]` elements of `container`, like quoting in a chat app.
 * Picking it hands the selected text to `onCite`.
 */
export function ChatCite({ container, onCite }: { container: HTMLElement | null; onCite: (text: string) => void }) {
  const [selection, setSelection] = useState<{ text: string; top: number; left: number } | null>(null);

  useEffect(() => {
    if (!container) return;
    const read = () => {
      const current = window.getSelection();
      if (!current || current.isCollapsed || !current.rangeCount) { setSelection(null); return; }
      const range = current.getRangeAt(0);
      const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
      const end = range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement;
      const source = start?.closest("[data-cite]");
      // Only text inside one message, and inside this panel.
      if (!source || !container.contains(source) || source !== end?.closest("[data-cite]")) { setSelection(null); return; }
      const text = current.toString().trim();
      if (!text) { setSelection(null); return; }
      const rect = range.getBoundingClientRect();
      setSelection({ text, top: rect.top, left: rect.left + rect.width / 2 });
    };
    const onPointerUp = () => window.setTimeout(read, 0);
    const onSelectionChange = () => { if (window.getSelection()?.isCollapsed) setSelection(null); };
    const hide = () => setSelection(null);
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") hide(); };
    container.addEventListener("pointerup", onPointerUp);
    container.addEventListener("keyup", onPointerUp);
    container.addEventListener("scroll", hide, true);
    document.addEventListener("selectionchange", onSelectionChange);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      container.removeEventListener("pointerup", onPointerUp);
      container.removeEventListener("keyup", onPointerUp);
      container.removeEventListener("scroll", hide, true);
      document.removeEventListener("selectionchange", onSelectionChange);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [container]);

  if (!selection) return null;
  // On the page itself: the panel moves with transforms, which would carry a fixed button along with it.
  return createPortal(
    <button
      type="button"
      className="chat-cite"
      // Keeps the selection: a mousedown on a button would otherwise clear it before the click.
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => { onCite(selection.text); window.getSelection()?.removeAllRanges(); setSelection(null); }}
      style={{ top: Math.max(8, selection.top - 40), left: selection.left }}
    >
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 4.5h3.5v3.5c0 2-1 3-2.5 3.5M9.5 4.5H13v3.5c0 2-1 3-2.5 3.5" />
      </svg>
      Cite
    </button>,
    document.body,
  );
}
