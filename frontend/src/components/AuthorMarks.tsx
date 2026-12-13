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
 * corner. Hovering spells them out.
 */
export function AuthorMarks({ authors }: { authors?: CanvasAuthor[] }) {
  const list = shown(authors);
  if (!list.length) return null;
  const label = list.map(describeAuthor).join(", ");
  // With too many to fit, the most recent ones stay.
  const hidden = list.length > MAX_SHOWN ? list.length - MAX_SHOWN : 0;
  return (
    <span className={styles.marks} role="img" aria-label={`By ${label}`} title={label}>
      <span className={styles.label} aria-hidden="true">{label}</span>
      {hidden > 0 && <span className={styles.more} aria-hidden="true">+{hidden}</span>}
      {list.slice(hidden).map((author, index) => <Picture key={index} author={author} />)}
    </span>
  );
}

function Picture({ author }: { author: CanvasAuthor }) {
  return (
    <span className={styles.picture} aria-hidden="true">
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
