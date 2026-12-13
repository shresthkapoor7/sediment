import type { CanvasAuthor } from "@/lib/types";
import { ClaudeMark } from "./ClaudeMark";
import { LogoMark } from "./LogoMark";
import styles from "./AuthorMark.module.css";

const initial = (text: string) => text.trim().slice(0, 1).toUpperCase();

/** "Shresth’s Claude", "Shresth’s Sediment agent", or the person's name. */
function describe(author: CanvasAuthor): string {
  if (author.via === "ui") return author.name || "Someone else";
  const tool = author.via === "agent" ? "Sediment agent" : author.app || "connected app";
  const person = author.name?.trim().split(/\s+/)[0];
  return person ? `${person}’s ${tool}` : tool;
}

/** Someone who is not signed in has no name or picture to show for what they add by hand. */
export const hasAuthorMark = (author?: CanvasAuthor): author is CanvasAuthor => !!author && !(author.via === "ui" && !author.name);

/**
 * Who put an item on the canvas: the person's picture, with the agent or app that acted for them as a badge on its corner.
 * Hovering spells it out.
 */
export function AuthorMark({ author }: { author?: CanvasAuthor }) {
  if (!hasAuthorMark(author)) return null;
  const label = describe(author);
  return (
    <span className={styles.mark} role="img" aria-label={`Added by ${label}`}>
      <span className={styles.label} aria-hidden="true">{label}</span>
      <span className={styles.picture} aria-hidden="true">
        {author.avatar
          // eslint-disable-next-line @next/next/no-img-element
          ? <img className={styles.person} src={author.avatar} alt="" referrerPolicy="no-referrer" draggable={false} />
          : <span className={styles.person}>{initial(author.name || author.app || "S")}</span>}
        {(author.via === "agent" || (author.via === "mcp" && author.app)) && (
          <span className={styles.badge}>
            {author.via === "agent" ? <LogoMark width="12" height="12" strokeWidth="22" /> : author.isClaude ? <ClaudeMark className={styles.claude} width="12" height="12" /> : <span className={styles.app}>{initial(author.app ?? "")}</span>}
          </span>
        )}
      </span>
    </span>
  );
}
