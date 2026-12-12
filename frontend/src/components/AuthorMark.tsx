import type { CanvasAuthor } from "@/lib/types";
import { LogoMark } from "./LogoMark";
import styles from "./AuthorMark.module.css";

const firstName = (name?: string | null) => name?.trim().split(/\s+/)[0];

function describe(author: CanvasAuthor): string {
  if (author.via === "mcp") {
    const app = author.app || "connected app";
    const owner = author.isYou ? "your" : firstName(author.name) ? `${firstName(author.name)}’s` : "someone’s";
    return `Added by ${owner} ${app}`;
  }
  if (author.via === "agent") return "Added by Sediment’s agent";
  return `Added by ${author.name || "someone else"}`;
}

/** A small symbol for who put an item on the canvas. Your own additions by hand carry none, so it marks the exceptions. */
export function AuthorMark({ author }: { author?: CanvasAuthor }) {
  if (!author || (author.via === "ui" && author.isYou)) return null;
  const label = describe(author);
  return (
    <span className={styles.mark} role="img" aria-label={label} title={label}>
      {author.via === "agent" ? (
        <LogoMark width="13" height="13" strokeWidth="16" />
      ) : author.via === "mcp" && author.isClaude ? (
        <svg className={styles.claude} width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
          <path d="M8 1.5v13M1.5 8h13M3.4 3.4l9.2 9.2M12.6 3.4l-9.2 9.2" />
        </svg>
      ) : (
        <span className={styles.initial} aria-hidden="true">{((author.via === "mcp" ? author.app : author.name) || "?").trim().slice(0, 1).toUpperCase()}</span>
      )}
    </span>
  );
}
