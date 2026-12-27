"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { m } from "framer-motion";
import { CanvasAuthor, SpecialNoteFile, TimelineNote } from "@/lib/types";
import { NOTE_COLOR_OPTIONS, NOTE_KIND_OPTIONS, SPECIAL_NOTE_MIN_HEIGHT, TIMELINE_NOTE_DEFAULT_WIDTH, TIMELINE_NOTE_MAX_HEIGHT, TIMELINE_NOTE_MIN_HEIGHT, TIMELINE_NOTE_RESIZE_MIN_HEIGHT, isSpecialNote, noteColorStyle, noteKindLabel } from "@/lib/note-style";
import { ARTIFACT_DEFAULT_WIDTH, ARTIFACT_MIN_HEIGHT, isArtifactNote } from "@/lib/artifact";
import { ArtifactFrame } from "./ArtifactFrame";
import { AuthorMarks, hasAuthorMarks } from "./AuthorMarks";
import { MarkdownContent } from "./MarkdownContent";
import bar from "./TimelineNode.module.css";
import styles from "./TimelineNote.module.css";

export interface TextChange { text: string; color?: string; removed?: boolean }

interface TimelineNoteCardProps {
  note: TimelineNote;
  authors?: CanvasAuthor[];
  /** In the version history: the text with what was written and removed marked in its author's colour. */
  textChanges?: TextChange[];
  connectedNodeCount: number;
  activeNodeId?: number | null;
  isConnectedToActiveNode?: boolean;
  readOnly?: boolean;
  onMove?: (noteId: string, x: number, y: number) => void;
  /** The drag ended. */
  onMoveEnd?: () => void;
  /** Current canvas zoom, so drags and resizes cover the same distance as the pointer. */
  getZoom?: () => number;
  /** Reports the height a text note actually takes up, so links and the minimap line up with it. */
  onMeasure?: (noteId: string, height: number) => void;
  /** `fixedHeight` is false while a text note should keep fitting its text. */
  onResize?: (noteId: string, width: number, height: number, fixedHeight: boolean) => void;
  onTextChange?: (noteId: string, text: string) => void;
  onKindChange?: (noteId: string, kind: TimelineNote["kind"]) => void;
  onColorChange?: (noteId: string, color: TimelineNote["color"]) => void;
  onToggleActiveConnection?: (noteId: string) => void;
  onDelete?: (noteId: string) => void;
  onOpenSpecialNote?: (note: TimelineNote) => void;
  onOpenArtifact?: (note: TimelineNote) => void;
  specialNotePreviewUrl?: string;
  /** The uploaded file no longer exists. */
  specialNoteFileMissing?: boolean;
  isSpecialNoteDeleting?: boolean;
}

export function TimelineNoteCard({
  note,
  authors,
  textChanges,
  connectedNodeCount,
  activeNodeId,
  isConnectedToActiveNode = false,
  readOnly = false,
  onMove,
  onMoveEnd,
  getZoom,
  onMeasure,
  onResize,
  onTextChange,
  onKindChange,
  onColorChange,
  onToggleActiveConnection,
  onDelete,
  onOpenSpecialNote,
  onOpenArtifact,
  specialNotePreviewUrl,
  specialNoteFileMissing,
  isSpecialNoteDeleting = false,
}: TimelineNoteCardProps) {
  const artifactNote = isArtifactNote(note);
  // Files and artifacts keep the size they were given; only text notes grow with their text.
  const specialNote = isSpecialNote(note) || artifactNote;
  const fixedMinHeight = artifactNote ? ARTIFACT_MIN_HEIGHT : SPECIAL_NOTE_MIN_HEIGHT;
  const width = note.width ?? (artifactNote ? ARTIFACT_DEFAULT_WIDTH : TIMELINE_NOTE_DEFAULT_WIDTH);
  const height = note.height ?? (specialNote ? fixedMinHeight : TIMELINE_NOTE_MIN_HEIGHT);
  // Text notes are as tall as their text until their height is dragged; files keep the size they were given.
  const fitsText = !specialNote && !note.fixedHeight;
  const minHeight = specialNote ? fixedMinHeight : note.fixedHeight ? TIMELINE_NOTE_RESIZE_MIN_HEIGHT : TIMELINE_NOTE_MIN_HEIGHT;
  const cardHeight = fitsText ? "auto" : height;
  const colorStyle = noteColorStyle(note.color);
  const cardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const card = cardRef.current;
    if (!card || !onMeasure || specialNote) return;
    // offsetHeight ignores the canvas zoom, so this is in canvas units.
    const observer = new ResizeObserver(() => onMeasure(note.id, card.offsetHeight));
    observer.observe(card);
    return () => observer.disconnect();
  }, [note.id, onMeasure, specialNote]);
  const dragStartRef = useRef<{ pointerId: number; clientX: number; clientY: number; x: number; y: number } | null>(null);
  const resizeStartRef = useRef<{ pointerId: number; clientX: number; clientY: number; width: number; height: number; heightMoved: boolean } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isResizing, setIsResizing] = useState(false);
  const [kindMenuOpen, setKindMenuOpen] = useState(false);
  // A note that was just added (still empty) opens ready to type in.
  const [isEditingText, setIsEditingText] = useState(() => !readOnly && !note.text && !!note.createdAt && Date.now() - Date.parse(note.createdAt) < 5000);
  const [isHovered, setIsHovered] = useState(false);
  // Colour, delete and resize stay out of the way until the note is hovered or being edited.
  // Keyboard focus on a control keeps the controls visible too, so a focused button is never invisible.
  const [controlFocused, setControlFocused] = useState(false);
  const showControls = isHovered || isEditingText || isDragging || isResizing || kindMenuOpen || controlFocused;
  const controlFocusHandlers = {
    onFocus: (event: React.FocusEvent<HTMLElement>) => { if (event.target.matches(":focus-visible")) setControlFocused(true); },
    onBlur: () => setControlFocused(false),
  };

  useEffect(() => {
    if (!kindMenuOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && cardRef.current?.contains(target)) return;
      setKindMenuOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setKindMenuOpen(false);
      }
    };

    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [kindMenuOpen]);

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (readOnly || event.button !== 0) return;
      const target = event.target;
      if (target instanceof Element && target.closest("[data-note-control='true']")) return;
      event.preventDefault();
      event.stopPropagation();
      dragStartRef.current = {
        pointerId: event.pointerId,
        clientX: event.clientX,
        clientY: event.clientY,
        x: note.x,
        y: note.y,
      };
      setIsDragging(true);
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [note.x, note.y, readOnly],
  );

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const start = dragStartRef.current;
      if (!start || start.pointerId !== event.pointerId || readOnly) return;
      event.preventDefault();
      event.stopPropagation();
      const zoom = getZoom?.() || 1;
      onMove?.(note.id, start.x + (event.clientX - start.clientX) / zoom, start.y + (event.clientY - start.clientY) / zoom);
    },
    [getZoom, note.id, onMove, readOnly],
  );

  const finishDrag = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start || start.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    dragStartRef.current = null;
    setIsDragging(false);
    onMoveEnd?.();
  }, [onMoveEnd]);

  const handleResizePointerDown = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      if (readOnly || event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      resizeStartRef.current = {
        pointerId: event.pointerId,
        clientX: event.clientX,
        clientY: event.clientY,
        width,
        height: cardRef.current?.offsetHeight ?? height,
        heightMoved: specialNote || !!note.fixedHeight,
      };
      setIsResizing(true);
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [height, note.fixedHeight, readOnly, specialNote, width],
  );

  const handleResizePointerMove = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      const start = resizeStartRef.current;
      if (!start || start.pointerId !== event.pointerId || readOnly) return;
      event.preventDefault();
      event.stopPropagation();
      const zoom = getZoom?.() || 1;
      const nextWidth = Math.max(180, start.width + (event.clientX - start.clientX) / zoom);
      // A mostly sideways drag only changes the width; the height becomes the researcher's once they clearly move it.
      if (Math.abs(event.clientY - start.clientY) > 6) start.heightMoved = true;
      const nextHeight = start.heightMoved
        ? Math.max(specialNote ? fixedMinHeight : TIMELINE_NOTE_RESIZE_MIN_HEIGHT, start.height + (event.clientY - start.clientY) / zoom)
        : start.height;
      onResize?.(note.id, nextWidth, nextHeight, !specialNote && start.heightMoved);
    },
    [fixedMinHeight, getZoom, note.id, onResize, readOnly, specialNote],
  );

  const finishResize = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
    const start = resizeStartRef.current;
    if (!start || start.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    resizeStartRef.current = null;
    setIsResizing(false);
  }, []);

  return (
    <m.div
      ref={cardRef}
      data-canvas-ui="true"
      data-note-id={note.id}
      initial={{ opacity: 0, scale: 0.96, y: 8 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.96, y: 8 }}
      transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      style={{
        position: "absolute",
        left: note.x,
        top: note.y,
        width,
        height: cardHeight,
        minHeight: readOnly ? undefined : minHeight,
        cursor: readOnly ? "default" : isDragging ? "grabbing" : "grab",
        touchAction: "none",
        zIndex: 4,
      }}
    >
      <div
        style={{
          position: "relative",
          height: cardHeight,
          maxHeight: fitsText ? TIMELINE_NOTE_MAX_HEIGHT : undefined,
          minHeight: readOnly ? undefined : minHeight,
          borderRadius: "0.25rem 0.25rem 0.25rem 0.875rem",
          background: colorStyle.background,
          boxShadow: isDragging ? "0.25rem 0.375rem 0 rgba(0,0,0,0.22)" : "none",
          transition: "box-shadow 0.12s",
          overflow: "visible",
          userSelect: isDragging ? "none" : "auto",
          display: "flex",
          flexDirection: "column",
        }}
      >
        <div
          style={{
            position: "relative",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "0.5rem",
            padding: "0.625rem 0.75rem 0",
          }}
        >
          <span
            style={{
              fontSize: "0.625rem",
              fontFamily: "var(--font-mono), monospace",
              letterSpacing: "0.12em",
              textTransform: "uppercase",
              color: colorStyle.accent,
            }}
          >
            {noteKindLabel(artifactNote ? "artifact" : specialNote ? "special_note" : note.kind)}
          </span>

          <span
            title={`${connectedNodeCount} connected node${connectedNodeCount === 1 ? "" : "s"}`}
            style={{
              fontSize: "0.625rem",
              fontFamily: "var(--font-mono), monospace",
              color: "var(--text-secondary)",
              whiteSpace: "nowrap",
              marginLeft: "auto",
            }}
          >
            {connectedNodeCount} link{connectedNodeCount === 1 ? "" : "s"}
          </span>
        </div>

        {artifactNote ? (
          <ArtifactCard note={note} onOpen={() => onOpenArtifact?.(note)} />
        ) : specialNote && note.specialNote ? (
          <SpecialNotePreview
            file={note.specialNote}
            previewUrl={specialNotePreviewUrl}
            missing={specialNoteFileMissing}
            disabled={readOnly || Boolean(specialNoteFileMissing)}
            onOpen={() => onOpenSpecialNote?.(note)}
          />
        ) : textChanges ? (
          <div className={`${styles.text} ${styles.changes}`}>
            <div>
              {textChanges.map((piece, index) => {
                if (!piece.color) return <span key={index}>{piece.text}</span>;
                const Tag = piece.removed ? "del" : "ins";
                return <Tag key={index} style={{ "--by": piece.color } as React.CSSProperties}>{piece.text}</Tag>;
              })}
            </div>
          </div>
        ) : !readOnly && isEditingText ? (
          // The hidden copy sizes the box, so the textarea grows with what is typed.
          <div className={styles.editor}>
          <div className={styles.copy} aria-hidden="true">{`${note.text}\u200b`}</div>
          <textarea
            className={styles.input}
            data-note-control="true"
            value={note.text}
            onChange={(event) => onTextChange?.(note.id, event.currentTarget.value)}
            onPointerDown={(event) => event.stopPropagation()}
            onFocus={() => setIsEditingText(true)}
            onBlur={() => setIsEditingText(false)}
            placeholder="Write a note…"
            autoFocus
          />
          </div>
        ) : (
          <button
            className={styles.text}
            data-note-control="true"
            type="button"
            disabled={readOnly}
            onClick={() => {
              if (!readOnly) {
                setIsEditingText(true);
              }
            }}
            onPointerDown={(event) => event.stopPropagation()}
            style={{ cursor: readOnly ? "default" : "text" }}
          >
            <MarkdownContent
              style={{
                color: note.text ? "var(--text-primary)" : "var(--text-tertiary)",
                fontFamily: "var(--font-sans), sans-serif",
                fontSize: "0.875rem",
                fontWeight: 400,
                lineHeight: 1.55,
                letterSpacing: 0,
                overflowWrap: "break-word",
              }}
            >
              {note.text || "Write a note…"}
            </MarkdownContent>
          </button>
        )}

        {!readOnly && (
          // The same floating action bar as paper cards: kind, colour and delete, under the note.
          <div
            data-note-control="true"
            className={bar.bar}
            data-show={showControls ? "" : undefined}
            style={{ top: "calc(100% + 10px)" }}
            {...controlFocusHandlers}
            onPointerDown={(event) => event.stopPropagation()}
          >
            {!specialNote && (
              <>
                <div className={bar.groupAnchor}>
                  <button type="button" onClick={() => setKindMenuOpen((open) => !open)} aria-expanded={kindMenuOpen} title="Change note type">
                    {NOTE_KIND_OPTIONS.find((kind) => kind.key === (note.kind ?? "field_note"))?.label ?? "Field note"}
                    <svg width="9" height="9" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2 3l2 2 2-2" /></svg>
                  </button>
                  {kindMenuOpen && (
                    <div className={bar.groupMenu} role="menu" style={{ width: 170 }}>
                      {NOTE_KIND_OPTIONS.map((kind) => {
                        const selected = (note.kind ?? "field_note") === kind.key;
                        return (
                          <button
                            key={kind.key}
                            type="button"
                            role="menuitemradio"
                            aria-checked={selected}
                            onClick={() => {
                              onKindChange?.(note.id, kind.key);
                              setKindMenuOpen(false);
                            }}
                          >
                            <span>{kind.label}</span>
                            {selected && <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2.5 6.5 5 9l4.5-6" /></svg>}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
                <span className={bar.sep} aria-hidden="true" />
              </>
            )}
            <div className={bar.swatches}>
              {NOTE_COLOR_OPTIONS.map((color) => {
                const selected = (note.color ?? "paper") === color.key;
                return (
                  <button
                    key={color.key}
                    type="button"
                    className={bar.swatch}
                    aria-pressed={selected}
                    title={`${color.label} note`}
                    aria-label={`Make the note ${color.label.toLowerCase()}`}
                    onClick={() => onColorChange?.(note.id, color.key)}
                    style={{ background: color.accent }}
                  />
                );
              })}
            </div>
            <span className={bar.sep} aria-hidden="true" />
            <button
              type="button"
              className={bar.danger}
              onClick={() => onDelete?.(note.id)}
              disabled={isSpecialNoteDeleting}
              aria-label={artifactNote ? "Delete artifact" : specialNote ? "Delete file" : "Delete note"}
              title={isSpecialNoteDeleting ? "Deleting…" : artifactNote ? "Delete artifact" : specialNote ? "Delete file" : "Delete note"}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8.5h6l.5-8.5" /></svg>
            </button>
          </div>
        )}

        {(hasAuthorMarks(authors) || (!readOnly && activeNodeId)) && (
          <div className={styles.foot}>
            {!readOnly && activeNodeId && (
              <button
                data-note-control="true"
                type="button"
                className={styles.link}
                data-linked={isConnectedToActiveNode ? "" : undefined}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() => onToggleActiveConnection?.(note.id)}
              >
                {isConnectedToActiveNode ? "Unlink selected paper" : "Link selected paper"}
              </button>
            )}
            <AuthorMarks authors={authors} />
          </div>
        )}

        {!readOnly && (
          <button
            data-note-control="true"
            type="button"
            aria-label="Resize note"
            title={note.fixedHeight ? "Drag to resize, double-click to fit the text" : "Drag to resize"}
            onDoubleClick={() => { if (note.fixedHeight) onResize?.(note.id, width, height, false); }}
            onPointerDown={handleResizePointerDown}
            onPointerMove={handleResizePointerMove}
            onPointerUp={finishResize}
            onPointerCancel={finishResize}
            {...controlFocusHandlers}
            style={{
              position: "absolute",
              // In the very corner, clear of the author mark.
              right: 0,
              bottom: 0,
              width: "0.875rem",
              height: "0.875rem",
              border: "none",
              background: "transparent",
              cursor: "nwse-resize",
              opacity: showControls ? 1 : 0,
              transition: "opacity 0.12s",
              padding: 0,
              color: "var(--text-tertiary)",
            }}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
              <path d="M6 13L13 6" />
              <path d="M10 13L13 10" />
            </svg>
          </button>
        )}
      </div>
    </m.div>
  );
}

function SpecialNotePreview({
  file,
  previewUrl,
  missing,
  disabled,
  onOpen,
}: {
  file: SpecialNoteFile;
  previewUrl?: string;
  missing?: boolean;
  disabled: boolean;
  onOpen: () => void;
}) {
  const label = missing ? "FILE DELETED" : file.fileType === "pdf" ? "PDF" : file.fileType === "spreadsheet" ? "SHEET" : "IMAGE";
  const accent = missing ? "var(--text-tertiary)" : file.fileType === "pdf" ? "var(--cat-rose)" : file.fileType === "spreadsheet" ? "var(--cat-green)" : "var(--cat-blue)";

  return (
    <button
      data-note-control="true"
      type="button"
      disabled={disabled}
      onClick={onOpen}
      onPointerDown={(event) => event.stopPropagation()}
      title={missing ? `${file.filename} was deleted. Delete this note to remove it.` : disabled ? file.filename : `Open ${file.filename}`}
      style={{
        position: "relative",
        display: "block",
        width: "calc(100% - 1.5rem)",
        flex: 1,
        minHeight: "8.5rem",
        // Same gap below as at the sides, now that the controls live in the floating bar.
        margin: "0.625rem 0.75rem 0.75rem",
        overflow: "hidden",
        border: "0.0625rem solid var(--border)",
        borderRadius: "0.5rem",
        background: "var(--bg-tertiary)",
        color: "var(--text-primary)",
        cursor: disabled ? "default" : "pointer",
        textAlign: "left",
      }}
    >
      {missing ? (
        <div
          style={{
            display: "grid",
            height: "100%",
            placeItems: "center",
            alignContent: "center",
            gap: "0.375rem",
            padding: "1rem",
            textAlign: "center",
            color: "var(--text-tertiary)",
            fontSize: "0.75rem",
            lineHeight: 1.5,
          }}
        >
          <span style={{ color: "var(--text-secondary)", fontWeight: 550 }}>This file was deleted</span>
          <span>The note came back, but its upload did not. Delete the note to remove it.</span>
        </div>
      ) : file.fileType === "image" && previewUrl ? (
        // eslint-disable-next-line @next/next/no-img-element -- Signed Supabase Storage URLs cannot use Next image optimization.
        <img
          src={previewUrl}
          alt={`Preview of ${file.filename}`}
          style={{ width: "100%", height: "100%", objectFit: "cover" }}
        />
      ) : (
        <div
          aria-hidden="true"
          style={{
            display: "grid",
            height: "100%",
            placeItems: "center",
            background: `linear-gradient(135deg, color-mix(in srgb, ${accent} 12%, var(--bg-secondary)), var(--bg-tertiary))`,
          }}
        >
          {file.fileType === "spreadsheet" ? <SpreadsheetGlyph color={accent} /> : <DocumentGlyph color={accent} />}
        </div>
      )}
      <span
        style={{
          position: "absolute",
          top: "0.5rem",
          left: "0.5rem",
          borderRadius: "999px",
          background: "color-mix(in srgb, var(--bg-primary) 88%, transparent)",
          color: accent,
          fontFamily: "var(--font-mono), monospace",
          fontSize: "0.5625rem",
          fontWeight: 700,
          letterSpacing: "0.09em",
          padding: "0.25rem 0.375rem",
        }}
      >
        {label}
      </span>
      {!disabled && (
        <span
          style={{
            position: "absolute",
            right: "0.5rem",
            bottom: "0.5rem",
            borderRadius: "0.375rem",
            background: "color-mix(in srgb, var(--bg-primary) 92%, transparent)",
            color: "var(--text-primary)",
            fontFamily: "var(--font-mono), monospace",
            fontSize: "0.5625rem",
            letterSpacing: "0.04em",
            padding: "0.25rem 0.375rem",
          }}
        >
          VIEW
        </span>
      )}
      <span
        style={{
          position: "absolute",
          right: disabled ? "0.625rem" : "3.75rem",
          bottom: "0.625rem",
          left: "0.625rem",
          overflow: "hidden",
          color: "var(--text-primary)",
          fontFamily: "var(--font-sans), sans-serif",
          fontSize: "0.75rem",
          fontWeight: 600,
          lineHeight: 1.3,
          textOverflow: "ellipsis",
          textShadow: "0 0.0625rem 0.5rem var(--bg-primary)",
          whiteSpace: "nowrap",
        }}
      >
        {file.filename}
      </span>
    </button>
  );
}

function DocumentGlyph({ color }: { color: string }) {
  return (
    <svg width="47" height="58" viewBox="0 0 47 58" fill="none" aria-hidden="true">
      <path d="M9 2h20l9 9v43a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z" fill="var(--bg-primary)" stroke={color} strokeWidth="1.5" />
      <path d="M29 2v10h9M14 28h17M14 35h17M14 42h12" stroke={color} strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function SpreadsheetGlyph({ color }: { color: string }) {
  return (
    <svg width="58" height="52" viewBox="0 0 58 52" fill="none" aria-hidden="true">
      <rect x="2" y="2" width="54" height="48" rx="4" fill="var(--bg-primary)" stroke={color} strokeWidth="1.5" />
      <path d="M2 15h54M17 15v35M35 15v35M2 32h54" stroke={color} strokeWidth="1.35" />
      <path d="M8 8h7" stroke={color} strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

/** An artifact on the canvas: a still picture of it, with a button that opens it running. */
function ArtifactCard({ note, onOpen }: { note: TimelineNote; onOpen: () => void }) {
  const artifact = note.artifact;
  if (!artifact) {
    return <p className={styles.artifactMissing}>This artifact could not be read.</p>;
  }
  const sourceCount = artifact.sources.length;
  return (
    <div className={styles.artifact}>
      <p className={styles.artifactTitle}>{artifact.title}</p>
      {/* Pointer events pass through to the note, so the card drags like any other. */}
      <div className={styles.artifactPreview}>
        <ArtifactFrame html={artifact.html} title={artifact.title} style={{ height: "100%", pointerEvents: "none" }} />
      </div>
      <div className={styles.artifactFoot}>
        <span>{sourceCount} source{sourceCount === 1 ? "" : "s"}</span>
        <button
          type="button"
          data-note-control="true"
          className={styles.artifactOpen}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={onOpen}
        >
          Open
          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 3h7v7M13 3 6.5 9.5M11 13H3V5" /></svg>
        </button>
      </div>
    </div>
  );
}
