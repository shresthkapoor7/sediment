import { useEffect, useState } from "react";
import type { CanvasAuthor } from "@/lib/types";
import { ClaudeMark } from "./ClaudeMark";
import { LogoMark } from "./LogoMark";
import styles from "./AuthorMarks.module.css";

const MAX_SHOWN = 3;
const initial = (text: string) => text.trim().slice(0, 1).toUpperCase();

/** "Shresth", "Shresth’s Claude" or "Shresth’s Sediment agent". */
export function describeAuthor(author: CanvasAuthor): string {
  const person = author.name?.trim().split(/\s+/)[0];
  if (author.via === "ui") return person || "Someone else";
  const tool = author.via === "agent" ? "Sediment agent" : author.app || "connected app";
  return person ? `${person}’s ${tool}` : tool;
}

/** Someone who is not signed in has no name or picture to show for what they do by hand. */
const shown = (authors?: CanvasAuthor[]) => (authors ?? []).filter((author) => author.via !== "ui" || author.name);
export const hasAuthorMarks = (authors?: CanvasAuthor[]) => shown(authors).length > 0;

/**
 * Everyone who worked on an item: each person's picture, with the agent or app that acted for them as a badge on its
 * corner. Several overlap; a click spreads them out for a second. Hovering spells them out.
 */
export function AuthorMarks({ authors }: { authors?: CanvasAuthor[] }) {
  const [spread, setSpread] = useState(false);
  useEffect(() => {
    if (!spread) return;
    const timer = window.setTimeout(() => setSpread(false), 1000);
    return () => window.clearTimeout(timer);
  }, [spread]);
  const list = shown(authors);
  if (!list.length) return null;
  const label = list.map(describeAuthor).join(", ");
  // With too many to fit, the most recent ones stay.
  const hidden = !spread && list.length > MAX_SHOWN ? list.length - MAX_SHOWN : 0;
  const content = (
    <>
      <span className={styles.label} aria-hidden="true">{label}</span>
      {hidden > 0 && <span className={styles.more} aria-hidden="true">+{hidden}</span>}
      <span className={styles.stack} data-spread={spread ? "" : undefined}>
        {list.slice(hidden).map((author, index, all) => <Picture key={hidden + index} author={author} order={all.length - index} />)}
      </span>
    </>
  );
  if (list.length === 1) return <span className={styles.marks} role="img" aria-label={`By ${label}`} title={label}>{content}</span>;
  return (
    // Marked as a control, so pressing it neither drags the card nor opens the paper.
    <button
      type="button"
      data-canvas-ui="true"
      data-note-control="true"
      className={styles.marks}
      aria-label={`By ${label}`}
      aria-expanded={spread}
      title={label}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        setSpread((now) => !now);
      }}
    >
      {content}
    </button>
  );
}

function Picture({ author, order }: { author: CanvasAuthor; order: number }) {
  return (
    <span className={styles.picture} data-by={author.via === "agent" ? "sediment" : author.isClaude ? "claude" : undefined} style={{ zIndex: order }} aria-hidden="true">
      {author.avatar
        // eslint-disable-next-line @next/next/no-img-element
        ? <img className={styles.person} src={author.avatar} alt="" referrerPolicy="no-referrer" draggable={false} />
        : <span className={styles.person}>{initial(author.name || author.app || "S")}</span>}
      {author.via === "agent" ? (
        <span className={styles.badge}><LogoMark width="12" height="12" strokeWidth="22" /></span>
      ) : author.via === "mcp" && author.app && (
        <span className={styles.badge}>
          {author.isClaude
            ? <ClaudeMark className={styles.claude} width="12" height="12" />
            : <span className={styles.app}>{initial(author.app)}</span>}
        </span>
      )}
    </span>
  );
}
