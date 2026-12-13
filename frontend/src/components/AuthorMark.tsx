import type { CanvasAuthor } from "@/lib/types";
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

/**
 * Who put an item on the canvas: the person's picture, plus the symbol of the agent or app that acted for them.
 * Hovering spells it out. Your own additions by hand carry no mark, so it points out the exceptions.
 */
export function AuthorMark({ author }: { author?: CanvasAuthor }) {
  if (!author || (author.via === "ui" && author.isYou)) return null;
  const label = describe(author);
  return (
    <span className={styles.mark} role="img" aria-label={`Added by ${label}`}>
      <span className={styles.label} aria-hidden="true">{label}</span>
      {author.avatar
        // eslint-disable-next-line @next/next/no-img-element
        ? <img className={styles.person} src={author.avatar} alt="" referrerPolicy="no-referrer" draggable={false} />
        : author.name && <span className={styles.person} aria-hidden="true">{initial(author.name)}</span>}
      {author.via === "agent" ? (
        <LogoMark width="13" height="13" strokeWidth="16" />
      ) : author.via === "mcp" && (author.isClaude ? (
        <svg className={styles.claude} width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
          <path d="M8 1.5v13M1.5 8h13M3.4 3.4l9.2 9.2M12.6 3.4l-9.2 9.2" />
        </svg>
      ) : <span className={styles.app} aria-hidden="true">{initial(author.app || "?")}</span>)}
    </span>
  );
}
