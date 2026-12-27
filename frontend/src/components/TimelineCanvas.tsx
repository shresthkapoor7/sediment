"use client";

import { useState, useRef, useCallback, useEffect, useMemo } from "react";
import { m, AnimatePresence } from "framer-motion";
import { MarkdownContent } from "./MarkdownContent";
import { APIError, SPECIAL_NOTE_SIGNED_URL_TTL_MS, deleteSpecialNoteFile, fetchCachedPaperContent, fetchPaperAccess, fetchSpecialNoteFileUrl, listSpecialNoteFiles, openChatSession, streamChatAboutPaper, uploadSpecialNoteFile } from "@/lib/api";
import { DETAIL_PANEL_DEFAULT_WIDTH, DETAIL_PANEL_MAX_WIDTH, DETAIL_PANEL_MIN_WIDTH, DETAIL_PANEL_WIDTH_KEY } from "@/lib/detail-panel";
import { TIMELINE_MOBILE_BREAKPOINT_PX } from "@/lib/hover-preview";

const MINIMAP_STORAGE_KEY = "sediment:minimap-enabled";
const AUTHORS_STORAGE_KEY = "sediment:author-marks-enabled";
import { CanvasAuthors, CanvasDetails, CanvasDetailsChange, TimelineData, ChatSuggestion, GraphPaper, PaperAccessResponse, PaperContentResponse, TimelineNode, PaperChatStreamEvent, TimelineGraphAction, NodeBorderColor, TimelineNote, LineageChange, TimelineNodeColorChange, TimelineNoteChange, SpecialNoteFile, SpecialNoteFileListResponse } from "@/lib/types";
import { NODE_BORDER_COLOR_OPTIONS } from "@/lib/node-style";
import { SPECIAL_NOTE_MIN_HEIGHT, TIMELINE_NOTE_DEFAULT_WIDTH, TIMELINE_NOTE_MIN_HEIGHT, isSpecialNote } from "@/lib/note-style";
import peek from "./PaperPeek.module.css";
import styles from "./TimelineCanvas.module.css";
import { NODE_DIMENSIONS, PADDING_X, PADDING_Y } from "@/lib/layout-constants";

// The nearest the board's content may sit to its origin before everything is slid over.
const CANVAS_MIN_X = PADDING_X;
const CANVAS_MIN_Y = PADDING_Y;

import { TimelineNodeCard } from "./TimelineNode";
import { TimelineEdgeLine } from "./TimelineEdge";
import { TimelineNoteCard, type TextChange } from "./TimelineNote";
import { TimelineNoteEdgeLine } from "./TimelineNoteEdge";
import { GlobalChatPanel } from "./GlobalChatPanel";
import { AddPaperDialog } from "./AddPaperDialog";
import { CanvasGroupRegion } from "./CanvasGroupRegion";
import { CanvasMinimap, type MinimapItem } from "./CanvasMinimap";
import { CanvasHistory } from "./CanvasHistory";
import type { HistoryItem } from "@/lib/canvas-history";
import { computeGroupRegions, groupKey, isNearRegion, regionAt, regionFrame } from "@/lib/groups";
import { ConversationNavigator } from "./ConversationNavigator";
import { PaperReaderModal } from "./PaperReaderModal";
import { SpecialNoteUploadDialog } from "./SpecialNoteUploadDialog";
import { SpecialNoteViewerModal } from "./SpecialNoteViewerModal";
import { ArtifactViewerModal } from "./ArtifactViewerModal";

interface ChatMessage {
  id: number | string;
  role: "user" | "assistant";
  content: string;
  selectedExcerpt?: string;
  suggestion?: ChatSuggestion | null;
  statusEvents?: string[];
  toolEvents?: ToolEvent[];
  citations?: Record<string, unknown>[];
  pending?: boolean;
}

interface ToolEvent {
  name: string;
  status: "started" | "completed" | "error" | "needs_confirmation" | string;
  label: string;
}

// Cap per-node chat history so long sessions don't grow the heap without bound.
// Sessions restore from the server, so trimming client memory is lossless.
const MAX_RETAINED_NODE_MESSAGES = 100;
export const SPECIAL_NOTE_STORAGE_LIMIT_BYTES = 20 * 1024 * 1024;
const SPECIAL_NOTE_STACK_OFFSET = 36;

interface SpecialNotePreviewUrl {
  url: string;
  expiresAt: number;
}

function capNodeMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.length > MAX_RETAINED_NODE_MESSAGES
    ? messages.slice(messages.length - MAX_RETAINED_NODE_MESSAGES)
    : messages;
}

interface TimelineCanvasProps {
  data: TimelineData;
  /** Who worked on each paper and note; items without an entry show no mark. */
  authors?: CanvasAuthors;
  onGraphAction?: (action: TimelineGraphAction) => void;
  /** Undo and redo for the canvas; omitted where the canvas cannot be edited. */
  history?: { undoItems: HistoryItem[]; redoItems: HistoryItem[]; onUndo: (steps: number) => void; onRedo: (steps: number) => void };
  onLineageChanges?: (changes: LineageChange[]) => void;
  /** A first message for the agent, sent automatically when a new canvas opens. */
  agentKickoff?: { text: string; nonce: number } | null;
  onAgentKickoffSent?: () => void;
  onNoteChanges?: (changes: TimelineNoteChange[]) => void;
  onNodeColorChanges?: (changes: TimelineNodeColorChange[]) => void;
  canvasDetails?: CanvasDetails;
  onCanvasDetailsChange?: (details: CanvasDetailsChange) => void;
  lockedNodeOpenalexId?: string | null;
  onUsageChanged?: () => void;
  readOnly?: boolean;
  hoverPreviewEnabled?: boolean;
  onToggleHoverPreview?: () => void;
  globalChatOpen?: boolean;
  onGlobalChatOpenChange?: (open: boolean) => void;
  closePaperPanelSignal?: number;
  graphId?: string | null;
  userId?: string | null;
  saveState?: "idle" | "saving" | "saved" | "error";
  /** Version history: changes to mark, keyed like `authors`. Papers don't open while this is set. */
  highlights?: Record<string, CanvasHighlight>;
  /** Brings an item (keyed like `authors`) to the middle; a new `nonce` does it again. */
  focusItem?: { key: string; nonce: number } | null;
}

/** A change marked on the canvas in the version history. */
export interface CanvasHighlight { color: string; label: string; removed?: boolean; text?: TextChange[] }

interface HoverPreviewState {
  nodeId: number;
  rect: DOMRect;
}

type PaperAccessState = PaperAccessResponse | {
  accessStatus: "checking";
  message: string;
} | {
  accessStatus: "failed";
  message: string;
};

export function TimelineCanvas({
  data,
  authors,
  onGraphAction,
  history,
  onLineageChanges,
  agentKickoff,
  onAgentKickoffSent,
  onNoteChanges,
  onNodeColorChanges,
  canvasDetails,
  onCanvasDetailsChange,
  lockedNodeOpenalexId,
  onUsageChanged,
  readOnly = false,
  hoverPreviewEnabled = true,
  onToggleHoverPreview,
  globalChatOpen = false,
  onGlobalChatOpenChange,
  closePaperPanelSignal = 0,
  graphId,
  userId,
  saveState = "idle",
  highlights,
  focusItem,
}: TimelineCanvasProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const gRef = useRef<SVGGElement>(null);
  const nodeLayerRef = useRef<HTMLDivElement>(null);
  const hasCentered = useRef(false);

  const panRef = useRef({ x: 0, y: 0 });
  const zoomRef = useRef(1);
  const isPanningRef = useRef(false);
  const panStartRef = useRef({ x: 0, y: 0 });

  // Touch tracking (used by TouchEvent handlers below)
  const lastPinchDistRef = useRef<number | null>(null);
  const touchStartRef = useRef({ x: 0, y: 0 });
  const touchDidMoveRef = useRef(false);
  const touchOnCanvasRef = useRef(false); // true when touch started on SVG, not a UI panel
  const suppressNodeClickRef = useRef(false);

  const [zoomDisplay, setZoomDisplay] = useState(1);
  const [minimapEnabled, setMinimapEnabled] = useState(true);
  const [authorMarksEnabled, setAuthorMarksEnabled] = useState(false);
  const viewListenersRef = useRef(new Set<() => void>());
  const [addPaperOpen, setAddPaperOpen] = useState(false);
  const [agentMentionRequest, setAgentMentionRequest] = useState<{ paperId: string; nonce: number; quote?: string } | null>(null);
  const [isOutOfView, setIsOutOfView] = useState(false);
  const [cursorStyle, setCursorStyle] = useState("default");
  const [activeNodeId, setActiveNodeId] = useState<number | null>(null);
  const [chatHistories, setChatHistories] = useState<Record<number, ChatMessage[]>>({});
  const [activePaperNavigationIds, setActivePaperNavigationIds] = useState<Record<number, string>>({});
  const [chatInput, setChatInput] = useState("");
  const [selectedExcerptByNode, setSelectedExcerptByNode] = useState<Record<number, string>>({});
  const [isThinking, setIsThinking] = useState(false);
  const [editingNodeId, setEditingNodeId] = useState<number | null>(null);
  const [isMobileViewport, setIsMobileViewport] = useState(false);
  const [detailPanelWidth, setDetailPanelWidth] = useState(DETAIL_PANEL_DEFAULT_WIDTH);
  const detailPanelWidthRef = useRef(DETAIL_PANEL_DEFAULT_WIDTH);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const chatInputRef = useRef<HTMLInputElement>(null);
  const msgIdRef = useRef(0);
  const [highlightedPaperIds, setHighlightedPaperIds] = useState<Set<string>>(new Set());
  const [mentionedPaperIds, setMentionedPaperIds] = useState<Set<string>>(new Set());
  const [hoveredNode, setHoveredNode] = useState<HoverPreviewState | null>(null);
  const hoverHideTimeoutRef = useRef<number | null>(null);
  const panelResizeStateRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const accessChecksInFlightRef = useRef<Set<string>>(new Set());
  const chatHistoryLoadsRef = useRef<Set<string>>(new Set());
  const previousClosePaperPanelSignalRef = useRef(closePaperPanelSignal);
  const activePaperStreamsRef = useRef<Record<number, string>>({});
  const [paperAccessById, setPaperAccessById] = useState<Record<string, PaperAccessState>>({});
  const paperReaderRequestRef = useRef(0);
  const [paperReaderOpen, setPaperReaderOpen] = useState(false);
  const [paperReaderContent, setPaperReaderContent] = useState<PaperContentResponse | null>(null);
  const [paperReaderLoading, setPaperReaderLoading] = useState(false);
  const [paperReaderError, setPaperReaderError] = useState<string | null>(null);
  const noteIdRef = useRef(0);
  const [specialNoteTargetNodeId, setSpecialNoteTargetNodeId] = useState<number | null>(null);
  const [specialNoteUploadState, setSpecialNoteUploadState] = useState<"idle" | "uploading">("idle");
  const [specialNoteError, setSpecialNoteError] = useState<string | null>(null);
  const [specialNoteUsage, setSpecialNoteUsage] = useState<SpecialNoteFileListResponse>({
    items: [],
    usedBytes: 0,
    limitBytes: SPECIAL_NOTE_STORAGE_LIMIT_BYTES,
  });
  const [specialNotePreviewUrls, setSpecialNotePreviewUrls] = useState<Record<string, SpecialNotePreviewUrl>>({});
  // Files whose note is still on the canvas but whose upload is gone (deleted, then the note came back by undo).
  const [missingSpecialFileIds, setMissingSpecialFileIds] = useState<Set<string>>(new Set());
  const markSpecialFileMissing = useCallback((fileId: string) => {
    setMissingSpecialFileIds((current) => current.has(fileId) ? current : new Set(current).add(fileId));
  }, []);
  const specialNotePreviewRequestsRef = useRef(new Set<string>());
  const [specialNoteViewer, setSpecialNoteViewer] = useState<{ file: SpecialNoteFile; url: string } | null>(null);
  const [deletingSpecialNoteId, setDeletingSpecialNoteId] = useState<string | null>(null);

  // Track the latest generation so only new nodes animate
  const latestGenRef = useRef(0);
  const [latestGeneration, setLatestGeneration] = useState(0);

  // Update latest generation when data changes
  useEffect(() => {
    let maxGen = 0;
    for (const n of Object.values(data.nodes)) {
      if (n.generation > maxGen) maxGen = n.generation;
    }
    if (maxGen > latestGenRef.current) {
      latestGenRef.current = maxGen;
      setLatestGeneration(maxGen);
    }
  }, [data]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Reset transient canvas state for a new graph.
    setHighlightedPaperIds(new Set());
    setMentionedPaperIds(new Set());
    setEditingNodeId(null);
  }, [data]);

  const handleGlobalHighlight = useCallback((ids: string[]) => {
    setHighlightedPaperIds(new Set(ids));
  }, []);

  const handleGlobalMentionedPaperIdsChange = useCallback((ids: string[]) => {
    setMentionedPaperIds(new Set(ids));
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Reset restored chat state when the active graph changes.
    setChatHistories({});
    setActivePaperNavigationIds({});
    chatHistoryLoadsRef.current.clear();
    setSelectedExcerptByNode({});
    setPaperReaderOpen(false);
    setPaperReaderContent(null);
    setPaperReaderError(null);
    setSpecialNoteTargetNodeId(null);
    setSpecialNoteError(null);
    setSpecialNoteUsage({ items: [], usedBytes: 0, limitBytes: SPECIAL_NOTE_STORAGE_LIMIT_BYTES });
    setSpecialNotePreviewUrls({});
    specialNotePreviewRequestsRef.current.clear();
    setSpecialNoteViewer(null);
    setDeletingSpecialNoteId(null);
  }, [graphId, userId]);

  useEffect(() => {
    if (!graphId || !userId || readOnly) return;
    let cancelled = false;
    void listSpecialNoteFiles(graphId, userId)
      .then((usage) => {
        if (!cancelled) setSpecialNoteUsage(usage);
      })
      .catch(() => {
        // The graph and note metadata still render if storage is temporarily unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, [graphId, readOnly, userId]);

  useEffect(() => {
    if (previousClosePaperPanelSignalRef.current === closePaperPanelSignal) return;
    previousClosePaperPanelSignalRef.current = closePaperPanelSignal;
    // The agent (left) and the paper (right) sit side by side on desktop; on a phone each fills the screen.
    if (!isMobileViewport) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Closing the paper panel in response to a parent signal.
    setActiveNodeId(null);
    setPaperReaderOpen(false);
  }, [closePaperPanelSignal, isMobileViewport]);

  useEffect(() => {
    if (!graphId || !userId || activeNodeId === null) return;
    const paperId = data.nodes[activeNodeId]?.paper.openalexId;
    if (!paperId) return;
    const historyKey = `${graphId}:${paperId}`;
    if (chatHistoryLoadsRef.current.has(historyKey)) return;
    chatHistoryLoadsRef.current.add(historyKey);
    const targetNodeId = activeNodeId;
    let cancelled = false;
    void openChatSession(graphId, userId, "paper", paperId)
      .then((session) => {
        if (
          cancelled ||
          activeNodeId !== targetNodeId ||
          data.nodes[targetNodeId]?.paper.openalexId !== paperId
        ) {
          return;
        }
        const restored: ChatMessage[] = session.messages.map((message) => ({
          id: message.id,
          role: message.role,
          content: message.content,
          selectedExcerpt: selectedExcerptFromToolUses(message.toolUses),
          suggestion: null,
          citations: message.citations,
        }));
        setChatHistories((current) => (
          current[targetNodeId]?.length
            ? current
            : { ...current, [targetNodeId]: capNodeMessages(restored) }
        ));
      })
      .catch(() => {
        chatHistoryLoadsRef.current.delete(historyKey);
      });
    return () => {
      cancelled = true;
    };
  }, [activeNodeId, data.nodes, graphId, userId]);

  useEffect(() => {
    if (activeNodeId === null) return;
    const openalexId = data.nodes[activeNodeId]?.paper.openalexId;
    if (!openalexId || paperAccessById[openalexId] || accessChecksInFlightRef.current.has(openalexId)) {
      return;
    }

    accessChecksInFlightRef.current.add(openalexId);
    setPaperAccessById((current) => ({
      ...current,
      [openalexId]: { accessStatus: "checking", message: "Checking whether complete paper text can be retrieved." },
    }));
    void fetchPaperAccess(openalexId)
      .then((result) => {
        setPaperAccessById((current) => ({ ...current, [openalexId]: result }));
      })
      .catch(() => {
        setPaperAccessById((current) => ({
          ...current,
          [openalexId]: { accessStatus: "failed", message: "The access check failed. Try again later." },
        }));
      })
      .finally(() => {
        accessChecksInFlightRef.current.delete(openalexId);
      });
  }, [activeNodeId, data.nodes, paperAccessById]);

  useEffect(() => {
    return () => {
      if (hoverHideTimeoutRef.current) {
        window.clearTimeout(hoverHideTimeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const storedWidth = window.localStorage.getItem(DETAIL_PANEL_WIDTH_KEY);
      if (!storedWidth) return;
      const parsed = Number(storedWidth);
      if (Number.isFinite(parsed)) {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- Restore the persisted panel width.
        setDetailPanelWidth(parsed);
      }
    } catch {
      // Ignore restricted-storage failures and keep the in-memory default.
    }
  }, []);

  useEffect(() => {
    detailPanelWidthRef.current = detailPanelWidth;
  }, [detailPanelWidth]);

  const allNodes = Object.values(data.nodes);
  // Notes that fit their text are as tall as they measure, so links, bounds and the minimap use that height. A
  // height the researcher dragged is the one to draw, never the last one measured.
  const [noteHeights, setNoteHeights] = useState<Record<string, number>>({});
  const handleMeasureNote = useCallback((noteId: string, height: number) => {
    setNoteHeights((heights) => heights[noteId] === height ? heights : { ...heights, [noteId]: height });
  }, []);
  const fittedNotes = useMemo<Record<string, TimelineNote>>(() => Object.fromEntries(
    Object.entries(data.notes ?? {}).map(([id, note]) => [id, !isSpecialNote(note) && !note.fixedHeight && noteHeights[id] ? { ...note, height: noteHeights[id] } : note]),
  ), [data.notes, noteHeights]);
  const allNotes = Object.values(fittedNotes);
  const maxX =
    allNodes.length === 0 && allNotes.length === 0
      ? NODE_DIMENSIONS.width + 120
      : Math.max(
          ...allNodes.map((n) => n.x + NODE_DIMENSIONS.width),
          ...allNotes.map((note) => note.x + (note.width ?? TIMELINE_NOTE_DEFAULT_WIDTH)),
        ) + 120;
  const maxY =
    allNodes.length === 0 && allNotes.length === 0
      ? NODE_DIMENSIONS.height + 120
      : Math.max(
          ...allNodes.map((n) => n.y + NODE_DIMENSIONS.height),
          ...allNotes.map((note) => note.y + (note.height ?? (isSpecialNote(note) ? SPECIAL_NOTE_MIN_HEIGHT : TIMELINE_NOTE_MIN_HEIGHT))),
        ) + 120;

  // The box the papers and notes actually occupy, so fitting zooms to the content rather than to the
  // empty space between the canvas origin and wherever the first card sits.
  const hasContent = allNodes.length > 0 || allNotes.length > 0;
  const contentBounds = {
    minX: hasContent ? Math.min(...allNodes.map((n) => n.x), ...allNotes.map((note) => note.x)) : 0,
    minY: hasContent ? Math.min(...allNodes.map((n) => n.y), ...allNotes.map((note) => note.y)) : 0,
    maxX: maxX - 120,
    maxY: maxY - 120,
  };
  // Read-only notes without a stored height grow to fit their text, so their real bottom edge is only
  // known once they render. Measure them, falling back to the stored or minimum height.
  const renderedMaxY = useCallback((estimate: number) => {
    let bottom = estimate;
    // Notes sit directly in the absolutely positioned node layer, so offsetTop is their canvas y.
    nodeLayerRef.current?.querySelectorAll<HTMLElement>("[data-note-id]").forEach((element) => {
      bottom = Math.max(bottom, element.offsetTop + element.offsetHeight);
    });
    return bottom;
  }, []);

  const applyTransform = useCallback(() => {
    if (gRef.current) {
      const { x, y } = panRef.current;
      const z = zoomRef.current;
      gRef.current.setAttribute(
        "transform",
        `translate(${x}, ${y}) scale(${z})`
      );
    }
    if (nodeLayerRef.current) {
      const { x, y } = panRef.current;
      const z = zoomRef.current;
      nodeLayerRef.current.style.transform = `translate(${x}px, ${y}px) scale(${z})`;
    }
    if (containerRef.current) {
      const { clientWidth, clientHeight } = containerRef.current;
      const { x, y } = panRef.current;
      const z = zoomRef.current;
      // Measure the cards themselves, not the empty space between the canvas origin and the first card.
      const contentLeft = x + contentBounds.minX * z;
      const contentTop = y + contentBounds.minY * z;
      const contentRight = x + contentBounds.maxX * z;
      const contentBottom = y + renderedMaxY(contentBounds.maxY) * z;
      const TOLERANCE = 2;
      const outOfView = !(contentLeft >= -TOLERANCE && contentTop >= -TOLERANCE && contentRight <= clientWidth + TOLERANCE && contentBottom <= clientHeight + TOLERANCE);
      setIsOutOfView(outOfView);
    }
    viewListenersRef.current.forEach((listener) => listener());
  }, [contentBounds.minX, contentBounds.minY, contentBounds.maxX, contentBounds.maxY, renderedMaxY]);

  useEffect(() => {
    try {
      if (window.localStorage.getItem(MINIMAP_STORAGE_KEY) === "false") {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- Hydrate the persisted minimap preference.
        setMinimapEnabled(false);
      }
      if (window.localStorage.getItem(AUTHORS_STORAGE_KEY) === "true") setAuthorMarksEnabled(true);
    } catch {
      // Storage can be blocked; both just keep their defaults.
    }
  }, []);

  const toggleMinimap = useCallback(() => {
    setMinimapEnabled((value) => {
      try {
        window.localStorage.setItem(MINIMAP_STORAGE_KEY, String(!value));
      } catch {
        // Not persisting is fine.
      }
      return !value;
    });
  }, []);

  const toggleAuthorMarks = () => {
    const next = !authorMarksEnabled;
    setAuthorMarksEnabled(next);
    try {
      window.localStorage.setItem(AUTHORS_STORAGE_KEY, String(next));
    } catch {
      // Not persisting is fine.
    }
  };

  const subscribeToView = useCallback((listener: () => void) => {
    viewListenersRef.current.add(listener);
    return () => {
      viewListenersRef.current.delete(listener);
    };
  }, []);

  const getMinimapView = useCallback(() => {
    const el = containerRef.current;
    if (!el) return null;
    const z = zoomRef.current;
    return {
      x: -panRef.current.x / z,
      y: -panRef.current.y / z,
      width: el.clientWidth / z,
      height: el.clientHeight / z,
    };
  }, []);

  const navigateFromMinimap = useCallback((x: number, y: number) => {
    const el = containerRef.current;
    if (!el) return;
    const z = zoomRef.current;
    panRef.current = { x: el.clientWidth / 2 - x * z, y: el.clientHeight / 2 - y * z };
    applyTransform();
  }, [applyTransform]);

  // Wheel: zoom (pinch / ctrl+scroll) or pan (plain scroll)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      if (isPanningRef.current) return;
      // A dialog over the canvas scrolls its own content.
      if (e.target instanceof Element && e.target.closest("[role='dialog']")) return;

      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const sign = Math.sign(e.deltaY);
        const abs = Math.min(Math.abs(e.deltaY), 10);
        const delta = -sign * abs * 0.01;
        const oldZoom = zoomRef.current;
        const newZoom = Math.min(Math.max(oldZoom + delta, 0.3), 2.5);

        // Cursor position relative to the container
        const rect = el.getBoundingClientRect();
        const mouseX = e.clientX - rect.left;
        const mouseY = e.clientY - rect.top;

        // Adjust pan so the canvas point under the cursor stays fixed:
        // newPan = mouse + (pan - mouse) * (newZoom / oldZoom)
        panRef.current = {
          x: mouseX + (panRef.current.x - mouseX) * (newZoom / oldZoom),
          y: mouseY + (panRef.current.y - mouseY) * (newZoom / oldZoom),
        };

        zoomRef.current = newZoom;
        applyTransform();
        setZoomDisplay(Math.round(newZoom * 100));
      } else {
        panRef.current = {
          x: panRef.current.x - e.deltaX,
          y: panRef.current.y - e.deltaY,
        };
        applyTransform();
      }
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [applyTransform]);

  // Mouse/pen panning — middle-click or alt+left-drag
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === "touch") return; // handled by TouchEvent listeners
      if (e.button === 1 || (e.button === 0 && e.altKey)) {
        isPanningRef.current = true;
        panStartRef.current = { x: e.clientX - panRef.current.x, y: e.clientY - panRef.current.y };
        setCursorStyle("grabbing");
        el.setPointerCapture(e.pointerId);
      }
    };
    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      if (!isPanningRef.current) return;
      panRef.current = { x: e.clientX - panStartRef.current.x, y: e.clientY - panStartRef.current.y };
      applyTransform();
    };
    const onPointerUp = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      if (isPanningRef.current) { isPanningRef.current = false; setCursorStyle("default"); }
    };
    const onPointerLeave = (e: PointerEvent) => {
      if (e.pointerType !== "touch" && isPanningRef.current) { isPanningRef.current = false; setCursorStyle("default"); }
    };

    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("pointermove", onPointerMove);
    el.addEventListener("pointerup", onPointerUp);
    el.addEventListener("pointerleave", onPointerLeave);
    return () => {
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("pointermove", onPointerMove);
      el.removeEventListener("pointerup", onPointerUp);
      el.removeEventListener("pointerleave", onPointerLeave);
    };
  }, [applyTransform]);

  // Touch panning + pinch-to-zoom — uses TouchEvent directly for reliable mobile support
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const onTouchStart = (e: TouchEvent) => {
      // Treat touches as canvas gestures unless they start inside explicit UI chrome.
      // Nodes render in a plain HTML overlay layer while edges stay in SVG, and
      // touch retargeting can be inconsistent across browsers and between those
      // layers. Checking for explicit UI chrome is more reliable than trying to
      // infer whether the touch started on the "canvas" itself.
      const target = e.target;
      const targetElement =
        target instanceof Element
          ? target
          : target instanceof Node
            ? target.parentElement
            : null;
      touchOnCanvasRef.current = !targetElement?.closest("[data-canvas-ui='true']");
      if (!touchOnCanvasRef.current) return;
      suppressNodeClickRef.current = false;
      if (e.touches.length > 1) {
        e.preventDefault();
      }

      if (e.touches.length === 1) {
        const t = e.touches[0];
        touchStartRef.current = { x: t.clientX, y: t.clientY };
        touchDidMoveRef.current = false;
        isPanningRef.current = false;
        panStartRef.current = { x: t.clientX - panRef.current.x, y: t.clientY - panRef.current.y };
      } else if (e.touches.length === 2) {
        isPanningRef.current = false;
        suppressNodeClickRef.current = true;
        const t0 = e.touches[0];
        const t1 = e.touches[1];
        const dx = t0.clientX - t1.clientX;
        const dy = t0.clientY - t1.clientY;
        lastPinchDistRef.current = Math.sqrt(dx * dx + dy * dy);
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!touchOnCanvasRef.current) return; // let chat panels / UI scroll normally
      e.preventDefault(); // block browser scroll on the canvas

      if (e.touches.length === 2) {
        const t0 = e.touches[0];
        const t1 = e.touches[1];
        const dx = t0.clientX - t1.clientX;
        const dy = t0.clientY - t1.clientY;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (lastPinchDistRef.current !== null && dist > 0) {
          const scale = dist / lastPinchDistRef.current;
          const rect = el.getBoundingClientRect();
          const cx = (t0.clientX + t1.clientX) / 2 - rect.left;
          const cy = (t0.clientY + t1.clientY) / 2 - rect.top;
          const oldZoom = zoomRef.current;
          const newZoom = Math.min(Math.max(oldZoom * scale, 0.3), 2.5);
          panRef.current = {
            x: cx + (panRef.current.x - cx) * (newZoom / oldZoom),
            y: cy + (panRef.current.y - cy) * (newZoom / oldZoom),
          };
          zoomRef.current = newZoom;
          applyTransform();
          setZoomDisplay(Math.round(newZoom * 100));
        }
        lastPinchDistRef.current = dist;
        return;
      }

      if (e.touches.length === 1) {
        const t = e.touches[0];
        if (!touchDidMoveRef.current) {
          const ddx = t.clientX - touchStartRef.current.x;
          const ddy = t.clientY - touchStartRef.current.y;
          if (Math.sqrt(ddx * ddx + ddy * ddy) > 8) {
            touchDidMoveRef.current = true;
            isPanningRef.current = true;
            suppressNodeClickRef.current = true;
          }
        }
        if (!isPanningRef.current) return;
        panRef.current = { x: t.clientX - panStartRef.current.x, y: t.clientY - panStartRef.current.y };
        applyTransform();
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length === 0) {
        isPanningRef.current = false;
        touchDidMoveRef.current = false;
        lastPinchDistRef.current = null;
        touchOnCanvasRef.current = false;
        if (suppressNodeClickRef.current) {
          window.setTimeout(() => {
            suppressNodeClickRef.current = false;
          }, 0);
        }
      } else if (e.touches.length === 1) {
        // 2→1 finger: reset single-finger state without committing a pan
        lastPinchDistRef.current = null;
        isPanningRef.current = false;
        touchDidMoveRef.current = false;
        const t = e.touches[0];
        touchStartRef.current = { x: t.clientX, y: t.clientY };
        panStartRef.current = { x: t.clientX - panRef.current.x, y: t.clientY - panRef.current.y };
      }
    };

    el.addEventListener("touchstart", onTouchStart, { passive: false });
    el.addEventListener("touchmove", onTouchMove, { passive: false }); // false so preventDefault works
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });
    return () => {
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [applyTransform]);

  const isHistoryView = Boolean(highlights);
  const handleNodeClick = useCallback((id: number) => {
    if (suppressNodeClickRef.current || isHistoryView) return;
    setActiveNodeId((prev) => (prev === id ? null : id));
    if (isMobileViewport) onGlobalChatOpenChange?.(false);
    setHoveredNode(null);
    setChatInput("");
    setIsThinking(Object.keys(activePaperStreamsRef.current).length > 0);
  }, [isHistoryView, isMobileViewport, onGlobalChatOpenChange]);

  const clearHoverHideTimeout = useCallback(() => {
    if (hoverHideTimeoutRef.current) {
      window.clearTimeout(hoverHideTimeoutRef.current);
      hoverHideTimeoutRef.current = null;
    }
  }, []);

  const clearHoveredPreview = useCallback(() => {
    clearHoverHideTimeout();
    setHoveredNode(null);
  }, [clearHoverHideTimeout]);

  const handleNodeHoverStart = useCallback(
    (id: number, rect: DOMRect) => {
      if (
        !hoverPreviewEnabled ||
        activeNodeId ||
        typeof window === "undefined" ||
        window.innerWidth <= TIMELINE_MOBILE_BREAKPOINT_PX
      ) return;
      clearHoverHideTimeout();
      setHoveredNode({ nodeId: id, rect });
    },
    [activeNodeId, clearHoverHideTimeout, hoverPreviewEnabled]
  );

  const handleNodeHoverEnd = useCallback(
    (id: number) => {
      if (hoveredNode?.nodeId !== id) return;
      clearHoverHideTimeout();
      hoverHideTimeoutRef.current = window.setTimeout(() => {
        setHoveredNode((current) => (current?.nodeId === id ? null : current));
        hoverHideTimeoutRef.current = null;
      }, 120);
    },
    [clearHoverHideTimeout, hoveredNode]
  );

  useEffect(() => {
    if (typeof window === "undefined") return;

    const mediaQuery = window.matchMedia(`(max-width: ${TIMELINE_MOBILE_BREAKPOINT_PX}px)`);
    const handleBreakpointChange = (event?: MediaQueryListEvent) => {
      const matches = event?.matches ?? mediaQuery.matches;
      setIsMobileViewport(matches);
      if (matches) {
        clearHoveredPreview();
      }
    };

    handleBreakpointChange();

    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", handleBreakpointChange);
      return () => {
        mediaQuery.removeEventListener("change", handleBreakpointChange);
      };
    }

    mediaQuery.addListener(handleBreakpointChange);
    return () => {
      mediaQuery.removeListener(handleBreakpointChange);
    };
  }, [clearHoveredPreview]);

  const getClampedDetailPanelWidth = useCallback(
    (desiredWidth: number) => {
      const containerWidth = containerRef.current?.clientWidth ?? DETAIL_PANEL_MAX_WIDTH;
      const safeMax = Math.min(
        DETAIL_PANEL_MAX_WIDTH,
        Math.max(DETAIL_PANEL_MIN_WIDTH, containerWidth - 120),
      );
      return Math.min(safeMax, Math.max(DETAIL_PANEL_MIN_WIDTH, desiredWidth));
    },
    []
  );

  useEffect(() => {
    if (isMobileViewport) return;
    const clamped = getClampedDetailPanelWidth(detailPanelWidth);
    if (clamped !== detailPanelWidth) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- Keep the panel width inside viewport bounds.
      setDetailPanelWidth(clamped);
    }
  }, [detailPanelWidth, getClampedDetailPanelWidth, isMobileViewport]);

  const handleDetailPanelResizeStart = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (isMobileViewport) return;
      event.preventDefault();
      event.stopPropagation();
      panelResizeStateRef.current = {
        startX: event.clientX,
        startWidth: detailPanelWidth,
      };

      const handlePointerMove = (moveEvent: PointerEvent) => {
        const current = panelResizeStateRef.current;
        if (!current) return;
        const nextWidth = getClampedDetailPanelWidth(current.startWidth - (moveEvent.clientX - current.startX));
        detailPanelWidthRef.current = nextWidth;
        setDetailPanelWidth(nextWidth);
      };

      const handlePointerUp = () => {
        panelResizeStateRef.current = null;
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", handlePointerUp);
        try {
          window.localStorage.setItem(DETAIL_PANEL_WIDTH_KEY, String(detailPanelWidthRef.current));
        } catch {
          // Ignore restricted-storage failures and keep the in-memory width.
        }
      };

      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", handlePointerUp);
    },
    [detailPanelWidth, getClampedDetailPanelWidth, isMobileViewport]
  );

  /** Where a paper or note is on the canvas, by its key ("paper:<openalexId>", "note:<id>"). */
  const itemFrame = (key: string) => {
    if (key.startsWith("note:")) {
      const note = fittedNotes[key.slice(5)];
      return note && {
        left: note.x, top: note.y, width: note.width ?? TIMELINE_NOTE_DEFAULT_WIDTH,
        height: note.height ?? (isSpecialNote(note) ? SPECIAL_NOTE_MIN_HEIGHT : TIMELINE_NOTE_MIN_HEIGHT),
      };
    }
    const node = allNodes.find((candidate) => `paper:${candidate.paper.openalexId}` === key);
    return node && { left: node.x, top: node.y, ...NODE_DIMENSIONS };
  };

  const fitToView = () => {
    if (!containerRef.current) return;
    const { clientWidth, clientHeight } = containerRef.current;
    // Keep a margin round the content and clear the toolbar along the bottom.
    const margin = 48;
    const toolbar = 72;
    const width = Math.max(contentBounds.maxX - contentBounds.minX, 1);
    const height = Math.max(renderedMaxY(contentBounds.maxY) - contentBounds.minY, 1);
    const availableWidth = Math.max(clientWidth - margin * 2, 1);
    const availableHeight = Math.max(clientHeight - margin * 2 - toolbar, 1);
    const fitZoom = Math.min(availableWidth / width, availableHeight / height, 1.25);
    zoomRef.current = fitZoom;
    panRef.current = {
      x: (clientWidth - width * fitZoom) / 2 - contentBounds.minX * fitZoom,
      y: (clientHeight - toolbar - height * fitZoom) / 2 - contentBounds.minY * fitZoom,
    };
    applyTransform();
    setZoomDisplay(Math.round(fitZoom * 100));
  };

  // Initial mount: fit-to-view on mobile, 1:1 centered on desktop
  useEffect(() => {
    if (containerRef.current && !hasCentered.current) {
      const { clientWidth, clientHeight } = containerRef.current;
      const isMobile = clientWidth <= TIMELINE_MOBILE_BREAKPOINT_PX; // matches globals.css 40rem breakpoint
      const fitZoom = Math.min(clientWidth / maxX, clientHeight / maxY, 1);
      const initialZoom = isMobile || isHistoryView ? fitZoom : 1;
      zoomRef.current = initialZoom;
      panRef.current = {
        x: (clientWidth - maxX * initialZoom) / 2,
        y: (clientHeight - maxY * initialZoom) / 2,
      };
      applyTransform();
      setZoomDisplay(Math.round(initialZoom * 100));
      hasCentered.current = true;
    }
  }, [applyTransform, isHistoryView, maxX, maxY]);

  // Another version can have everything somewhere else. Keep the view unless none of it is on screen.
  useEffect(() => {
    if (!isHistoryView || !hasContent || !containerRef.current) return;
    const { clientWidth, clientHeight } = containerRef.current;
    const { x, y } = panRef.current;
    const zoom = zoomRef.current;
    const keys = [...allNodes.map((node) => `paper:${node.paper.openalexId}`), ...allNotes.map((note) => `note:${note.id}`)];
    const visible = keys.some((key) => {
      const frame = itemFrame(key);
      return frame && frame.left * zoom + x < clientWidth && (frame.left + frame.width) * zoom + x > 0
        && frame.top * zoom + y < clientHeight && (frame.top + frame.height) * zoom + y > 0;
    });
    if (!visible) fitToView();
    // Only when another version is shown, not as notes are measured.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, isHistoryView]);

  useEffect(() => {
    const frame = focusItem && itemFrame(focusItem.key);
    if (!frame) return;
    const el = containerRef.current;
    if (!el) return;
    const from = { ...panRef.current, zoom: zoomRef.current };
    // Close enough to read what changed.
    const zoom = Math.max(from.zoom, 0.8);
    const to = {
      x: el.clientWidth / 2 - (frame.left + frame.width / 2) * zoom,
      y: el.clientHeight / 2 - (frame.top + frame.height / 2) * zoom,
    };
    const duration = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 280;
    const start = performance.now();
    let request = 0;
    const move = (now: number) => {
      const t = duration ? Math.min(Math.max((now - start) / duration, 0), 1) : 1;
      const eased = 1 - (1 - t) ** 3;
      zoomRef.current = from.zoom + (zoom - from.zoom) * eased;
      panRef.current = { x: from.x + (to.x - from.x) * eased, y: from.y + (to.y - from.y) * eased };
      applyTransform();
      if (t < 1) request = requestAnimationFrame(move);
      else setZoomDisplay(Math.round(zoom * 100));
    };
    request = requestAnimationFrame(move);
    // The researcher taking hold of the canvas wins.
    const stop = () => cancelAnimationFrame(request);
    el.addEventListener("wheel", stop, { passive: true });
    el.addEventListener("pointerdown", stop);
    return () => {
      stop();
      el.removeEventListener("wheel", stop);
      el.removeEventListener("pointerdown", stop);
    };
    // Only when asked to: redrawing or re-measuring must not move the view back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusItem]);

  const nodeArray = Object.values(data.nodes);
  const noteArray = allNotes;
  const shownAuthors = authorMarksEnabled ? authors : undefined;
  const specialNotes = useMemo(
    () => Object.values(data.notes ?? {}).filter((note) => isSpecialNote(note) && Boolean(note.specialNote)),
    [data.notes],
  );

  useEffect(() => {
    if (!graphId || !userId || readOnly || !specialNotes.length) return;
    let cancelled = false;
    const now = Date.now();
    const missingPreviewFiles = specialNotes
      .map((note) => note.specialNote!)
      .filter((file, index, files) => files.findIndex((candidate) => candidate.id === file.id) === index)
      .filter((file) => {
        const requestKey = `${graphId}:${file.id}`;
        const cached = specialNotePreviewUrls[file.id];
        return (!cached || cached.expiresAt <= now) && !missingSpecialFileIds.has(file.id) && !specialNotePreviewRequestsRef.current.has(requestKey);
      });
    if (!missingPreviewFiles.length) return;
    const requestKeys = missingPreviewFiles.map((file) => `${graphId}:${file.id}`);
    requestKeys.forEach((key) => specialNotePreviewRequestsRef.current.add(key));
    void Promise.allSettled(
      missingPreviewFiles.map(async (file) => ({
        id: file.id,
        url: await fetchSpecialNoteFileUrl(graphId, userId, file.id),
        expiresAt: Date.now() + SPECIAL_NOTE_SIGNED_URL_TTL_MS,
      })),
    ).then((results) => {
      if (cancelled) return;
      const previews = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
      // Store the previews that worked before marking any missing file, so that change can't drop them.
      if (previews.length) {
        setSpecialNotePreviewUrls((current) => ({
          ...current,
          ...Object.fromEntries(previews.map((preview) => [preview.id, { url: preview.url, expiresAt: preview.expiresAt }])),
        }));
      }
      results.forEach((result, index) => {
        if (result.status === "rejected" && result.reason instanceof APIError && result.reason.status === 404) {
          markSpecialFileMissing(missingPreviewFiles[index].id);
        }
      });
      // A document-style thumbnail remains available when a preview URL cannot be created.
    }).finally(() => {
      requestKeys.forEach((key) => specialNotePreviewRequestsRef.current.delete(key));
    });
    return () => {
      cancelled = true;
    };
  }, [graphId, markSpecialFileMissing, missingSpecialFileIds, readOnly, specialNotePreviewUrls, specialNotes, userId]);

  // Derive edges from adjacency list (single source of truth)
  const edgesForRender = Object.entries(data.adjacency).flatMap(
    ([fromIdStr, children]) => {
      const fromId = Number(fromIdStr);
      return children.map((toId) => ({
        from: fromId,
        to: toId,
        relation: data.edgeRelations?.[`${fromId}->${toId}`] ?? "influenced",
      }));
    }
  );
  const noteEdgesForRender = (data.noteEdges ?? []).filter((edge) => data.notes?.[edge.noteId] && data.nodes[edge.nodeId]);
  const noteConnectionCounts = new Map<string, number>();
  const noteIdsConnectedToActiveNode = new Set<string>();
  noteEdgesForRender.forEach((edge) => {
    noteConnectionCounts.set(edge.noteId, (noteConnectionCounts.get(edge.noteId) ?? 0) + 1);
    if (activeNodeId !== null && edge.nodeId === activeNodeId) {
      noteIdsConnectedToActiveNode.add(edge.noteId);
    }
  });

  const activeRelated = new Set<number>();
  if (activeNodeId !== null) {
    activeRelated.add(activeNodeId);
    const node = data.nodes[activeNodeId];
    if (node?.parentId !== null && node?.parentId !== undefined) activeRelated.add(node.parentId);
    // children are in adjacency
    (data.adjacency[activeNodeId] ?? []).forEach((c) => activeRelated.add(c));
  }

  const activeNode = activeNodeId !== null ? data.nodes[activeNodeId] : null;
  const paperNavigationItems = activeNodeId === null
    ? []
    : (chatHistories[activeNodeId] ?? [])
      .filter((message) => message.role === "user" && message.content.trim())
      .map((message) => ({ id: String(message.id), label: message.content.trim() }));
  const latestPaperNavigationId = paperNavigationItems[paperNavigationItems.length - 1]?.id ?? null;
  const activePaperNavigationId = activeNodeId === null
    ? null
    : activePaperNavigationIds[activeNodeId] ?? latestPaperNavigationId;

  useEffect(() => {
    if (activeNodeId === null || !latestPaperNavigationId) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Track the most recent chat message for the active paper.
    setActivePaperNavigationIds((current) => (
      current[activeNodeId] === latestPaperNavigationId
        ? current
        : { ...current, [activeNodeId]: latestPaperNavigationId }
    ));
  }, [activeNodeId, latestPaperNavigationId]);

  const jumpToPaperMessage = useCallback((messageId: string) => {
    if (activeNodeId === null) return;
    setActivePaperNavigationIds((current) => ({ ...current, [activeNodeId]: messageId }));
    document.getElementById(`paper-chat-${activeNodeId}-${messageId}`)?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
  }, [activeNodeId]);
  const graphActionsDisabled = readOnly;
  const activePaperHref = activeNode ? getPaperHref(activeNode) : null;
  const activePaperAccess = activeNode
    ? paperAccessById[activeNode.paper.openalexId] ?? {
        accessStatus: "checking" as const,
        message: "Checking whether complete paper text can be retrieved.",
      }
    : null;
  const isActivePaperCached = Boolean(
    activePaperAccess
    && activePaperAccess.accessStatus === "available"
    && "ingestionStatus" in activePaperAccess
    && activePaperAccess.ingestionStatus === "ready",
  );

  const closePaperReader = useCallback(() => {
    paperReaderRequestRef.current += 1;
    setPaperReaderOpen(false);
  }, []);

  const askSedimentAboutSelectedExcerpt = useCallback((excerpt: string) => {
    // The selected passage goes to the agent's composer, quoted and tagged with its paper.
    if (!activeNode) return;
    const quote = excerpt.trim().slice(0, 6_000);
    if (!quote) return;
    closePaperReader();
    setAgentMentionRequest((current) => ({ paperId: activeNode.paper.openalexId, nonce: (current?.nonce ?? 0) + 1, quote }));
    onGlobalChatOpenChange?.(true);
  }, [activeNode, closePaperReader, onGlobalChatOpenChange]);

  const openPaperReader = useCallback(() => {
    if (!activeNode || !graphId || !userId || !isActivePaperCached) return;
    const requestId = ++paperReaderRequestRef.current;
    setPaperReaderOpen(true);
    setPaperReaderContent(null);
    setPaperReaderError(null);
    setPaperReaderLoading(true);
    void fetchCachedPaperContent(graphId, userId, activeNode.paper.openalexId)
      .then((content) => {
        if (requestId === paperReaderRequestRef.current) setPaperReaderContent(content);
      })
      .catch((error) => {
        if (requestId === paperReaderRequestRef.current) {
          setPaperReaderError(error instanceof Error ? error.message : "Could not load the cached paper text.");
        }
      })
      .finally(() => {
        if (requestId === paperReaderRequestRef.current) setPaperReaderLoading(false);
      });
  }, [activeNode, graphId, isActivePaperCached, userId]);

  const activeSelectedExcerpt = activeNodeId !== null
    ? selectedExcerptByNode[activeNodeId] ?? null
    : null;

  // Auto-scroll chat to bottom when messages change
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chatHistories, isThinking]);

  const sendPaperQuestion = useCallback(
    (question: string) => {
      if (activeNodeId === null || !activeNode || !question.trim() || activePaperStreamsRef.current[activeNodeId]) return;
      const selectedExcerpt = selectedExcerptByNode[activeNodeId];

      const userMsg: ChatMessage = {
        id: `local-${++msgIdRef.current}`,
        role: "user",
        content: question.trim(),
        selectedExcerpt,
      };
      const query = question.trim();
      const currentNode = activeNode;
      const targetNodeId = activeNodeId;
      const assistantId = `stream-${Date.now()}-${msgIdRef.current + 1}`;
      activePaperStreamsRef.current[targetNodeId] = assistantId;
      setChatInput("");
      setSelectedExcerptByNode((current) => {
        const { [targetNodeId]: _selectedExcerpt, ...remaining } = current;
        return remaining;
      });
      setIsThinking(true);

      setChatHistories((prev) => ({
        ...prev,
        [targetNodeId]: capNodeMessages([
          ...(prev[targetNodeId] ?? []),
          userMsg,
          { id: assistantId, role: "assistant", content: "", pending: true, statusEvents: ["Starting chat"] },
        ]),
      }));

      const updateAssistant = (patch: Partial<ChatMessage>) => {
        setChatHistories((prev) => ({
          ...prev,
          [targetNodeId]: (prev[targetNodeId] ?? []).map((message) => (
            message.id === assistantId ? { ...message, ...patch } : message
          )),
        }));
      };

      const appendStatus = (status: string) => {
        setChatHistories((prev) => ({
          ...prev,
          [targetNodeId]: (prev[targetNodeId] ?? []).map((message) => (
            message.id === assistantId
              ? { ...message, statusEvents: [...(message.statusEvents ?? []), status].slice(-5) }
              : message
          )),
        }));
      };

      const upsertTool = (tool: ToolEvent) => {
        setChatHistories((prev) => ({
          ...prev,
          [targetNodeId]: (prev[targetNodeId] ?? []).map((message) => {
            if (message.id !== assistantId) return message;
            const existing = message.toolEvents ?? [];
            const priorIndex = existing.findIndex((item) => item.name === tool.name);
            const next = priorIndex >= 0
              ? existing.map((item, index) => index === priorIndex ? tool : item)
              : [...existing, tool];
            return { ...message, toolEvents: next };
          }),
        }));
      };

      void streamChatAboutPaper(
        currentNode,
        query,
        (event: PaperChatStreamEvent) => {
          if (event.type === "status") appendStatus(event.message);
          if (event.type === "tool_started") {
            upsertTool({ name: event.name, status: "started", label: toolLabel(event.name) });
          }
          if (event.type === "tool_completed") {
            upsertTool({
              name: event.name,
              status: event.status ?? "completed",
              label: toolLabel(event.name, event.status, event.result),
            });
          }
          if (event.type === "text_delta") {
            setChatHistories((prev) => ({
              ...prev,
              [targetNodeId]: (prev[targetNodeId] ?? []).map((message) => (
                message.id === assistantId
                  ? { ...message, content: `${message.content}${event.text}` }
                  : message
              )),
            }));
          }
          if (event.type === "citations") {
            updateAssistant({ citations: event.citations });
          }
          if (event.type === "message_completed") {
            updateAssistant({
              content: event.response.text,
              suggestion: event.response.suggestion,
              citations: event.response.citations ?? [],
              pending: false,
            });
          }
          if (event.type === "error") {
            updateAssistant({ content: event.detail || "Chat failed", pending: false });
          }
        },
        graphId && userId ? { graphId, userId } : undefined,
        selectedExcerpt,
      )
        .then((response) => {
          if (!response) return;
          updateAssistant({
            content: response.text,
            suggestion: response.suggestion,
            citations: response.citations ?? [],
            pending: false,
          });
        })
        .catch((error) => {
          updateAssistant({
            content: error instanceof Error ? error.message : "Chat failed",
            pending: false,
          });
        })
        .finally(() => {
          if (activePaperStreamsRef.current[targetNodeId] === assistantId) {
            delete activePaperStreamsRef.current[targetNodeId];
            setIsThinking(Object.keys(activePaperStreamsRef.current).length > 0);
          }
          onUsageChanged?.();
        });
    },
    [activeNode, activeNodeId, graphId, onUsageChanged, selectedExcerptByNode, userId]
  );

  const handleChatSubmit = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      sendPaperQuestion(chatInput);
    },
    [chatInput, sendPaperQuestion]
  );

  const handleSetNodeBorderColorForNode = useCallback(
    (nodeId: number, borderColor: NodeBorderColor | null) => {
      if (graphActionsDisabled || !data.nodes[nodeId]) return;
      onGraphAction?.({ type: "highlight_node", nodeId, borderColor });
      setEditingNodeId(null);
    },
    [data.nodes, graphActionsDisabled, onGraphAction],
  );

  const handleDeleteNode = useCallback((nodeId: number) => {
    const targetNode = data.nodes[nodeId];
    if (
      !targetNode ||
      graphActionsDisabled ||
      nodeId === data.rootId ||
      targetNode.paper.openalexId === lockedNodeOpenalexId
    ) {
      return;
    }
    onGraphAction?.({ type: "delete_node", nodeId });
    setEditingNodeId(null);
    setActiveNodeId((current) => (current === nodeId ? null : current));
  }, [data.nodes, data.rootId, graphActionsDisabled, lockedNodeOpenalexId, onGraphAction]);

  const handleAddPaper = useCallback((paper: GraphPaper, linkToNodeId: number | null) => {
    if (graphActionsDisabled) return;
    // Unlinked papers land in the middle of what the user is looking at.
    const container = containerRef.current;
    const zoom = zoomRef.current || 1;
    const centerX = ((container?.clientWidth ?? 0) / 2 - panRef.current.x) / zoom;
    const centerY = ((container?.clientHeight ?? 0) / 2 - panRef.current.y) / zoom;
    onGraphAction?.({
      type: "add_paper",
      paper,
      x: Math.round(centerX - NODE_DIMENSIONS.width / 2),
      y: Math.round(centerY - NODE_DIMENSIONS.height / 2),
      connectToNodeId: linkToNodeId,
    });
  }, [graphActionsDisabled, onGraphAction]);

  const canvasPaperOptions = useMemo(
    () => Object.values(data.nodes)
      .map((node) => ({ nodeId: node.id, openalexId: node.paper.openalexId, title: node.paper.title, year: node.paper.year }))
      .sort((a, b) => a.title.localeCompare(b.title)),
    [data.nodes],
  );

  const handleAddNoteForNode = useCallback((nodeId: number) => {
    const targetNode = data.nodes[nodeId];
    if (!targetNode || graphActionsDisabled) return;
    const noteId = `note-${Date.now()}-${++noteIdRef.current}`;
    const note: TimelineNote = {
      id: noteId,
      text: "",
      kind: "field_note",
      x: targetNode.x + NODE_DIMENSIONS.width + 56,
      y: targetNode.y,
      width: TIMELINE_NOTE_DEFAULT_WIDTH,
      height: TIMELINE_NOTE_MIN_HEIGHT,
      color: "amber",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    onGraphAction?.({ type: "add_note", note, connectToNodeId: nodeId, relation: "about" });
    setEditingNodeId(null);
  }, [data.nodes, graphActionsDisabled, onGraphAction]);

  const handleAddSpecialNoteForNode = useCallback((nodeId: number) => {
    if (!data.nodes[nodeId] || graphActionsDisabled) return;
    setSpecialNoteError(null);
    setSpecialNoteTargetNodeId(nodeId);
    setEditingNodeId(null);
  }, [data.nodes, graphActionsDisabled]);

  const handleSpecialNoteFilesSelected = useCallback(async (files: File[]) => {
    if (!graphId || !userId || specialNoteTargetNodeId === null) {
      setSpecialNoteError("Wait for this graph to save before adding a special note.");
      return;
    }
    const targetNode = data.nodes[specialNoteTargetNodeId];
    if (!targetNode) {
      setSpecialNoteError("The paper selected for this special note is no longer available.");
      return;
    }

    setSpecialNoteUploadState("uploading");
    setSpecialNoteError(null);
    const createdNotes: TimelineNote[] = [];
    const existingSpecialNotes = (data.noteEdges ?? []).filter((edge) => {
      const note = data.notes?.[edge.noteId];
      return edge.nodeId === specialNoteTargetNodeId && Boolean(note && isSpecialNote(note));
    }).length;
    let uploadError: string | null = null;

    for (const file of files) {
      try {
        const uploaded = await uploadSpecialNoteFile(graphId, userId, file);
        const now = new Date().toISOString();
        const positionOffset = (existingSpecialNotes + createdNotes.length) * SPECIAL_NOTE_STACK_OFFSET;
        createdNotes.push({
          id: `special-note-${uploaded.id}`,
          text: "",
          kind: "special_note",
          specialNote: uploaded,
          x: targetNode.x + NODE_DIMENSIONS.width + 56 + positionOffset,
          y: targetNode.y + positionOffset,
          width: TIMELINE_NOTE_DEFAULT_WIDTH,
          height: SPECIAL_NOTE_MIN_HEIGHT,
          color: "paper",
          createdAt: now,
          updatedAt: now,
        });
      } catch (error) {
        uploadError = error instanceof Error ? error.message : "Could not upload this special note.";
        break;
      }
    }

    if (createdNotes.length) {
      onGraphAction?.({
        type: "add_notes",
        notes: createdNotes,
        connectToNodeId: specialNoteTargetNodeId,
        relation: "about",
      });
      setSpecialNoteUsage((current) => {
        const knownIds = new Set(current.items.map((item) => item.id));
        const newItems = createdNotes
          .map((note) => note.specialNote!)
          .filter((item) => !knownIds.has(item.id));
        return {
          ...current,
          items: [...current.items, ...newItems],
          usedBytes: current.usedBytes + newItems.reduce((total, item) => total + item.sizeBytes, 0),
        };
      });
    }

    setSpecialNoteUploadState("idle");
    if (uploadError) {
      setSpecialNoteError(uploadError);
    } else {
      setSpecialNoteTargetNodeId(null);
    }
  }, [data.nodes, data.noteEdges, data.notes, graphId, onGraphAction, specialNoteTargetNodeId, userId]);

  const getZoom = useCallback(() => zoomRef.current, []);
  const draggingNodeRef = useRef(false);

  const [draggingNodeId, setDraggingNodeId] = useState<number | null>(null);
  const handleMoveNode = useCallback((nodeId: number, x: number, y: number) => {
    if (readOnly) return;
    draggingNodeRef.current = true;
    setDraggingNodeId(nodeId);
    setHoveredNode(null);
    onGraphAction?.({ type: "move_node", nodeId, x, y });
  }, [onGraphAction, readOnly]);

  const [moveEndTick, setMoveEndTick] = useState(0);
  const handleMoveNodeEnd = useCallback((nodeId: number) => {
    draggingNodeRef.current = false;
    setDraggingNodeId(null);
    setMoveEndTick((tick) => tick + 1);
    // A cluster's frame holds exactly its papers: dropping a card inside another one joins it, and
    // dragging a member well away from its cluster takes it out. A member only a little past the
    // edge stays, which stretches the cluster.
    const node = data.nodes[nodeId];
    if (!node || readOnly) return;
    const others = computeGroupRegions(Object.values(data.nodes), nodeId);
    const target = regionAt(others, node);
    const own = node.group ? others.find((region) => region.key === groupKey(node.group)) : undefined;
    if (target) {
      if (groupKey(node.group) !== target.key) onGraphAction?.({ type: "set_node_group", nodeId, group: target.label });
    } else if (own && !isNearRegion(own, node)) {
      onGraphAction?.({ type: "set_node_group", nodeId, group: null });
    }
  }, [data.nodes, onGraphAction, readOnly]);

  const handleMoveGroup = useCallback((label: string, dx: number, dy: number) => {
    if (readOnly) return;
    draggingNodeRef.current = true;
    onGraphAction?.({ type: "move_group", label, dx, dy });
  }, [onGraphAction, readOnly]);

  const handleMoveGroupEnd = useCallback(() => {
    draggingNodeRef.current = false;
    setMoveEndTick((tick) => tick + 1);
  }, []);

  // Keep the board's content in positive coordinates, which fit-to-view and the layers assume. When
  // something ends up left of or above the origin, slide everything over and move the view with it,
  // so nothing appears to jump.
  const contentMinX = Math.min(...Object.values(data.nodes).map((node) => node.x), ...Object.values(data.notes ?? {}).map((note) => note.x), Infinity);
  const contentMinY = Math.min(...Object.values(data.nodes).map((node) => node.y), ...Object.values(data.notes ?? {}).map((note) => note.y), Infinity);
  useEffect(() => {
    if (readOnly || draggingNodeRef.current) return;
    if (!Number.isFinite(contentMinX) || !Number.isFinite(contentMinY)) return;
    const dx = contentMinX < CANVAS_MIN_X ? CANVAS_MIN_X - contentMinX : 0;
    const dy = contentMinY < CANVAS_MIN_Y ? CANVAS_MIN_Y - contentMinY : 0;
    if (!dx && !dy) return;
    panRef.current = {
      x: panRef.current.x - dx * zoomRef.current,
      y: panRef.current.y - dy * zoomRef.current,
    };
    applyTransform();
    onGraphAction?.({ type: "shift_canvas", dx, dy });
  }, [applyTransform, contentMinX, contentMinY, moveEndTick, onGraphAction, readOnly]);

  // Named clusters, drawn behind their papers. While a card is dragged it is left out of its own
  // cluster's frame (unless it is the only member), so the frames show where it would land.
  const { groupRegions, dropTargetKey } = useMemo(() => {
    const all = Object.values(data.nodes);
    const dragged = draggingNodeId !== null ? data.nodes[draggingNodeId] : undefined;
    if (!dragged) return { groupRegions: computeGroupRegions(all), dropTargetKey: null as string | null };
    const others = computeGroupRegions(all, dragged.id);
    const target = regionAt(others, dragged);
    const own = dragged.group ? others.find((region) => region.key === groupKey(dragged.group)) : undefined;
    // A member that is still near its cluster stays in it, so the frame stretches with the card.
    const staying = !target && Boolean(dragged.group) && (!own || isNearRegion(own, dragged));
    return {
      groupRegions: staying ? computeGroupRegions(all) : others,
      dropTargetKey: target?.key ?? null,
    };
  }, [data.nodes, draggingNodeId]);

  const groupLabels = useMemo(() => groupRegions.map((region) => region.label), [groupRegions]);

  const minimapItems = useMemo<MinimapItem[]>(() => {
    const items: MinimapItem[] = [];
    for (const region of groupRegions) {
      const frame = regionFrame(region);
      items.push({ id: `group:${region.key}`, kind: "group", ...frame });
    }
    for (const node of Object.values(data.nodes)) {
      items.push({ id: `node:${node.id}`, kind: "card", x: node.x, y: node.y, width: NODE_DIMENSIONS.width, height: NODE_DIMENSIONS.height });
    }
    for (const note of Object.values(fittedNotes)) {
      items.push({
        id: `note:${note.id}`,
        kind: "note",
        x: note.x,
        y: note.y,
        width: note.width ?? TIMELINE_NOTE_DEFAULT_WIDTH,
        height: note.height ?? TIMELINE_NOTE_MIN_HEIGHT,
      });
    }
    return items;
  }, [data.nodes, fittedNotes, groupRegions]);

  const handleSetNodeGroup = useCallback((nodeId: number, group: string | null) => {
    if (readOnly) return;
    onGraphAction?.({ type: "set_node_group", nodeId, group });
  }, [onGraphAction, readOnly]);

  const handleRenameGroup = useCallback((from: string, to: string | null) => {
    if (readOnly) return;
    onGraphAction?.({ type: "rename_group", from, to });
  }, [onGraphAction, readOnly]);

  // While a note is dragged, hold off moving the canvas origin (as for cards); the note computes its spot
  // from where the drag began, so shifting under it would pull it away from the pointer.
  const handleMoveNoteEnd = useCallback(() => {
    draggingNodeRef.current = false;
    setMoveEndTick((tick) => tick + 1);
  }, []);

  const handleMoveNote = useCallback(
    (noteId: string, x: number, y: number) => {
      if (readOnly) return;
      draggingNodeRef.current = true;
      onGraphAction?.({
        type: "update_note",
        noteId,
        patch: {
          x: Math.round(x),
          y: Math.round(y),
          updatedAt: new Date().toISOString(),
        },
      });
    },
    [onGraphAction, readOnly],
  );

  const handleResizeNote = useCallback(
    (noteId: string, width: number, height: number, fixedHeight: boolean) => {
      if (readOnly) return;
      onGraphAction?.({
        type: "update_note",
        noteId,
        patch: {
          width: Math.round(width),
          height: Math.round(height),
          fixedHeight,
          updatedAt: new Date().toISOString(),
        },
      });
    },
    [onGraphAction, readOnly],
  );

  const handleNoteTextChange = useCallback(
    (noteId: string, text: string) => {
      if (readOnly) return;
      onGraphAction?.({ type: "update_note", noteId, patch: { text, updatedAt: new Date().toISOString() } });
    },
    [onGraphAction, readOnly],
  );

  const handleNoteKindChange = useCallback(
    (noteId: string, kind: TimelineNote["kind"]) => {
      if (readOnly) return;
      onGraphAction?.({ type: "update_note", noteId, patch: { kind, updatedAt: new Date().toISOString() } });
    },
    [onGraphAction, readOnly],
  );

  const handleNoteColorChange = useCallback(
    (noteId: string, color: TimelineNote["color"]) => {
      if (readOnly) return;
      onGraphAction?.({ type: "update_note", noteId, patch: { color, updatedAt: new Date().toISOString() } });
    },
    [onGraphAction, readOnly],
  );

  const handleDeleteNote = useCallback(
    (noteId: string) => {
      if (readOnly) return;
      const note = data.notes?.[noteId];
      if (note?.specialNote) {
        if (!graphId || !userId) {
          setSpecialNoteError("This special note cannot be deleted until its graph is saved.");
          return;
        }
        if (deletingSpecialNoteId) {
          setSpecialNoteError("A special note deletion is already in progress.");
          return;
        }
        setDeletingSpecialNoteId(note.specialNote.id);
        setSpecialNoteError(null);
        void deleteSpecialNoteFile(graphId, userId, note.specialNote.id)
          .then(() => {
            setSpecialNotePreviewUrls((current) => {
              const remaining = { ...current };
              delete remaining[note.specialNote!.id];
              return remaining;
            });
            setSpecialNoteUsage((current) => ({
              ...current,
              items: current.items.filter((item) => item.id !== note.specialNote!.id),
              usedBytes: Math.max(0, current.usedBytes - note.specialNote!.sizeBytes),
            }));
            onGraphAction?.({ type: "delete_note", noteId });
          })
          .catch((error) => {
            // The file is already gone (deleted earlier, the note restored by undo): just remove the note.
            if (error instanceof APIError && error.status === 404) {
              markSpecialFileMissing(note.specialNote!.id);
              // Count the space as free again, once: only if the file is still listed.
              setSpecialNoteUsage((current) => current.items.some((item) => item.id === note.specialNote!.id)
                ? {
                  ...current,
                  items: current.items.filter((item) => item.id !== note.specialNote!.id),
                  usedBytes: Math.max(0, current.usedBytes - note.specialNote!.sizeBytes),
                }
                : current);
              onGraphAction?.({ type: "delete_note", noteId });
              return;
            }
            setSpecialNoteError(error instanceof Error ? error.message : "Could not delete this special note.");
          })
          .finally(() => setDeletingSpecialNoteId(null));
        return;
      }
      onGraphAction?.({ type: "delete_note", noteId });
    },
    [data.notes, deletingSpecialNoteId, graphId, markSpecialFileMissing, onGraphAction, readOnly, userId],
  );

  const [openArtifactNoteId, setOpenArtifactNoteId] = useState<string | null>(null);
  const handleOpenArtifact = useCallback((note: TimelineNote) => setOpenArtifactNoteId(note.id), []);
  const closeArtifact = useCallback(() => setOpenArtifactNoteId(null), []);
  const artifactPaperTitle = useCallback((paperId: string) => {
    const wanted = paperId.toUpperCase().replace(/^HTTPS:\/\/OPENALEX\.ORG\//, "");
    return Object.values(data.nodes).find((node) => node.paper.openalexId.toUpperCase().replace(/^HTTPS:\/\/OPENALEX\.ORG\//, "") === wanted)?.paper.title;
  }, [data.nodes]);

  const handleOpenSpecialNote = useCallback((note: TimelineNote) => {
    const file = note.specialNote;
    if (!file || !graphId || !userId || readOnly || missingSpecialFileIds.has(file.id)) return;
    const existingUrl = specialNotePreviewUrls[file.id];
    if (existingUrl && existingUrl.expiresAt > Date.now()) {
      setSpecialNoteViewer({ file, url: existingUrl.url });
      return;
    }
    void fetchSpecialNoteFileUrl(graphId, userId, file.id)
      .then((url) => {
        setSpecialNotePreviewUrls((current) => ({
          ...current,
          [file.id]: { url, expiresAt: Date.now() + SPECIAL_NOTE_SIGNED_URL_TTL_MS },
        }));
        setSpecialNoteViewer({ file, url });
      })
      .catch((error) => {
        if (error instanceof APIError && error.status === 404) {
          markSpecialFileMissing(file.id);
          return;
        }
        setSpecialNoteError(error instanceof Error ? error.message : "Could not open this special note.");
      });
  }, [graphId, markSpecialFileMissing, missingSpecialFileIds, readOnly, specialNotePreviewUrls, userId]);

  const handleToggleNoteConnection = useCallback(
    (noteId: string) => {
      if (activeNodeId === null || readOnly) return;
      const isConnected = (data.noteEdges ?? []).some((edge) => edge.noteId === noteId && edge.nodeId === activeNodeId);
      onGraphAction?.(
        isConnected
          ? { type: "disconnect_note", noteId, nodeId: activeNodeId }
          : { type: "connect_note", noteId, nodeId: activeNodeId, relation: "about" },
      );
    },
    [activeNodeId, data.noteEdges, onGraphAction, readOnly],
  );

  const hoveredTimelineNode = hoveredNode ? data.nodes[hoveredNode.nodeId] : null;
  const hoverLinkHref = hoveredTimelineNode ? getPaperHref(hoveredTimelineNode) : null;
  const hoverPreviewLayout =
    // eslint-disable-next-line react-hooks/refs -- Hover positioning requires the current canvas element.
    hoveredNode && hoveredTimelineNode && containerRef.current
      // eslint-disable-next-line react-hooks/refs -- Hover positioning requires the current canvas element.
      ? getHoverPreviewLayout(containerRef.current, hoveredNode.rect)
      : null;
  const resolvedDetailPanelWidth = isMobileViewport
    ? "100%"
    // eslint-disable-next-line react-hooks/refs -- Width clamping reads the current canvas element.
    : `${getClampedDetailPanelWidth(detailPanelWidth)}px`;

  return (
    <m.div
      ref={containerRef}
      className="canvas-grid"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.5 }}
      style={{
        width: "100%",
        height: "100%",
        overflow: "hidden",
        cursor: cursorStyle,
        background: "var(--bg-canvas)",
        position: "relative",
        // touchAction is set on the <svg> only so chat panels inside can still scroll
      }}
    >
      {allNodes.length === 0 && allNotes.length === 0 && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "grid",
            placeItems: "center",
            pointerEvents: "none",
            padding: "0 1.5rem",
            textAlign: "center",
          }}
        >
          <p style={{ maxWidth: "22rem", fontSize: "0.875rem", lineHeight: 1.6, color: "var(--text-tertiary)" }}>
            {readOnly
              ? "This canvas is empty."
              : "Nothing here yet. Tell the agent what you are working on, or add a paper yourself."}
          </p>
        </div>
      )}

      {/* Controls + zoom indicator */}
      <div
        data-canvas-ui="true"
        style={{
          position: "absolute",
          bottom: "1rem",
          left: "50%",
          transform: "translateX(-50%)",
          padding: "0.1875rem",
          borderRadius: "0.625rem",
          background: "var(--bg-tertiary)",
          display: "flex",
          gap: "0.25rem",
          zIndex: 10,
          alignItems: "center",
        }}
      >
        {!readOnly && (
          <button
            type="button"
            data-canvas-ui="true"
            onClick={() => setAddPaperOpen(true)}
            disabled={graphActionsDisabled}
            title="Add a paper"
            style={{
              height: "1.75rem",
              display: "flex",
              alignItems: "center",
              gap: "0.375rem",
              padding: "0 0.625rem 0 0.5rem",
              marginRight: "0.25rem",
              background: "var(--accent)",
              border: "none",
              borderRadius: "0.4375rem",
              color: "var(--on-accent)",
              cursor: graphActionsDisabled ? "default" : "pointer",
              opacity: graphActionsDisabled ? 0.5 : 1,
              fontSize: "0.75rem",
              fontWeight: 550,
              fontFamily: "inherit",
              whiteSpace: "nowrap",
              touchAction: "manipulation",
            }}
          >
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
              <path d="M6 1.5v9M1.5 6h9" />
            </svg>
            Add paper
          </button>
        )}
        {/* eslint-disable-next-line react-hooks/refs -- Zoom controls intentionally read imperative canvas refs in event handlers. */}
        {[
          {
            label: "\u2212",
            title: "Zoom out",
            action: () => {
              if (!containerRef.current) return;
              const { clientWidth, clientHeight } = containerRef.current;
              const oldZoom = zoomRef.current;
              const newZoom = Math.max(oldZoom - 0.15, 0.3);
              const cx = clientWidth / 2;
              const cy = clientHeight / 2;
              panRef.current = {
                x: cx + (panRef.current.x - cx) * (newZoom / oldZoom),
                y: cy + (panRef.current.y - cy) * (newZoom / oldZoom),
              };
              zoomRef.current = newZoom;
              applyTransform();
              setZoomDisplay(Math.round(newZoom * 100));
            },
          },
          {
            label: "+",
            title: "Zoom in",
            action: () => {
              if (!containerRef.current) return;
              const { clientWidth, clientHeight } = containerRef.current;
              const oldZoom = zoomRef.current;
              const newZoom = Math.min(oldZoom + 0.15, 2.5);
              const cx = clientWidth / 2;
              const cy = clientHeight / 2;
              panRef.current = {
                x: cx + (panRef.current.x - cx) * (newZoom / oldZoom),
                y: cy + (panRef.current.y - cy) * (newZoom / oldZoom),
              };
              zoomRef.current = newZoom;
              applyTransform();
              setZoomDisplay(Math.round(newZoom * 100));
            },
          },
        ].map((btn) => (
          <button
            key={btn.label}
            onClick={btn.action}
            title={btn.title}
            style={{
              width: "1.75rem",
              height: "1.75rem",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              background: "transparent",
              border: "none",
              borderRadius: "0.375rem",
              color: "var(--text-secondary)",
              cursor: "pointer",
              fontSize: "0.875rem",
              fontFamily: "inherit",
              transition: "all 0.2s ease",
              touchAction: "manipulation",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.borderColor = "var(--accent)";
              e.currentTarget.style.color = "var(--accent)";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.borderColor = "var(--border)";
              e.currentTarget.style.color = "var(--text-secondary)";
            }}
          >
            {btn.label}
          </button>
        ))}

        {/* Home / fit button — highlights when content is off-screen */}
        <button
          data-canvas-ui="true"
          title="Fit to view"
          onClick={fitToView}
          style={{
            width: "1.75rem",
            height: "1.75rem",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: isOutOfView ? "var(--accent-soft)" : "transparent",
            border: "none",
            borderRadius: "0.375rem",
            color: isOutOfView ? "var(--accent)" : "var(--text-secondary)",
            cursor: "pointer",
            fontSize: "0.875rem",
            fontFamily: "inherit",
            transition: "all 0.2s ease",
            
            touchAction: "manipulation",
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.color = "var(--accent)";
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.color = isOutOfView ? "var(--accent)" : "var(--text-secondary)";
          }}
        >
          ⌂
        </button>
        <div style={{
          fontSize: "0.6875rem",
          fontFamily: "var(--font-mono), monospace",
          color: "var(--text-tertiary)",
          background: "transparent",
          border: "none",
          borderRadius: "0.375rem",
          padding: "0.25rem 0.5rem",
          userSelect: "none",
          letterSpacing: "0.02em",
          marginLeft: "0.25rem",
        }}>
          {zoomDisplay}%
        </div>

        {history && !readOnly && (
          <div style={{ marginLeft: "0.25rem" }}>
            <CanvasHistory {...history} />
          </div>
        )}

        {onToggleHoverPreview && (
          <button
            className="hide-mobile"
            onClick={onToggleHoverPreview}
            title={hoverPreviewEnabled ? "Disable hover preview" : "Enable hover preview"}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: "1.75rem",
              height: "1.75rem",
              padding: 0,
              background: hoverPreviewEnabled ? "var(--accent-soft)" : "var(--bg-secondary)",
              border: "none",
              borderRadius: "0.375rem",
              color: hoverPreviewEnabled ? "var(--accent)" : "var(--text-tertiary)",
              cursor: "pointer",
              fontSize: "0.625rem",
              fontFamily: "var(--font-mono), monospace",
              letterSpacing: "0.04em",
              transition: "all 0.15s",
              marginLeft: "0.25rem",
              userSelect: "none",
            }}
          >
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
              <path d="M1 8s3-5 7-5 7 5 7 5-3 5-7 5-7-5-7-5z" />
              <circle cx="8" cy="8" r="2" />
              {!hoverPreviewEnabled && <path d="M2 2l12 12" />}
            </svg>
          </button>
        )}

        {authors && (
          <button
            type="button"
            onClick={toggleAuthorMarks}
            title={authorMarksEnabled ? "Hide who worked on what" : "Show who worked on what"}
            aria-pressed={authorMarksEnabled}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: "1.75rem",
              height: "1.75rem",
              padding: 0,
              background: authorMarksEnabled ? "var(--accent-soft)" : "var(--bg-secondary)",
              border: "none",
              borderRadius: "0.375rem",
              color: authorMarksEnabled ? "var(--accent)" : "var(--text-tertiary)",
              cursor: "pointer",
              transition: "all 0.15s",
              marginLeft: "0.25rem",
              userSelect: "none",
            }}
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="8" cy="5.25" r="2.75" />
              <path d="M2.75 14c.4-2.9 2.4-4.5 5.25-4.5s4.85 1.6 5.25 4.5" />
              {!authorMarksEnabled && <path d="M2 2l12 12" />}
            </svg>
          </button>
        )}

        <button
          type="button"
          className="hide-mobile"
          onClick={toggleMinimap}
          title={minimapEnabled ? "Hide minimap" : "Show minimap"}
          aria-pressed={minimapEnabled}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: "1.75rem",
            height: "1.75rem",
            padding: 0,
            background: minimapEnabled ? "var(--accent-soft)" : "var(--bg-secondary)",
            border: "none",
            borderRadius: "0.375rem",
            color: minimapEnabled ? "var(--accent)" : "var(--text-tertiary)",
            cursor: "pointer",
            transition: "all 0.15s",
            marginLeft: "0.25rem",
            userSelect: "none",
          }}
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="1.5" y="3" width="13" height="10" rx="2" />
            <rect x="8" y="7" width="4.5" height="3.5" rx="0.75" />
          </svg>
        </button>

        <AnimatePresence>
          {saveState !== "idle" && (
            <m.div
              key="timeline-save-status"
              initial={{ opacity: 0, x: -4 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -4 }}
              transition={{ duration: 0.16, ease: "easeOut" }}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "0.375rem",
                height: "1.75rem",
                boxSizing: "border-box",
                marginLeft: "0.25rem",
                padding: "0 0.5rem",
                borderRadius: "0.375rem",
                border: "none",
                background: "transparent",
                color:
                  saveState === "error"
                    ? "#d16f5b"
                    : saveState === "saved"
                      ? "var(--accent)"
                      : "var(--text-tertiary)",
                fontFamily: "var(--font-mono), monospace",
                fontSize: "0.6875rem",
                letterSpacing: "0.03em",
                userSelect: "none",
              }}
            >
              <span
                style={{
                  width: "0.375rem",
                  height: "0.375rem",
                  borderRadius: "50%",
                  background:
                    saveState === "error"
                      ? "#d16f5b"
                      : saveState === "saved"
                        ? "var(--accent)"
                        : "var(--text-tertiary)",
                  opacity: saveState === "saving" ? 0.75 : 1,
                }}
              />
              {saveState === "saving"
                ? "Saving..."
                : saveState === "saved"
                  ? "Saved"
                  : "Save failed"}
            </m.div>
          )}
        </AnimatePresence>
      </div>

      {minimapEnabled && !isMobileViewport && (
        <CanvasMinimap
          items={minimapItems}
          getView={getMinimapView}
          subscribe={subscribeToView}
          onNavigate={navigateFromMinimap}
          right={activeNode ? `calc(${resolvedDetailPanelWidth} + 1rem)` : "1rem"}
        />
      )}

      <svg
        ref={svgRef}
        width="100%"
        height="100%"
        style={{ position: "absolute", top: 0, left: 0, touchAction: "none" }}
      >
        <defs>
          <marker id="arrow-default" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto" markerUnits="strokeWidth">
            <path d="M0,0 L0,6 L8,3 z" fill="var(--edge-color)" opacity="0.7" />
          </marker>
          <marker id="arrow-active" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto" markerUnits="strokeWidth">
            <path d="M0,0 L0,6 L8,3 z" fill="var(--edge-color-active)" />
          </marker>
          <marker id="arrow-cross" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto" markerUnits="strokeWidth">
            <path d="M0,0 L0,6 L8,3 z" fill="var(--edge-color)" opacity="0.5" />
          </marker>
          {NODE_BORDER_COLOR_OPTIONS.map((color) => (
            <marker key={color.key} id={`arrow-colored-${color.key}`} markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto" markerUnits="strokeWidth">
              <path d="M0,0 L0,6 L8,3 z" fill={color.css} opacity="0.88" />
            </marker>
          ))}
        </defs>
        <g ref={gRef}>
          {/* Edges — derived from adjacency list */}
          {edgesForRender.map((edge, i) => {
            const from = data.nodes[edge.from];
            const to = data.nodes[edge.to];
            if (!from || !to) return null;
            const isActive =
              activeRelated.has(edge.from) && activeRelated.has(edge.to);
            return (
              <TimelineEdgeLine
                key={`${edge.from}-${edge.to}-${i}`}
                from={from}
                to={to}
                index={i}
                isActive={isActive}
                isInferred={edge.relation === "inferred"}
                annotationColor={from.annotation?.borderColor ?? null}
              />
            );
          })}

          {noteEdgesForRender.map((edge, i) => {
            const note = fittedNotes[edge.noteId];
            const node = data.nodes[edge.nodeId];
            if (!note || !node) return null;
            return (
              <TimelineNoteEdgeLine
                key={`${edge.noteId}-${edge.nodeId}-${i}`}
                note={note}
                node={node}
                edge={edge}
                index={i}
              />
            );
          })}

        </g>
      </svg>

      <div
        style={{
          position: "absolute",
          inset: 0,
          overflow: "hidden",
          touchAction: "none",
        }}
      >
        <div
          ref={nodeLayerRef}
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            width: maxX,
            height: maxY,
            transformOrigin: "0 0",
            willChange: "transform",
          }}
        >
          {groupRegions.map((region) => (
            <CanvasGroupRegion
              key={region.key}
              label={region.label}
              count={region.count}
              frame={regionFrame(region)}
              isDropTarget={region.key === dropTargetKey}
              getZoom={getZoom}
              onRename={!readOnly && onGraphAction ? handleRenameGroup : undefined}
              onMove={!readOnly && onGraphAction ? handleMoveGroup : undefined}
              onMoveEnd={handleMoveGroupEnd}
            />
          ))}
          {nodeArray.map((node, i) => (
            <TimelineNodeCard
              key={node.id}
              node={node}
              authors={shownAuthors?.[`paper:${node.paper.openalexId}`]}
              index={i}
              onClick={handleNodeClick}
              groups={groupLabels}
              onSetGroup={!readOnly && onGraphAction ? handleSetNodeGroup : undefined}
              onMove={!readOnly && onGraphAction ? handleMoveNode : undefined}
              onMoveEnd={handleMoveNodeEnd}
              getZoom={getZoom}
              onHoverStart={handleNodeHoverStart}
              onHoverEnd={handleNodeHoverEnd}
              isActive={activeRelated.has(node.id)}
              isHighlighted={highlightedPaperIds.has(node.paper.openalexId)}
              isMentioned={mentionedPaperIds.has(node.paper.openalexId)}
              isSelected={activeNodeId === node.id}
              shouldAnimate={node.generation === latestGeneration}
              canEdit={!readOnly && Boolean(onGraphAction)}
              isGraphActionDisabled={graphActionsDisabled}
              isLocked={node.id === data.rootId || node.paper.openalexId === lockedNodeOpenalexId}
              isOnlyNode={Object.keys(data.nodes).length <= 1}
              onSetBorderColor={handleSetNodeBorderColorForNode}
              onAddNote={handleAddNoteForNode}
              onAddSpecialNote={handleAddSpecialNoteForNode}
              onDeleteNode={handleDeleteNode}
            />
          ))}
          <AnimatePresence>
            {noteArray.map((note) => {
              return (
                <TimelineNoteCard
                  key={note.id}
                  note={note}
                  authors={shownAuthors?.[`note:${note.id}`]}
                  textChanges={highlights?.[`note:${note.id}`]?.text}
                  connectedNodeCount={noteConnectionCounts.get(note.id) ?? 0}
                  activeNodeId={activeNodeId}
                  isConnectedToActiveNode={noteIdsConnectedToActiveNode.has(note.id)}
                  readOnly={readOnly}
                  onMove={handleMoveNote}
                  onMoveEnd={handleMoveNoteEnd}
                  getZoom={getZoom}
                  onMeasure={handleMeasureNote}
                  onResize={handleResizeNote}
                  onTextChange={handleNoteTextChange}
                  onKindChange={handleNoteKindChange}
                  onColorChange={handleNoteColorChange}
                  onToggleActiveConnection={handleToggleNoteConnection}
                  onDelete={handleDeleteNote}
                  onOpenSpecialNote={handleOpenSpecialNote}
                  onOpenArtifact={handleOpenArtifact}
                  specialNotePreviewUrl={note.specialNote ? specialNotePreviewUrls[note.specialNote.id]?.url : undefined}
                  specialNoteFileMissing={Boolean(note.specialNote && missingSpecialFileIds.has(note.specialNote.id))}
                  isSpecialNoteDeleting={note.specialNote?.id === deletingSpecialNoteId}
                />
              );
            })}
          </AnimatePresence>
          {highlights && Object.entries(highlights).map(([key, highlight]) => {
            const frame = itemFrame(key);
            return frame && (
              <div
                key={key}
                className={styles.highlight}
                data-removed={highlight.removed ? "" : undefined}
                // While stepping through the changes, the one at hand stands out and the rest step back.
                data-step={focusItem ? (focusItem.key === key ? "current" : "other") : undefined}
                style={{ ...frame, "--by": highlight.color } as React.CSSProperties}
              >
                <span>{highlight.label}</span>
              </div>
            );
          })}
        </div>
      </div>

      <AnimatePresence>
        {hoverPreviewEnabled && activeNodeId === null && hoveredNode && hoveredTimelineNode && hoverPreviewLayout && (
          <m.div
            data-canvas-ui="true"
            key={`hover-${hoveredNode.nodeId}`}
            initial={{ opacity: 0, y: 10, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 10, scale: 0.98 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            onMouseEnter={clearHoverHideTimeout}
            onMouseLeave={() => handleNodeHoverEnd(hoveredNode.nodeId)}
            style={{
              position: "absolute",
              top: hoverPreviewLayout.top,
              left: hoverPreviewLayout.left,
              width: hoverPreviewLayout.width,
              maxWidth: "calc(100vw - 2rem)",
              minHeight: "14rem",
              zIndex: 18,
              pointerEvents: "auto",
              display: "grid",
              gridTemplateColumns: "minmax(0, 13rem) minmax(0, 1fr)",
              gap: "0.875rem",
              padding: "0.875rem",
              borderRadius: "0.5rem",
              border: "0.0625rem solid color-mix(in srgb, var(--border) 65%, transparent)",
              background: "color-mix(in srgb, var(--bg-primary) 98%, transparent)",
              boxShadow: "0 1.25rem 3.5rem rgba(28, 25, 23, 0.16), 0 0.125rem 0.375rem rgba(28, 25, 23, 0.08)",
              overflow: "hidden",
            }}
          >
            <div
              style={{
                position: "relative",
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-between",
                gap: "1rem",
                padding: "1rem",
                borderRadius: "0.375rem",
                background:
                  "linear-gradient(160deg, color-mix(in srgb, var(--accent-soft) 72%, white 28%) 0%, color-mix(in srgb, var(--bg-secondary) 88%, transparent) 100%)",
                border: "0.0625rem solid color-mix(in srgb, var(--accent) 14%, var(--border) 86%)",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  position: "absolute",
                  inset: 0,
                  background:
                    "radial-gradient(circle at top left, color-mix(in srgb, var(--accent) 14%, transparent) 0%, transparent 55%)",
                  pointerEvents: "none",
                }}
              />
              <div style={{ position: "relative", display: "flex", flexDirection: "column", gap: "0.75rem" }}>
                <span
                  style={{
                    alignSelf: "flex-start",
                    fontSize: "0.625rem",
                    fontFamily: "var(--font-mono), monospace",
                    letterSpacing: "0.08em",
                    textTransform: "uppercase",
                    color: "var(--accent)",
                    background: "color-mix(in srgb, var(--bg-primary) 72%, rgba(255,255,255,0.18) 28%)",
                    border: "0.0625rem solid color-mix(in srgb, var(--text-primary) 26%, transparent)",
                    borderRadius: "999px",
                    padding: "0.2rem 0.55rem",
                    boxShadow: "inset 0 0.0625rem 0 rgba(255,255,255,0.08)",
                  }}
                >
                  {getPreviewLabel(hoveredTimelineNode.paper.type)}
                </span>

                <div style={{ display: "flex", flexDirection: "column", gap: "0.45rem" }}>
                  <p
                    style={{
                      fontSize: "1rem",
                      lineHeight: 1.25,
                      fontWeight: 600,
                      color: "var(--text-primary)",
                      fontFamily: "var(--font-sans), sans-serif",
                    }}
                  >
                    {hoveredTimelineNode.paper.title}
                  </p>
                  <div
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      gap: "0.45rem",
                      fontSize: "0.6875rem",
                      fontFamily: "var(--font-mono), monospace",
                      color: "var(--text-secondary)",
                    }}
                  >
                    {hoveredTimelineNode.paper.year ? <span>{hoveredTimelineNode.paper.year}</span> : null}
                    {hoveredTimelineNode.paper.type ? <span>{hoveredTimelineNode.paper.type.replace(/-/g, " ")}</span> : null}
                    <span>{getPaperSourceLabel(hoveredTimelineNode)}</span>
                  </div>
                </div>

                {hoveredTimelineNode.paper.authors && hoveredTimelineNode.paper.authors.length > 0 && (
                  <p
                    style={{
                      fontSize: "0.75rem",
                      lineHeight: 1.5,
                      color: "var(--text-secondary)",
                      fontFamily: "var(--font-sans), sans-serif",
                    }}
                  >
                    {hoveredTimelineNode.paper.authors.slice(0, 4).join(", ")}
                    {hoveredTimelineNode.paper.authors.length > 4 ? " +" : ""}
                  </p>
                )}
              </div>

              <div style={{ position: "relative", display: "flex", flexDirection: "column", gap: "0.625rem" }}>
                {hoverLinkHref && (
                  <a
                    href={hoverLinkHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "0.5rem",
                      textDecoration: "none",
                      fontSize: "0.75rem",
                      fontWeight: 600,
                      color: "var(--text-primary)",
                      fontFamily: "var(--font-sans), sans-serif",
                      background: "var(--bg-secondary)",
                      border: "0.0625rem solid var(--border)",
                      borderRadius: "0.8rem",
                      padding: "0.65rem 0.8rem",
                      boxShadow: "0 0.125rem 0.375rem rgba(0,0,0,0.10)",
                      transition: "transform 0.18s ease, box-shadow 0.18s ease, border-color 0.18s ease, color 0.18s ease",
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.transform = "translateY(-1px)";
                      e.currentTarget.style.boxShadow = "0 0.25rem 0.75rem rgba(0,0,0,0.16)";
                      e.currentTarget.style.borderColor = "var(--accent)";
                      e.currentTarget.style.color = "var(--accent)";
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.transform = "translateY(0)";
                      e.currentTarget.style.boxShadow = "0 0.125rem 0.375rem rgba(0,0,0,0.10)";
                      e.currentTarget.style.borderColor = "var(--border)";
                      e.currentTarget.style.color = "var(--text-primary)";
                    }}
                  >
                    <span>{getOpenLabel(hoveredTimelineNode.paper.type)}</span>
                    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--accent)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                      <path d="M2 8L8 2M8 2H3.5M8 2V6.5" />
                    </svg>
                  </a>
                )}
                <div
                  style={{
                    fontSize: "0.625rem",
                    lineHeight: 1.55,
                    color: "color-mix(in srgb, var(--text-secondary) 88%, transparent)",
                    fontFamily: "var(--font-mono), monospace",
                    wordBreak: "break-word",
                  }}
                >
                  {hoverLinkHref ?? "No public link available"}
                </div>
              </div>
            </div>

            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "0.9rem",
                minWidth: 0,
                padding: "1rem 1rem 1rem 0.25rem",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                <div
                  style={{
                    width: "0.5rem",
                    height: "0.5rem",
                    borderRadius: "999px",
                    background: "var(--accent)",
                    boxShadow: "0 0 1rem var(--accent-glow)",
                    flexShrink: 0,
                  }}
                />
                <p
                  style={{
                    fontSize: "0.6875rem",
                    color: "var(--text-tertiary)",
                    fontFamily: "var(--font-mono), monospace",
                    letterSpacing: "0.08em",
                    textTransform: "uppercase",
                  }}
                >
                  In-Air Readout
                </p>
              </div>

              <div>
                <p
                  style={{
                    fontSize: "0.625rem",
                    color: "var(--text-tertiary)",
                    fontFamily: "var(--font-mono), monospace",
                    letterSpacing: "0.06em",
                    textTransform: "uppercase",
                    marginBottom: "0.4rem",
                  }}
                >
                  AI Summary
                </p>
                <MarkdownContent
                  style={{
                    fontSize: "0.875rem",
                    color: "var(--text-primary)",
                    lineHeight: 1.65,
                    fontFamily: "var(--font-sans), sans-serif",
                    fontStyle: "italic",
                    overflowWrap: "break-word",
                  }}
                >
                  {hoveredTimelineNode.paper.summary || "Summary unavailable."}
                </MarkdownContent>
              </div>

              {hoveredTimelineNode.paper.detail && (
                <div
                  style={{
                    paddingTop: "0.85rem",
                    borderTop: "0.0625rem solid var(--border)",
                  }}
                >
                  <p
                    style={{
                      fontSize: "0.625rem",
                      color: "var(--text-tertiary)",
                      fontFamily: "var(--font-mono), monospace",
                      letterSpacing: "0.06em",
                      textTransform: "uppercase",
                      marginBottom: "0.4rem",
                    }}
                  >
                    Abstract
                  </p>
                  <MarkdownContent
                    style={{
                      fontSize: "0.8rem",
                      color: "var(--text-secondary)",
                      lineHeight: 1.72,
                      fontFamily: "var(--font-sans), sans-serif",
                      overflowWrap: "break-word",
                      display: "-webkit-box",
                      WebkitLineClamp: 7,
                      WebkitBoxOrient: "vertical",
                      overflow: "hidden",
                    }}
                  >
                    {hoveredTimelineNode.paper.detail}
                  </MarkdownContent>
                </div>
              )}
            </div>

            {/* Stats bar — spans both columns */}
            {(hoveredTimelineNode.paper.citedByCount || hoveredTimelineNode.paper.referencesCount || (hoveredTimelineNode.paper.concepts?.length ?? 0) > 0) && (
              <div
                style={{
                  gridColumn: "1 / -1",
                  display: "flex",
                  alignItems: "baseline",
                  gap: "1.5rem",
                  paddingTop: "0.75rem",
                  borderTop: "0.0625rem solid var(--border)",
                }}
              >
                {(hoveredTimelineNode.paper.citedByCount != null && hoveredTimelineNode.paper.citedByCount > 0) && (
                  <div style={{ display: "flex", flexDirection: "column", gap: "0.2rem", flexShrink: 0 }}>
                    <span style={{ fontSize: "0.5rem", fontFamily: "var(--font-mono), monospace", color: "var(--accent)", letterSpacing: "0.1em", textTransform: "uppercase" }}>
                      cited by
                    </span>
                    <span style={{ fontSize: "1.125rem", fontWeight: 700, fontFamily: "var(--font-sans), sans-serif", color: "var(--text-primary)", lineHeight: 1, letterSpacing: "-0.02em" }}>
                      {formatCount(hoveredTimelineNode.paper.citedByCount)}
                    </span>
                  </div>
                )}
                {(hoveredTimelineNode.paper.referencesCount != null && hoveredTimelineNode.paper.referencesCount > 0) && (
                  <div style={{ display: "flex", flexDirection: "column", gap: "0.2rem", flexShrink: 0 }}>
                    <span style={{ fontSize: "0.5rem", fontFamily: "var(--font-mono), monospace", color: "var(--text-tertiary)", letterSpacing: "0.1em", textTransform: "uppercase" }}>
                      cites
                    </span>
                    <span style={{ fontSize: "1.125rem", fontWeight: 700, fontFamily: "var(--font-sans), sans-serif", color: "var(--text-primary)", lineHeight: 1, letterSpacing: "-0.02em" }}>
                      {formatCount(hoveredTimelineNode.paper.referencesCount)}
                    </span>
                  </div>
                )}
                {hoveredTimelineNode.paper.concepts && hoveredTimelineNode.paper.concepts.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: "0.2rem", flex: 1, minWidth: 0 }}>
                    <span style={{ fontSize: "0.5rem", fontFamily: "var(--font-mono), monospace", color: "var(--text-tertiary)", letterSpacing: "0.1em", textTransform: "uppercase" }}>
                      topics
                    </span>
                    <div style={{ overflow: "hidden", position: "relative" }}>
                      <span
                        key={hoveredTimelineNode.paper.openalexId}
                        className="sediment-concept-marquee"
                        style={{ fontSize: "0.75rem", fontFamily: "var(--font-sans), sans-serif", color: "var(--text-secondary)", lineHeight: 1.3, whiteSpace: "nowrap", display: "inline-block" }}
                      >
                        {`${hoveredTimelineNode.paper.concepts.join(" · ")}     ${hoveredTimelineNode.paper.concepts.join(" · ")}     `}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            )}
          </m.div>
        )}
      </AnimatePresence>

      {/* Side panel backdrop */}
      <AnimatePresence>
        {activeNodeId !== null && activeNode && (
          <m.div
            data-canvas-ui="true"
            key="backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            style={{
              position: "absolute",
              inset: 0,
              zIndex: 19,
              background: "transparent",
              pointerEvents: "none",
            }}
          />
        )}
      </AnimatePresence>

      {/* Conversational side panel */}
      <AnimatePresence>
        {activeNodeId !== null && activeNode && (
          <m.div
            data-canvas-ui="true"
            key={activeNodeId}
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
            onWheelCapture={(e) => e.stopPropagation()}
            style={{
              position: "absolute",
              top: 0,
              right: 0,
              bottom: 0,
              width: resolvedDetailPanelWidth,
              maxWidth: "100%",
              background: "var(--bg-secondary)",
              zIndex: 20,
              display: "flex",
              flexDirection: "column",
            }}
          >
            {!isMobileViewport && (
              <div
                data-canvas-ui="true"
                onPointerDown={handleDetailPanelResizeStart}
                style={{
                  position: "absolute",
                  top: 0,
                  left: "-0.375rem",
                  bottom: 0,
                  width: "0.75rem",
                  cursor: "ew-resize",
                  zIndex: 21,
                  touchAction: "none",
                }}
              >
                <div
                  style={{
                    position: "absolute",
                    top: "50%",
                    left: "50%",
                    transform: "translate(-50%, -50%)",
                    width: "0.1875rem",
                    height: "3rem",
                    borderRadius: "999px",
                    background: "var(--border-hover)",
                    opacity: 0.9,
                  }}
                />
              </div>
            )}
            {/* Toolbar */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "0.5rem",
                padding: "0.625rem 1rem",
                flexShrink: 0,
                minHeight: "3.25rem",
              }}
            >
              <button
                onClick={() => setActiveNodeId(null)}
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center",
                  width: "1.75rem", height: "1.75rem", background: "none", border: "none",
                  borderRadius: "0.375rem", color: "var(--text-tertiary)", cursor: "pointer",
                  transition: "background 0.15s, color 0.15s",
                  flexShrink: 0,
                }}
                onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-secondary)"; e.currentTarget.style.color = "var(--text-primary)"; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = "none"; e.currentTarget.style.color = "var(--text-tertiary)"; }}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M6 4l4 4-4 4" />
                </svg>
              </button>
              <div style={{ flex: 1 }} />
              <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "0.25rem", flexShrink: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: "0.375rem" }}>
                  {isMobileViewport && !readOnly && onGraphAction && (
                    <div style={{ position: "relative", flexShrink: 0 }}>
                      <button
                        type="button"
                        onClick={() => setEditingNodeId((current) => (current === activeNodeId ? null : activeNodeId))}
                        aria-label="Edit selected node"
                        aria-pressed={editingNodeId === activeNodeId}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          width: "1.875rem",
                          height: "1.875rem",
                          borderRadius: "0.3125rem",
                          border: `0.0625rem solid ${editingNodeId === activeNodeId ? "var(--accent)" : "var(--border)"}`,
                          background: editingNodeId === activeNodeId ? "var(--accent-soft)" : "var(--bg-secondary)",
                          color: editingNodeId === activeNodeId ? "var(--accent)" : "var(--text-tertiary)",
                          cursor: "pointer",
                          padding: 0,
                          transition: "all 0.15s",
                        }}
                      >
                        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M10.8 2.2 13.8 5.2 6.1 12.9l-3.4.7.7-3.4 7.4-8Z" />
                          <path d="M9.8 3.2l3 3" />
                        </svg>
                      </button>
                  <AnimatePresence>
                    {editingNodeId === activeNodeId && (
                      <m.div
                        data-canvas-ui="true"
                        initial={{ opacity: 0, scale: 0.96, y: -4 }}
                        animate={{ opacity: 1, scale: 1, y: 0 }}
                        exit={{ opacity: 0, scale: 0.96, y: -4 }}
                        transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                        style={{
                          position: "absolute",
                          top: "calc(100% + 0.5rem)",
                          right: 0,
                          zIndex: 35,
                          width: "10.75rem",
                          padding: "0.625rem",
                          borderRadius: "0.375rem",
                          border: "0.0625rem solid var(--border)",
                          background: "color-mix(in srgb, var(--bg-primary) 98%, transparent)",
                          boxShadow: "0 1rem 2.5rem rgba(0,0,0,0.28)",
                        }}
                      >
                        <div
                          style={{
                            display: "grid",
                            gridTemplateColumns: "repeat(6, 1.25rem)",
                            gap: "0.35rem",
                            marginBottom: "0.625rem",
                          }}
                        >
                          {NODE_BORDER_COLOR_OPTIONS.map((color) => {
                            const selected = activeNode.annotation?.borderColor === color.key;
                            return (
                              <button
                                key={color.key}
                                type="button"
                                title={`Set ${color.label.toLowerCase()} border`}
                                aria-label={`Set ${color.label.toLowerCase()} border`}
                                disabled={graphActionsDisabled}
                                onClick={() => handleSetNodeBorderColorForNode(activeNodeId, color.key)}
                                style={{
                                  width: "1.25rem",
                                  height: "1.25rem",
                                  borderRadius: "999px",
                                  border: `0.125rem solid ${selected ? "var(--text-primary)" : "var(--border)"}`,
                                  background: color.css,
                                  cursor: graphActionsDisabled ? "default" : "pointer",
                                  opacity: graphActionsDisabled ? 0.5 : 1,
                                  boxShadow: selected ? `0 0 0 0.1875rem color-mix(in srgb, ${color.css} 28%, transparent)` : "none",
                                }}
                              />
                            );
                          })}
                        </div>
                        <div style={{ display: "grid", gap: "0.375rem" }}>
                          <button
                            type="button"
                            disabled={graphActionsDisabled || !activeNode.annotation?.borderColor}
                            onClick={() => handleSetNodeBorderColorForNode(activeNodeId, null)}
                            style={mobilePanelEditButtonStyle(graphActionsDisabled || !activeNode.annotation?.borderColor)}
                          >
                            Clear border
                          </button>
                          <button
                            type="button"
                            disabled={graphActionsDisabled}
                            onClick={() => handleAddNoteForNode(activeNodeId)}
                            style={mobilePanelEditButtonStyle(graphActionsDisabled)}
                          >
                            Add note
                          </button>
                          <button
                            type="button"
                            disabled={graphActionsDisabled}
                            onClick={() => handleAddSpecialNoteForNode(activeNodeId)}
                            style={mobilePanelEditButtonStyle(graphActionsDisabled)}
                          >
                            Add special note
                          </button>
                          <button
                            type="button"
                            disabled={graphActionsDisabled || activeNode.id === data.rootId || activeNode.paper.openalexId === lockedNodeOpenalexId || Object.keys(data.nodes).length <= 1}
                            onClick={() => handleDeleteNode(activeNodeId)}
                            style={{
                              ...mobilePanelEditButtonStyle(graphActionsDisabled || activeNode.id === data.rootId || activeNode.paper.openalexId === lockedNodeOpenalexId || Object.keys(data.nodes).length <= 1),
                              color: graphActionsDisabled || activeNode.id === data.rootId || activeNode.paper.openalexId === lockedNodeOpenalexId || Object.keys(data.nodes).length <= 1 ? "var(--text-tertiary)" : "var(--cat-rose)",
                            }}
                          >
                            Delete node
                          </button>
                        </div>
                      </m.div>
                    )}
                  </AnimatePresence>
                    </div>
                  )}
                </div>
                </div>
              </div>

            {/* What the paper is. Questions about it go to the agent. */}
            <div style={{ flex: 1, minHeight: 0 }}>
              <div className={peek.body}>
                <div className={peek.meta}>
                  <span>{activeNode.paper.year}</span>
                  {activeNode.paper.type && <span>{activeNode.paper.type.replace(/-/g, " ")}</span>}
                  {activePaperAccess && <span title={activePaperAccess.message}>{paperAccessLabel(activePaperAccess)}</span>}
                </div>
                <h2>{activeNode.paper.title}</h2>
                {activeNode.paper.authors && activeNode.paper.authors.length > 0 && (
                  <p className={peek.authors}>{activeNode.paper.authors.join(", ")}</p>
                )}
                <div className={peek.actions}>
                  {activePaperHref && (
                    <a className={peek.primary} href={activePaperHref} target="_blank" rel="noopener noreferrer">
                      {getOpenLabel(activeNode.paper.type)}
                      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 13 13 3M13 3H6M13 3v7" /></svg>
                    </a>
                  )}
                  {isActivePaperCached && <button type="button" onClick={openPaperReader}>Read here</button>}
                  {!readOnly && onGlobalChatOpenChange && (
                    <button
                      type="button"
                      onClick={() => {
                        setAgentMentionRequest((current) => ({ paperId: activeNode.paper.openalexId, nonce: (current?.nonce ?? 0) + 1 }));
                        onGlobalChatOpenChange(true);
                      }}
                    >
                      Ask the agent
                    </button>
                  )}
                </div>
                <section className={peek.section}>
                  <h3>Summary</h3>
                  <div className={peek.text}><MarkdownContent>{activeNode.paper.summary}</MarkdownContent></div>
                </section>
                {activeNode.paper.detail && (
                  <section className={peek.section}>
                    <h3>Abstract</h3>
                    <div className={peek.text}><MarkdownContent>{activeNode.paper.detail}</MarkdownContent></div>
                  </section>
                )}
                {activeNode.paper.concepts && activeNode.paper.concepts.length > 0 && (
                  <ul className={peek.topics}>
                    {activeNode.paper.concepts.map((concept) => <li key={concept}>{concept}</li>)}
                  </ul>
                )}
                <dl className={peek.facts}>
                  {typeof activeNode.paper.citedByCount === "number" && <div><dt>Cited by</dt><dd>{activeNode.paper.citedByCount.toLocaleString()}</dd></div>}
                  {typeof activeNode.paper.referencesCount === "number" && <div><dt>References</dt><dd>{activeNode.paper.referencesCount.toLocaleString()}</dd></div>}
                  {activeNode.paper.doi && <div><dt>DOI</dt><dd><a href={`https://doi.org/${activeNode.paper.doi.replace(/^https?:\/\/doi\.org\//, "")}`} target="_blank" rel="noopener noreferrer">{activeNode.paper.doi.replace(/^https?:\/\/doi\.org\//, "")}</a></dd></div>}
                  <div><dt>Source</dt><dd>{getPaperSourceLabel(activeNode)}</dd></div>
                </dl>
              </div>
            </div>
          </m.div>
        )}
      </AnimatePresence>

      <PaperReaderModal
        open={paperReaderOpen}
        content={paperReaderContent}
        loading={paperReaderLoading}
        error={paperReaderError}
        onClose={closePaperReader}
        onAskSediment={readOnly ? undefined : askSedimentAboutSelectedExcerpt}
      />

      <ArtifactViewerModal
        artifact={(openArtifactNoteId && data.notes?.[openArtifactNoteId]?.artifact) || null}
        paperTitle={artifactPaperTitle}
        onClose={closeArtifact}
      />

      <SpecialNoteViewerModal
        file={specialNoteViewer?.file ?? null}
        url={specialNoteViewer?.url ?? null}
        onClose={() => setSpecialNoteViewer(null)}
      />

      <SpecialNoteUploadDialog
        open={specialNoteTargetNodeId !== null}
        usedBytes={specialNoteUsage.usedBytes}
        limitBytes={specialNoteUsage.limitBytes}
        isUploading={specialNoteUploadState === "uploading"}
        error={specialNoteError}
        onClose={() => {
          if (specialNoteUploadState === "uploading") return;
          setSpecialNoteTargetNodeId(null);
          setSpecialNoteError(null);
        }}
        onFilesSelected={(files) => {
          void handleSpecialNoteFilesSelected(files);
        }}
      />

      {specialNoteError && specialNoteTargetNodeId === null && (
        <div
          role="alert"
          data-canvas-ui="true"
          style={{
            position: "absolute",
            right: "1rem",
            bottom: "1rem",
            zIndex: 45,
            display: "flex",
            alignItems: "center",
            gap: "0.75rem",
            maxWidth: "24rem",
            border: "0.0625rem solid color-mix(in srgb, var(--cat-rose) 45%, var(--border))",
            borderRadius: "0.5rem",
            background: "var(--bg-primary)",
            boxShadow: "0 0.5rem 1.5rem rgba(0,0,0,0.16)",
            color: "var(--text-primary)",
            fontSize: "0.75rem",
            lineHeight: 1.4,
            padding: "0.75rem",
          }}
        >
          <span>{specialNoteError}</span>
          <button
            type="button"
            onClick={() => setSpecialNoteError(null)}
            aria-label="Dismiss special note message"
            style={{
              display: "inline-flex",
              width: "2.75rem",
              height: "2.75rem",
              flexShrink: 0,
              alignItems: "center",
              justifyContent: "center",
              border: "none",
              background: "transparent",
              color: "var(--text-secondary)",
              cursor: "pointer",
            }}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
              <path d="m4 4 8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>
      )}

      {addPaperOpen && !readOnly && (
        <AddPaperDialog
          papersOnCanvas={canvasPaperOptions}
          defaultLinkNodeId={activeNodeId}
          onAdd={handleAddPaper}
          onClose={() => setAddPaperOpen(false)}
        />
      )}

      {!readOnly && (
        <GlobalChatPanel
          data={data}
          open={globalChatOpen}
          onOpenChange={onGlobalChatOpenChange ?? (() => undefined)}
          onHighlight={handleGlobalHighlight}
          onMentionedPaperIdsChange={handleGlobalMentionedPaperIdsChange}
          mentionRequest={agentMentionRequest}
          kickoff={agentKickoff}
          onKickoffSent={onAgentKickoffSent}
          onLineageChanges={onLineageChanges}
          onNoteChanges={onNoteChanges}
          onNodeColorChanges={onNodeColorChanges}
          canvasDetails={canvasDetails}
          onCanvasDetailsChange={onCanvasDetailsChange}
          onUsageChanged={onUsageChanged}
          graphId={graphId}
          userId={userId}
        />
      )}
    </m.div>
  );
}

function needsFullPaperConfirmation(message: ChatMessage): boolean {
  if ((message.toolEvents ?? []).some((tool) => (
    tool.name === "retrieve_paper_content" && tool.status === "needs_confirmation"
  ))) {
    return true;
  }
  const text = message.content.toLowerCase();
  return (
    /\b(confirm|confirmation|go ahead)\b/.test(text)
    && /\b(access|retrieve|cache|get)\b/.test(text)
    && /\b(full text|complete paper|full paper|complete text)\b/.test(text)
  );
}

function excerptPreview(excerpt: string, maxLength: number): string {
  const normalized = excerpt.replace(/\s+/g, " ").trim();
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1)}…` : normalized;
}

function selectedExcerptFromToolUses(toolUses: Record<string, unknown>[]): string | undefined {
  const selectedExcerpt = toolUses.find((tool) => tool.name === "paper_selected_excerpt")?.excerpt;
  return typeof selectedExcerpt === "string" && selectedExcerpt.trim() ? selectedExcerpt : undefined;
}

function mobilePanelEditButtonStyle(disabled: boolean): React.CSSProperties {
  return {
    height: "1.9rem",
    borderRadius: "0.625rem",
    border: "0.0625rem solid var(--border)",
    background: "var(--bg-secondary)",
    color: disabled ? "var(--text-tertiary)" : "var(--text-secondary)",
    cursor: disabled ? "default" : "pointer",
    fontSize: "0.625rem",
    fontWeight: 600,
    letterSpacing: "0.08em",
    textTransform: "uppercase",
    fontFamily: "var(--font-mono), monospace",
  };
}

function toolLabel(name: string, status?: string, result?: Record<string, unknown>): string {
  const suffix = status === "needs_confirmation" ? " needs confirmation" : "";
  if (name === "check_paper_access") return `Checked paper access${suffix}`;
  if (name === "retrieve_paper_content") {
    if (status === "started") return "Accessing complete paper";
    if (status === "processing") return "Paper indexing is still in progress";
    if (status === "error" || status === "unavailable") {
      const message = typeof result?.message === "string" ? result.message : "Complete paper access failed";
      return message;
    }
    return `Complete paper access${suffix}`;
  }
  if (name === "search_paper_content") return status === "started" ? "Searching paper content" : "Searched paper content";
  if (name === "web_search") return "Searched public sources";
  return name.replace(/_/g, " ");
}

function citationLabel(citation: Record<string, unknown>): string {
  const section = typeof citation.section === "string" && citation.section.trim()
    ? citation.section.trim()
    : null;
  if (!section) {
    const title = typeof citation.title === "string" && citation.title.trim()
      ? citation.title.trim()
      : null;
    if (title) return truncateCitationLabel(title);
    const href = citationHref(citation);
    if (href) return hostnameLabel(href);
    return "source";
  }
  const page = typeof citation.pageStart === "number" ? ` p.${citation.pageStart}` : "";
  const chunk = typeof citation.chunkIndex === "number" ? ` #${citation.chunkIndex}` : "";
  return `${section}${page}${chunk}`;
}

function citationTooltip(citation: Record<string, unknown>): string {
  const title = typeof citation.title === "string" ? citation.title : "";
  const source = citationHref(citation) ?? "";
  return [title, citationLabel(citation), source].filter(Boolean).join(" · ");
}

function citationHref(citation: Record<string, unknown>): string | undefined {
  const url = citation.url ?? citation.sourceUrl ?? citation.source_url;
  return typeof url === "string" && /^https?:\/\//i.test(url) ? url : undefined;
}

function hostnameLabel(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "source";
  }
}

function truncateCitationLabel(label: string): string {
  return label.length > 28 ? `${label.slice(0, 25)}…` : label;
}

function paperAccessLabel(access: PaperAccessState): string {
  if (access.accessStatus === "checking") return "Checking access";
  if ("ingestionStatus" in access && access.ingestionStatus === "processing") return "Indexing full text";
  if ("ingestionStatus" in access && access.ingestionStatus === "failed") return "Indexing failed";
  if (access.accessStatus === "failed") return "Access failed";
  if (access.accessStatus === "unavailable") return "Abstract only";
  return access.ingestionStatus === "ready" ? "Full text cached" : "Full text available";
}

function paperAccessColor(access: PaperAccessState): string {
  if ("ingestionStatus" in access && access.ingestionStatus === "processing") return "var(--accent)";
  if ("ingestionStatus" in access && access.ingestionStatus === "failed") return "var(--danger, #b45309)";
  if (access.accessStatus === "available") return "var(--accent)";
  if (access.accessStatus === "failed") return "var(--danger, #b45309)";
  return "var(--text-tertiary)";
}

function getPaperHref(node: TimelineNode): string | null {
  if (node.paper.oaUrl) return node.paper.oaUrl;
  if (node.paper.arxivId) return `https://arxiv.org/abs/${node.paper.arxivId}`;
  if (node.paper.doi) return node.paper.doi.startsWith("http") ? node.paper.doi : `https://doi.org/${node.paper.doi}`;
  return null;
}

function getPaperSourceLabel(node: TimelineNode): string {
  if (node.paper.oaUrl) return "open access";
  if (node.paper.arxivId) return "arXiv";
  if (node.paper.doi) return "DOI";
  return "metadata";
}

function formatCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(n);
}

function getPreviewLabel(type?: string | null): string {
  if (!type) return "Paper Preview";
  const t = type.toLowerCase().replace(/-/g, " ");
  if (t.includes("article")) return "Article Preview";
  if (t.includes("preprint")) return "Preprint Preview";
  if (t.includes("book chapter") || t.includes("chapter")) return "Chapter Preview";
  if (t.includes("book")) return "Book Preview";
  if (t.includes("dataset")) return "Dataset Preview";
  return "Paper Preview";
}

function getOpenLabel(type?: string | null): string {
  if (!type) return "Open paper";
  const t = type.toLowerCase().replace(/-/g, " ");
  if (t.includes("article")) return "Open article";
  if (t.includes("preprint")) return "Open preprint";
  if (t.includes("book chapter") || t.includes("chapter")) return "Open chapter";
  if (t.includes("book")) return "Open book";
  return "Open paper";
}

function getHoverPreviewLayout(container: HTMLDivElement, rect: DOMRect) {
  const containerRect = container.getBoundingClientRect();
  const panelWidth = Math.min(540, Math.max(420, containerRect.width * 0.42));
  const panelHeight = 320;
  const gap = 24;
  const preferredLeft = rect.right - containerRect.left + gap;
  const fallbackLeft = rect.left - containerRect.left - panelWidth - gap;
  const canFitRight = preferredLeft + panelWidth <= containerRect.width - 16;
  const left = canFitRight
    ? preferredLeft
    : Math.max(16, Math.min(fallbackLeft, containerRect.width - panelWidth - 16));
  const top = Math.max(
    16,
    Math.min(
      rect.top - containerRect.top + rect.height / 2 - panelHeight / 2,
      containerRect.height - panelHeight - 16
    )
  );

  return {
    left,
    top,
    width: panelWidth,
  };
}
