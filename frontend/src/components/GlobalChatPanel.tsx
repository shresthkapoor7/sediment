"use client";

import { useState, useRef, useEffect, useId, useCallback, useMemo, type ReactNode } from "react";
import { m, AnimatePresence } from "framer-motion";
import dynamic from "next/dynamic";
// react-markdown + KaTeX are heavy; load them only when a message actually
// renders markdown, not when the (already code-split) chat panel first mounts.
const MarkdownContent = dynamic(() => import("./MarkdownContent").then((mod) => mod.MarkdownContent), { ssr: false });
import { ConversationNavigator } from "./ConversationNavigator";
import { AgentCapabilities } from "./AgentCapabilities";
import { createChat, deleteChat, listChats, openChatSession, streamChatAboutTimeline, suggestTimelineQuestions } from "@/lib/api";
import { ChatTabs, chatPanelId, chatTabId, type ChatTabItem } from "./ChatTabs";
import { DETAIL_PANEL_DEFAULT_WIDTH, DETAIL_PANEL_MAX_WIDTH, DETAIL_PANEL_MIN_WIDTH, DETAIL_PANEL_WIDTH_KEY } from "@/lib/detail-panel";
import { isSpecialNote } from "@/lib/note-style";
import { isArtifactNote } from "@/lib/artifact";
import { ChatCite, quoteForMessage, splitLeadingQuote } from "./ChatCite";
import {
  CanvasDetails,
  CanvasDetailsChange,
  GlobalChatStreamEvent,
  LineageChange,
  TimelineData,
  TimelineNodeColorChange,
  TimelineNoteChange,
  TimelineNoteContext,
  TimelineNoteRelation,
} from "@/lib/types";

interface ToolEvent {
  name: string;
  status: string;
  label: string;
}

interface Message {
  id: number | string;
  role: "user" | "assistant";
  text: string;
  highlightedPaperIds?: string[];
  mentionedPaperIds?: string[];
  toolEvents?: ToolEvent[];
  statusEvents?: string[];
  citations?: Record<string, unknown>[];
  pending?: boolean;
}

interface GlobalChatPanelProps {
  data: TimelineData;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onHighlight: (ids: string[]) => void;
  onMentionedPaperIdsChange?: (ids: string[]) => void;
  /** Ask the panel to tag a paper in the composer. Change `nonce` to repeat the request. */
  mentionRequest?: { paperId: string; nonce: number; quote?: string } | null;
  /** A message to send on the user's behalf as soon as the panel is ready, such as the home search. */
  kickoff?: { text: string; nonce: number } | null;
  onKickoffSent?: () => void;
  onLineageChanges?: (changes: LineageChange[]) => void;
  onNoteChanges?: (changes: TimelineNoteChange[]) => void;
  onNodeColorChanges?: (changes: TimelineNodeColorChange[]) => void;
  /** The canvas's name and description, sent so the agent can name a new canvas. */
  canvasDetails?: CanvasDetails;
  onCanvasDetailsChange?: (details: CanvasDetailsChange) => void;
  onUsageChanged?: () => void;
  graphId?: string | null;
  userId?: string | null;
}


function mergeMessagesById(current: Message[], restored: Message[]): Message[] {
  const messageIds = new Set(current.map((message) => String(message.id)));
  const missing = restored.filter((message) => {
    const id = String(message.id);
    if (messageIds.has(id)) return false;
    messageIds.add(id);
    return true;
  });
  return missing.length ? [...current, ...missing] : current;
}

// Cap retained chat history so long sessions don't grow the heap without bound.
// Sessions restore from the server, so trimming client memory is lossless.
const MAX_RETAINED_MESSAGES = 100;
function capMessages(messages: Message[]): Message[] {
  return messages.length > MAX_RETAINED_MESSAGES
    ? messages.slice(messages.length - MAX_RETAINED_MESSAGES)
    : messages;
}

const LOCAL_SESSION_KEY = "local";
const MAX_CHATS = 12;

/** The backend accepts questions up to 1,000 characters; a quoted passage keeps well inside that. */
const MAX_QUOTE_LENGTH = 600;

export function GlobalChatPanel({ data, open, onOpenChange, onHighlight, onMentionedPaperIdsChange, mentionRequest, kickoff, onKickoffSent, onLineageChanges, onNoteChanges, onNodeColorChanges, canvasDetails, onCanvasDetailsChange, onUsageChanged, graphId, userId }: GlobalChatPanelProps) {
  // Each chat keeps its own messages, so switching tabs or a reply arriving in another chat never mixes them.
  const [messagesBySession, setMessagesBySession] = useState<Record<string, Message[]>>({});
  const [tabs, setTabs] = useState<ChatTabItem[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [thinkingKeys, setThinkingKeys] = useState<Set<string>>(() => new Set());
  // An unsaved canvas has no stored chats; its one conversation lives under this key.
  const sessionKey = activeSessionId ?? LOCAL_SESSION_KEY;
  const messages = useMemo(() => messagesBySession[sessionKey] ?? [], [messagesBySession, sessionKey]);
  const setSessionMessages = useCallback((key: string, update: Message[] | ((current: Message[]) => Message[])) => {
    setMessagesBySession((all) => {
      const current = all[key] ?? [];
      const next = typeof update === "function" ? update(current) : update;
      return next === current ? all : { ...all, [key]: next };
    });
  }, []);
  const isThinking = thinkingKeys.has(sessionKey);
  const [chatsError, setChatsError] = useState(false);
  const [chatsReload, setChatsReload] = useState(0);
  // Chats whose saved history has finished loading; a message sent earlier would be cut by the restore.
  const [restoredSessions, setRestoredSessions] = useState<Set<string>>(new Set());
  const graphIdRef = useRef<string | null>(graphId ?? null);
  const closingChatRef = useRef(false);
  const [historyFailed, setHistoryFailed] = useState<Set<string>>(new Set());
  const [historyRetry, setHistoryRetry] = useState(0);
  // Cleared on unmount, so a reply still streaming cannot reach whichever canvas is shown next.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const loadedSessionsRef = useRef<Set<string>>(new Set());
  const [input, setInput] = useState("");
  const [mentionedPaperIds, setMentionedPaperIds] = useState<string[]>([]);
  const [mentionQuery, setMentionQuery] = useState("");
  const [mentionOpen, setMentionOpen] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [loadingSuggestions, setLoadingSuggestions] = useState(false);
  const msgIdRef = useRef(0);
  const messagesRef = useRef<HTMLDivElement | null>(null);
  // The list element itself, as state: it is created and destroyed as the panel opens, closes and changes
  // tab, and the scroll tracking below has to follow whichever one is on screen.
  const [messagesEl, setMessagesEl] = useState<HTMLDivElement | null>(null);
  const attachMessages = useCallback((element: HTMLDivElement | null) => {
    messagesRef.current = element;
    setMessagesEl(element);
  }, []);
  const [panelWidth, setPanelWidth] = useState(DETAIL_PANEL_DEFAULT_WIDTH);
  const panelWidthRef = useRef(DETAIL_PANEL_DEFAULT_WIDTH);
  const panelResizeStateRef = useRef<{ startX: number; startWidth: number } | null>(null);

  // Load the canvas's chats when it opens.
  useEffect(() => {
    let cancelled = false;
    /* eslint-disable react-hooks/set-state-in-effect -- Reset per-canvas chat state before loading the next canvas. */
    setMessagesBySession({});
    setTabs([]);
    setActiveSessionId(null);
    setThinkingKeys(new Set());
    /* eslint-enable react-hooks/set-state-in-effect */
    loadedSessionsRef.current = new Set();
    graphIdRef.current = graphId ?? null;
    setChatsError(false); // eslint-disable-line react-hooks/set-state-in-effect -- Clear the last canvas's load error.
    setRestoredSessions(new Set());
    setHistoryFailed(new Set());
    if (!graphId || !userId) return () => { cancelled = true; };
    void listChats(graphId, userId)
      .then((chats) => {
        if (cancelled) return;
        setTabs(chats.map((chat) => ({ id: chat.sessionId, title: chat.title })));
        setActiveSessionId(chats[0]?.sessionId ?? null);
      })
      .catch(() => {
        if (!cancelled) setChatsError(true);
      });
    return () => { cancelled = true; };
  }, [graphId, userId, chatsReload]);

  // Load a chat's history the first time its tab is opened.
  useEffect(() => {
    if (!graphId || !userId || !activeSessionId) return;
    if (loadedSessionsRef.current.has(activeSessionId)) return;
    loadedSessionsRef.current.add(activeSessionId);
    const sessionId = activeSessionId;
    void openChatSession(graphId, userId, "graph", undefined, sessionId)
      .then((session) => {
        const restored: Message[] = session.messages.map((message) => {
          const metadata = restoredGlobalMetadata(message.toolUses);
          return {
            id: message.id,
            role: message.role,
            text: message.content,
            highlightedPaperIds: metadata.highlightedPaperIds,
            mentionedPaperIds: metadata.mentionedPaperIds,
            citations: message.citations,
          };
        });
        setSessionMessages(sessionId, (current) => capMessages(mergeMessagesById(current, restored)));
        setRestoredSessions((current) => new Set(current).add(sessionId));
      })
      .catch(() => {
        // Not restored: sending stays off until a retry loads the history.
        loadedSessionsRef.current.delete(sessionId);
        setHistoryFailed((current) => new Set(current).add(sessionId));
      });
  }, [activeSessionId, graphId, setSessionMessages, userId, historyRetry]);

  const handleAddChat = useCallback(() => {
    if (!graphId || !userId) return;
    const requestedFor = graphId;
    void createChat(graphId, userId)
      .then((chat) => {
        // Another canvas may have opened while this was being created.
        if (graphIdRef.current !== requestedFor) return;
        loadedSessionsRef.current.add(chat.sessionId);
        setRestoredSessions((current) => new Set(current).add(chat.sessionId));
        setTabs((current) => [...current, { id: chat.sessionId, title: chat.title }]);
        setActiveSessionId(chat.sessionId);
        window.setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 0);
      })
      .catch(() => undefined);
  }, [graphId, userId]);

  const handleCloseChat = useCallback((sessionId: string) => {
    // One close at a time, and never the last chat: two quick closes could otherwise remove both.
    if (!graphId || !userId || closingChatRef.current || tabs.length <= 1) return;
    closingChatRef.current = true;
    void deleteChat(graphId, userId, sessionId)
      .then(() => {
        setTabs((current) => {
          const index = current.findIndex((tab) => tab.id === sessionId);
          const next = current.filter((tab) => tab.id !== sessionId);
          setActiveSessionId((active) => (
            active === sessionId ? (next[Math.min(index, next.length - 1)]?.id ?? null) : active
          ));
          return next;
        });
        setMessagesBySession((all) => {
          const rest = { ...all };
          delete rest[sessionId];
          return rest;
        });
      })
      .catch(() => undefined)
      .finally(() => {
        closingChatRef.current = false;
      });
  }, [graphId, tabs.length, userId]);

  useEffect(() => {
    onMentionedPaperIdsChange?.(inputFocused ? mentionedPaperIds : []);
  }, [inputFocused, mentionedPaperIds, onMentionedPaperIdsChange]);

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [inputHeight, setInputHeight] = useState(24);
  const panelId = useId();
  const [activeNavigationId, setActiveNavigationId] = useState<string | null>(null);
  const navigationItems = messages.flatMap((message, index) => {
    if (message.role !== "user" || !message.text.trim()) return [];
    // The reply is the last assistant message before the next question.
    let detail: string | undefined;
    for (let next = index + 1; next < messages.length && messages[next].role !== "user"; next += 1) {
      if (messages[next].text.trim()) detail = messages[next].text;
    }
    return [{ id: String(message.id), label: message.text.trim(), detail }];
  });
  const latestNavigationId = navigationItems[navigationItems.length - 1]?.id ?? null;

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Keep the active item synchronized with new navigation entries.
    if (latestNavigationId) setActiveNavigationId(latestNavigationId);
  }, [latestNavigationId]);

  // The rail lights the question whose turn is on screen: the last one whose top has scrolled past
  // the upper third of the chat. At the very bottom it is always the latest.
  const navigationIdsKey = navigationItems.map((item) => item.id).join(",");
  useEffect(() => {
    const container = messagesEl;
    if (!container || !navigationIdsKey) return;
    const ids = navigationIdsKey.split(",");
    let frame = 0;
    const update = () => {
      frame = 0;
      const box = container.getBoundingClientRect();
      if (container.scrollTop + container.clientHeight >= container.scrollHeight - 4) {
        setActiveNavigationId(ids[ids.length - 1]);
        return;
      }
      const line = box.top + container.clientHeight / 3;
      let current = ids[0];
      for (const id of ids) {
        const element = document.getElementById(`${panelId}-message-${id}`);
        if (element && element.getBoundingClientRect().top <= line) current = id;
      }
      setActiveNavigationId(current);
    };
    const onScroll = () => {
      if (!frame) frame = window.requestAnimationFrame(update);
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    // Mark the right question straight away, not only after the first scroll.
    frame = window.requestAnimationFrame(update);
    return () => {
      container.removeEventListener("scroll", onScroll);
      if (frame) window.cancelAnimationFrame(frame);
    };
    // Re-run whenever the list element or its messages change (a reload loads history after the panel opens).
  }, [navigationIdsKey, panelId, messagesEl, messages]);

  const jumpToMessage = useCallback((messageId: string) => {
    setActiveNavigationId(messageId);
    document.getElementById(`${panelId}-message-${messageId}`)?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
  }, [panelId]);

  const resizeInput = useCallback((element: HTMLTextAreaElement | null = inputRef.current) => {
    if (!element) return;
    element.style.height = "0px";
    const nextHeight = Math.min(Math.max(element.scrollHeight, 24), 128);
    element.style.height = `${nextHeight}px`;
    element.style.overflowY = element.scrollHeight > 128 ? "auto" : "hidden";
    setInputHeight(nextHeight);
  }, []);
  // A quote of the selected text goes at the start of the message being written.
  const citeSelection = useCallback((text: string) => {
    setInput((current) => `${quoteForMessage(text)}\n\n${current.replace(/^\s+/, "")}`);
    window.setTimeout(() => {
      const element = inputRef.current;
      if (!element) return;
      element.focus({ preventScroll: true });
      element.setSelectionRange(element.value.length, element.value.length);
      resizeInput(element);
    }, 0);
  }, [resizeInput]);

  useEffect(() => {
    resizeInput();
  }, [input, resizeInput]);

  const getClampedPanelWidth = useCallback((desiredWidth: number) => {
    const safeMax = Math.min(
      DETAIL_PANEL_MAX_WIDTH,
      Math.max(DETAIL_PANEL_MIN_WIDTH, window.innerWidth - 120),
    );
    return Math.min(safeMax, Math.max(DETAIL_PANEL_MIN_WIDTH, desiredWidth));
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const storedWidth = window.localStorage.getItem(DETAIL_PANEL_WIDTH_KEY);
      if (!storedWidth) return;
      const parsed = Number(storedWidth);
      if (Number.isFinite(parsed)) {
        const clamped = getClampedPanelWidth(parsed);
        panelWidthRef.current = clamped;
        // eslint-disable-next-line react-hooks/set-state-in-effect -- Restore the persisted panel width.
        setPanelWidth(clamped);
      }
    } catch {
      // Ignore restricted-storage failures and keep the in-memory default.
    }
  }, [getClampedPanelWidth]);

  useEffect(() => {
    panelWidthRef.current = panelWidth;
  }, [panelWidth]);

  const handlePanelResizeStart = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.stopPropagation();
      panelResizeStateRef.current = {
        startX: event.clientX,
        startWidth: panelWidth,
      };

      const handlePointerMove = (moveEvent: PointerEvent) => {
        const current = panelResizeStateRef.current;
        if (!current) return;
        const nextWidth = getClampedPanelWidth(current.startWidth + (moveEvent.clientX - current.startX));
        panelWidthRef.current = nextWidth;
        setPanelWidth(nextWidth);
      };

      const handlePointerUp = () => {
        panelResizeStateRef.current = null;
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", handlePointerUp);
        try {
          window.localStorage.setItem(DETAIL_PANEL_WIDTH_KEY, String(panelWidthRef.current));
        } catch {
          // Ignore restricted-storage failures and keep the in-memory width.
        }
      };

      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", handlePointerUp);
    },
    [getClampedPanelWidth, panelWidth],
  );

  useEffect(() => {
    if (open) {
      if (messages.length === 0 && suggestions.length === 0 && papers.length > 0) {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- Mark the request pending before fetching suggestions.
        setLoadingSuggestions(true);
        // eslint-disable-next-line react-hooks/immutability -- This effect intentionally reads the current derived paper list.
        suggestTimelineQuestions(papers)
          .then(setSuggestions)
          .finally(() => setLoadingSuggestions(false));
      }
    } else {
      setMentionedPaperIds([]);
      setMentionOpen(false);
      setMentionQuery("");
    }
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const mentionNonce = mentionRequest?.nonce;
  useEffect(() => {
    if (!mentionRequest) return;
    const paper = Object.values(data.nodes).find((n) => n.paper.openalexId === mentionRequest.paperId)?.paper;
    if (!paper) return;
    const mentionText = `@${paper.title}`;
    /* eslint-disable react-hooks/set-state-in-effect -- Responds to an explicit request from the paper panel. */
    // The whole message is capped, so a long passage is shortened here, visibly, leaving room for a question.
    const rawQuote = mentionRequest.quote?.trim() ?? "";
    const quote = rawQuote.length > MAX_QUOTE_LENGTH ? `${rawQuote.slice(0, MAX_QUOTE_LENGTH).trimEnd()}…` : rawQuote;
    const quoted = quote ? `${quote.split("\n").map((line) => `> ${line}`).join("\n")}\n\n` : "";
    setInput((current) => {
      // Add the quote after anything already typed, never in place of it.
      if (quoted) return current.trim() ? `${current.trimEnd()}\n\n${quoted}${mentionText} ` : `${quoted}${mentionText} `;
      return current.includes(mentionText) ? current : current.trim() ? `${current.trimEnd()} ${mentionText} ` : `${mentionText} `;
    });
    setMentionedPaperIds((current) => current.includes(paper.openalexId) ? current : [...current, paper.openalexId]);
    setMentionOpen(false);
    setMentionQuery("");
    /* eslint-enable react-hooks/set-state-in-effect */
    // Wait for the panel to slide in before focusing the composer.
    const timer = window.setTimeout(() => {
      const element = inputRef.current;
      if (!element) return;
      element.focus({ preventScroll: true });
      element.setSelectionRange(element.value.length, element.value.length);
      resizeInput(element);
    }, 260);
    return () => window.clearTimeout(timer);
  }, [mentionNonce]); // eslint-disable-line react-hooks/exhaustive-deps

  // Send the opening message once per request, after the canvas has an ID to save against.
  const kickoffNonce = kickoff?.nonce;
  const sentKickoffRef = useRef<number | null>(null);
  useEffect(() => {
    if (!kickoff || !open || !graphId || !userId || !activeSessionId || !restoredSessions.has(activeSessionId) || isThinking) return;
    if (sentKickoffRef.current === kickoff.nonce) return;
    // Deferred so the history reset that runs when a canvas opens cannot wipe the message.
    const timer = window.setTimeout(() => {
      if (sentKickoffRef.current === kickoff.nonce) return;
      sentKickoffRef.current = kickoff.nonce;
      onKickoffSent?.();
      void send(kickoff.text);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [kickoffNonce, open, graphId, userId, activeSessionId, restoredSessions, isThinking]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const element = messagesRef.current;
    if (!element) return;
    element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
  }, [messages, isThinking]);

  // A chat opens at its latest message, like any chat app.
  useEffect(() => {
    if (messagesEl) messagesEl.scrollTop = messagesEl.scrollHeight;
  }, [messagesEl, sessionKey]);

  const papers = Object.values(data.nodes).map((n) => ({
    openalexId: n.paper.openalexId,
    title: n.paper.title,
    year: n.paper.year,
    summary: (n.paper.summary ?? "").slice(0, 500),
    ...(n.group ? { group: n.group.slice(0, 48) } : {}),
  }));
  const noteCount = Object.values(data.notes ?? {}).filter(
    (note) => note.id && note.text.trim() && !isSpecialNote(note) && !isArtifactNote(note),
  ).length;
  const mentionOptions = papers
    .filter((paper) => !mentionedPaperIds.includes(paper.openalexId))
    .filter((paper) => {
      const query = mentionQuery.trim().toLowerCase();
      if (!query) return true;
      return (
        paper.title.toLowerCase().includes(query) ||
        String(paper.year ?? "").includes(query)
      );
    })
    .slice(0, 8);
  const buildEdges = useCallback(() => Object.entries(data.adjacency).flatMap(([parentId, children]) => {
    const parent = data.nodes[Number(parentId)]?.paper.openalexId;
    return children.flatMap((childId) => {
      const child = data.nodes[childId]?.paper.openalexId;
      return parent && child ? [{ parentPaperId: parent, childPaperId: child }] : [];
    });
  }).slice(0, 300), [data.adjacency, data.nodes]);

  const buildNoteContext = useCallback((): TimelineNoteContext => {
    const agentNotes = Object.values(data.notes ?? {})
      .filter((note) => note.id && note.text.trim() && !isSpecialNote(note) && !isArtifactNote(note));
    const agentNoteIds = new Set(agentNotes.map((note) => note.id));
    return {
      notes: agentNotes
      .map((note) => ({
        id: note.id,
        text: note.text,
        kind: note.kind ?? "field_note",
        color: note.color ?? "paper",
      })),
    connections: (data.noteEdges ?? [])
      .map((edge) => {
        if (!agentNoteIds.has(edge.noteId)) return null;
        const paperId = data.nodes[edge.nodeId]?.paper.openalexId;
        return paperId ? { noteId: edge.noteId, paperId, relation: edge.relation ?? "about" } : null;
      })
      .filter((connection): connection is { noteId: string; paperId: string; relation: TimelineNoteRelation } => Boolean(connection)),
    };
  }, [data]);
  // Artifacts are listed by title only; the agent reads one's HTML when it needs it.
  const buildArtifactContext = useCallback(() => (
    Object.values(data.notes ?? {}).flatMap((note) => (
      note.artifact
        ? [{ id: note.id, title: note.artifact.title.slice(0, 200), description: (note.artifact.description ?? "").slice(0, 600) }]
        : []
    )).slice(0, 50)
  ), [data.notes]);
  const buildNodeColorContext = useCallback((): TimelineNodeColorChange[] => (
    Object.values(data.nodes).flatMap((node) => (
      node.annotation?.borderColor
        ? [{ paperId: node.paper.openalexId, borderColor: node.annotation.borderColor }]
        : []
    ))
  ), [data.nodes]);

  const updateMentionSearch = useCallback((value: string, cursor: number | null) => {
    const activeMention = getActiveMention(value, cursor ?? value.length);
    if (!activeMention) {
      setMentionOpen(false);
      setMentionQuery("");
      return;
    }
    setMentionOpen(true);
    setMentionQuery(activeMention.query);
  }, []);

  const selectMention = useCallback((paper: (typeof papers)[number]) => {
    const cursor = inputRef.current?.selectionStart ?? input.length;
    const activeMention = getActiveMention(input, cursor);
    const start = activeMention?.start ?? cursor;
    const before = input.slice(0, start);
    const after = input.slice(cursor);
    const mentionText = `@${paper.title}`;
    const separator = after && /^\s/.test(after) ? "" : " ";
    const nextInput = `${before}${mentionText}${separator}${after}`;
    const nextCursor = before.length + mentionText.length + separator.length;

    setInput(nextInput);
    setMentionedPaperIds((current) => current.includes(paper.openalexId) ? current : [...current, paper.openalexId]);
    setMentionOpen(false);
    setMentionQuery("");
    window.setTimeout(() => {
      inputRef.current?.focus({ preventScroll: true });
      inputRef.current?.setSelectionRange(nextCursor, nextCursor);
    }, 0);
  }, [input, papers]);

  const startTemplatedCommand = useCallback((command: string) => {
    setInput((current) => current.trim() ? current : command);
    setMentionedPaperIds([]);
    setMentionOpen(false);
    setMentionQuery("");
    window.setTimeout(() => {
      const element = inputRef.current;
      if (!element) return;
      element.focus({ preventScroll: true });
      element.setSelectionRange(element.value.length, element.value.length);
      resizeInput(element);
    }, 0);
  }, [resizeInput]);

  const startLineageEdit = useCallback(() => {
    startTemplatedCommand("Add, remove or link papers: ");
  }, [startTemplatedCommand]);

  const startNoteEdit = useCallback(() => {
    startTemplatedCommand("Read, add, edit, delete, or connect canvas notes: ");
  }, [startTemplatedCommand]);

  const startPaperMention = useCallback(() => {
    setInput((current) => current.trim() ? `${current.trimEnd()} @` : "@");
    window.setTimeout(() => {
      const element = inputRef.current;
      if (!element) return;
      element.focus({ preventScroll: true });
      element.setSelectionRange(element.value.length, element.value.length);
      updateMentionSearch(element.value, element.value.length);
      resizeInput(element);
    }, 0);
  }, [resizeInput, updateMentionSearch]);

  const startPaperAccess = useCallback(() => {
    const command = "Access the complete paper text of @";
    setInput((current) => current.trim() ? `${current.trimEnd()} ${command}` : command);
    setMentionedPaperIds([]);
    window.setTimeout(() => {
      const element = inputRef.current;
      if (!element) return;
      element.focus({ preventScroll: true });
      element.setSelectionRange(element.value.length, element.value.length);
      updateMentionSearch(element.value, element.value.length);
      resizeInput(element);
    }, 0);
  }, [resizeInput, updateMentionSearch]);

  async function send(textOverride?: string) {
    const focusedPaperIds = textOverride ? [] : mentionedPaperIds;
    const q = textOverride?.trim() || input.trim() || (focusedPaperIds.length > 0 ? "Tell me about the mentioned paper(s)." : "");
    if (!q || isThinking) return;
    if (graphId && userId && (!activeSessionId || !restoredSessions.has(activeSessionId))) return;
    // Results belong to the canvas this was sent from; drop any that arrive after another canvas opened.
    const originGraphId = graphId ?? null;
    const stillOnCanvas = () => mountedRef.current && graphIdRef.current === originGraphId;
    // Everything below belongs to the chat this message was sent in, even if the user switches tabs.
    const targetKey = sessionKey;
    const setMessages = (update: Message[] | ((current: Message[]) => Message[])) => setSessionMessages(targetKey, update);
    const setIsThinking = (thinking: boolean) => setThinkingKeys((current) => {
      const next = new Set(current);
      if (thinking) next.add(targetKey);
      else next.delete(targetKey);
      return next;
    });
    if (activeSessionId) {
      // A chat is named after its first message, as the server does.
      const words = q.replace(/\s+/g, " ");
      const title = words.length <= 40 ? words : `${words.slice(0, 39).trimEnd()}…`;
      setTabs((current) => current.map((tab) => (tab.id === activeSessionId && !tab.title ? { ...tab, title } : tab)));
    }
    // Notes and colours are small; the agent always gets the live ones, so it never answers from a stale save.
    const noteContext = buildNoteContext();
    const nodeColorContext = buildNodeColorContext();
    setInput("");
    setMentionedPaperIds([]);
    setMentionOpen(false);
    setMentionQuery("");

    const userMsg: Message = {
      id: `local-${++msgIdRef.current}`,
      role: "user",
      text: q,
      mentionedPaperIds: focusedPaperIds,
    };
    const assistantId = `local-${++msgIdRef.current}`;
    const assistantMsg: Message = { id: assistantId, role: "assistant", text: "", pending: true };
    setMessages((prev) => capMessages([...prev, userMsg, assistantMsg]));
    setIsThinking(true);
    onHighlight([]);

    const updateAssistant = (patch: Partial<Message>) => {
      setMessages((prev) => prev.map((message) => (
        message.id === assistantId ? { ...message, ...patch } : message
      )));
    };
    const appendStatus = (status: string) => {
      setMessages((prev) => prev.map((message) => (
        message.id === assistantId
          ? { ...message, statusEvents: [...(message.statusEvents ?? []), status].slice(-5) }
          : message
      )));
    };
    const upsertTool = (tool: ToolEvent) => {
      setMessages((prev) => prev.map((message) => {
        if (message.id !== assistantId) return message;
        const existing = message.toolEvents ?? [];
        const priorIndex = existing.findIndex((item) => item.name === tool.name);
        const next = priorIndex >= 0
          ? existing.map((item, index) => index === priorIndex ? tool : item)
          : [...existing, tool];
        return { ...message, toolEvents: next };
      }));
    };
    // Canvas changes arrive while the agent is still working; the final response repeats them all.
    let lineageChangesApplied = 0;
    let noteChangesApplied = false;
    let nodeColorChangesApplied = false;
    let lastCanvasDetailsKey: string | null = null;
    const applyCanvasDetails = (details: CanvasDetailsChange | null | undefined) => {
      if (!details || (!details.title && !details.description) || !stillOnCanvas()) return;
      // Each distinct change applies in order; the final response repeats the last one.
      const key = JSON.stringify([details.title ?? "", details.description ?? ""]);
      if (key === lastCanvasDetailsKey) return;
      lastCanvasDetailsKey = key;
      onCanvasDetailsChange?.(details);
    };
    const applyReturnedLineageChanges = (changes: LineageChange[] | undefined) => {
      const pending = (changes ?? []).slice(lineageChangesApplied);
      if (pending.length === 0 || !stillOnCanvas()) return;
      lineageChangesApplied += pending.length;
      onLineageChanges?.(pending);
    };
    const applyReturnedNoteChanges = (changes: TimelineNoteChange[] | undefined) => {
      if (noteChangesApplied || !changes?.length || !stillOnCanvas()) return;
      noteChangesApplied = true;
      onNoteChanges?.(changes);
    };
    const applyReturnedNodeColorChanges = (changes: TimelineNodeColorChange[] | undefined) => {
      if (nodeColorChangesApplied || !changes?.length || !stillOnCanvas()) return;
      nodeColorChangesApplied = true;
      onNodeColorChanges?.(changes);
    };

    try {
      const res = await streamChatAboutTimeline(
        papers,
        q,
        (event: GlobalChatStreamEvent) => {
          if (event.type === "status") appendStatus(event.message);
          if (event.type === "canvas_details") applyCanvasDetails(event.details);
          if (event.type === "canvas_change") {
            lineageChangesApplied += 1;
            if (stillOnCanvas()) onLineageChanges?.([event.lineageChange]);
          }
          if (event.type === "tool_started") {
            upsertTool({ name: event.name, status: "started", label: globalToolLabel(event.name, "started") });
          }
          if (event.type === "tool_completed") {
            upsertTool({
              name: event.name,
              status: event.status ?? "completed",
              label: globalToolLabel(event.name, event.status, event.result),
            });
          }
          if (event.type === "text_delta") {
            setMessages((prev) => prev.map((message) => (
              message.id === assistantId
                ? { ...message, text: `${message.text}${event.text}` }
                : message
            )));
          }
          if (event.type === "citations") updateAssistant({ citations: event.citations });
          if (event.type === "message_completed") {
            applyReturnedLineageChanges(event.response.lineageChanges);
            applyReturnedNoteChanges(event.response.noteChanges);
            applyReturnedNodeColorChanges(event.response.nodeColorChanges);
            applyCanvasDetails(event.response.canvasDetails);
            updateAssistant({
              text: event.response.text,
              citations: event.response.citations ?? [],
              pending: false,
            });
          }
          if (event.type === "error") {
            updateAssistant({ text: event.detail || "Chat failed", pending: false });
          }
        },
        graphId && userId ? { graphId, userId, ...(activeSessionId ? { sessionId: activeSessionId } : {}) } : undefined,
        focusedPaperIds,
        noteContext,
        nodeColorContext,
        buildEdges(),
        canvasDetails,
        buildArtifactContext(),
      );
      if (res) {
        applyReturnedLineageChanges(res.lineageChanges);
        applyReturnedNoteChanges(res.noteChanges);
        applyReturnedNodeColorChanges(res.nodeColorChanges);
        updateAssistant({
          text: res.text,
          citations: res.citations ?? [],
          pending: false,
        });
      }
    } catch (error) {
      updateAssistant({
        text: error instanceof Error ? error.message : "Something went wrong. Try again.",
        pending: false,
      });
    } finally {
      setIsThinking(false);
      onUsageChanged?.();
    }
  }

  function handleKey(e: React.KeyboardEvent) {
    if (mentionOpen && e.key === "Escape") {
      e.preventDefault();
      setMentionOpen(false);
      setMentionQuery("");
      return;
    }
    if (mentionOpen && e.key === "Enter" && mentionOptions[0]) {
      e.preventDefault();
      selectMention(mentionOptions[0]);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  }

  function handleClose() {
    onOpenChange(false);
    onHighlight([]);
    setMentionedPaperIds([]);
    setMentionOpen(false);
    setMentionQuery("");
  }

  return (
    <div
      data-canvas-ui="true"
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        bottom: 0,
        zIndex: 22,
        pointerEvents: "none",
      }}
    >
      <AnimatePresence>
        {open && (
          <m.div
            id={panelId}
            initial={{ x: "-100%" }}
            animate={{ x: 0 }}
            exit={{ x: "-100%" }}
            transition={{ duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
            onWheelCapture={(e) => e.stopPropagation()}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              bottom: 0,
              width: `min(${panelWidth}px, 100vw)`,
              height: "100%",
              background: "var(--bg-secondary)",
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
              pointerEvents: "auto",
            }}
          >
            <div
              data-canvas-ui="true"
              onPointerDown={handlePanelResizeStart}
              style={{
                position: "absolute",
                top: 0,
                right: "-0.375rem",
                bottom: 0,
                width: "0.75rem",
                cursor: "ew-resize",
                zIndex: 1,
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

            <ChatTabs
              tabs={graphId ? tabs : [{ id: LOCAL_SESSION_KEY, title: null }]}
              activeId={sessionKey}
              busyIds={thinkingKeys}
              canAdd={Boolean(graphId && userId) && tabs.length > 0 && tabs.length < MAX_CHATS}
              onSelect={setActiveSessionId}
              onAdd={handleAddChat}
              onClose={handleCloseChat}
              onClosePanel={handleClose}
              idPrefix={panelId}
            />

            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "0.5rem",
                padding: "0.5rem 1rem 0.75rem",
                flexShrink: 0,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.75rem" }}>
                <span
                  style={{
                    fontSize: "0.625rem",
                    color: "var(--text-tertiary)",
                    fontFamily: "var(--font-mono), monospace",
                  }}
                >
                  {activeSessionId && historyFailed.has(activeSessionId) ? (
                    <>
                      This chat’s history could not be loaded.{" "}
                      <button
                        type="button"
                        onClick={() => {
                          setHistoryFailed((current) => { const next = new Set(current); next.delete(activeSessionId); return next; });
                          setHistoryRetry((value) => value + 1);
                        }}
                        style={{ border: "none", background: "none", padding: 0, color: "var(--text-primary)", font: "inherit", textDecoration: "underline", cursor: "pointer" }}
                      >
                        Retry
                      </button>
                    </>
                  ) : chatsError ? (
                    <>
                      Chats could not be loaded.{" "}
                      <button
                        type="button"
                        onClick={() => setChatsReload((value) => value + 1)}
                        style={{ border: "none", background: "none", padding: 0, color: "var(--text-primary)", font: "inherit", textDecoration: "underline", cursor: "pointer" }}
                      >
                        Retry
                      </button>
                    </>
                  ) : (
                    <>{papers.length} paper{papers.length !== 1 ? "s" : ""} · {noteCount} note{noteCount !== 1 ? "s" : ""}</>
                  )}
                </span>
                <AgentCapabilities
                  disabled={isThinking}
                  items={[
                    { label: "Find and add papers", hint: "Search by title, topic or author, or paste a DOI or arXiv link.", onPick: () => startTemplatedCommand("Find papers about ") },
                    { label: "Trace references and citations", hint: "What a paper builds on, and later work that cites it.", onPick: () => startTemplatedCommand("What does this build on, and what cites it: ") },
                    { label: "Link and remove papers", hint: "Connect papers that cite each other, or take papers off the canvas.", onPick: startLineageEdit },
                    { label: "Group into clusters", hint: "Sort the board into named clusters, or move papers between them.", onPick: () => startTemplatedCommand("Group the papers on this canvas into clusters") },
                    { label: "Mention a paper", hint: "Type @ to point the agent at a specific paper.", onPick: startPaperMention },
                    { label: "Notes", hint: "Read, write, edit or connect notes on the canvas.", onPick: startNoteEdit },
                    { label: "Make an artifact", hint: "A chart, timeline, table or diagram of the canvas, with its sources.", onPick: () => startTemplatedCommand("Make an artifact that shows ") },
                    { label: "Colours", hint: "Ask about coloured papers, or colour them.", onPick: () => startTemplatedCommand("How do the papers coloured ") },
                    { label: "Name and describe the canvas", hint: "Give this canvas a name and a short description.", onPick: () => startTemplatedCommand("Name and describe this canvas") },
                  ]}
                />
              </div>
            </div>

            {/* Messages */}
            <div style={{ position: "relative", flex: 1, minHeight: 0 }}>
              <div
                ref={attachMessages}
                className="no-scrollbar"
                role="tabpanel"
                id={chatPanelId(panelId)}
                aria-labelledby={chatTabId(panelId, sessionKey)}
                style={{ height: "100%", overflowY: "auto", padding: "0.5rem 1rem 1rem", display: "flex", flexDirection: "column", gap: "1rem" }}>
              {messages.length === 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: "0.375rem", marginTop: "0.25rem" }}>
                  {loadingSuggestions ? (
                    [0, 1, 2].map((i) => (
                      <div key={i} style={{
                        height: "2.125rem",
                        borderRadius: "0.5rem",
                        background: "var(--bg-secondary)",
                        border: "0.0625rem solid var(--border)",
                        opacity: 0.5 + i * 0.15,
                      }} />
                    ))
                  ) : suggestions.map((hint) => (
                    <button
                      key={hint}
                      onClick={() => { setInput(hint); inputRef.current?.focus({ preventScroll: true }); }}
                      style={{
                        textAlign: "left",
                        background: "var(--bg-tertiary)",
                        borderRadius: "0.5625rem",
                        padding: "0.5625rem 0.75rem",
                        fontSize: "0.75rem",
                        color: "var(--text-secondary)",
                        fontFamily: "var(--font-sans), sans-serif",
                        cursor: "pointer",
                        transition: "border-color 0.15s, color 0.15s",
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.borderColor = "var(--border-hover)"; e.currentTarget.style.color = "var(--text-primary)"; e.currentTarget.style.background = "var(--bg-tertiary)"; }}
                      onMouseLeave={(e) => { e.currentTarget.style.borderColor = "var(--border)"; e.currentTarget.style.color = "var(--text-secondary)"; e.currentTarget.style.background = "var(--bg-secondary)"; }}
                    >
                      {hint}
                    </button>
                  ))}
                </div>
              )}

              <ChatCite container={messagesEl} onCite={citeSelection} />
              {messages.map((msg) => (
                <div id={`${panelId}-message-${msg.id}`} key={msg.id} style={{ display: "flex", flexDirection: "column", gap: "0.25rem", alignItems: msg.role === "user" ? "flex-end" : "flex-start" }}>
                  <div style={{
                    maxWidth: msg.role === "user" ? "88%" : "100%",
                    padding: msg.role === "user" ? "0.5rem 0.75rem" : 0,
                    borderRadius: "0.75rem",
                    background: msg.role === "user" ? "var(--bg-tertiary)" : "transparent",
                    color: "var(--text-primary)",
                    fontSize: "0.8125rem",
                    lineHeight: 1.6,
                    fontFamily: "var(--font-sans), sans-serif",
                  }}>
                    {msg.role === "assistant" ? (
                      <div data-cite="">
                        <MarkdownContent>{msg.text}</MarkdownContent>
                      </div>
                    ) : (
                      <UserMessage text={msg.text} mentionedPaperIds={msg.mentionedPaperIds} papers={papers} />
                    )}
                  </div>

                  {(msg.pending || (msg.toolEvents?.length ?? 0) > 0 || (msg.statusEvents?.length ?? 0) > 0) && (
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: "0.3125rem",
                        maxWidth: "88%",
                        padding: "0.125rem 0.25rem",
                      }}
                    >
                      {(msg.statusEvents ?? []).slice(-2).map((status, index) => (
                        <div key={`${msg.id}-status-${index}`} style={{ display: "flex", alignItems: "center", gap: "0.375rem", color: "var(--text-tertiary)", fontSize: "0.65625rem", fontFamily: "var(--font-mono), monospace" }}>
                          <span style={{ width: "0.35rem", height: "0.35rem", borderRadius: "50%", background: msg.pending ? "var(--accent)" : "var(--text-tertiary)", display: "inline-block" }} />
                          {status}
                        </div>
                      ))}
                      {(msg.toolEvents ?? []).map((tool) => (
                        <div key={`${msg.id}-${tool.name}`} style={{ display: "flex", alignItems: "center", gap: "0.375rem", color: "var(--text-secondary)", fontSize: "0.6875rem", fontFamily: "var(--font-sans), sans-serif" }}>
                          <span style={{ color: tool.status === "started" || tool.status === "processing" ? "var(--accent)" : tool.status === "error" ? "var(--danger, #b45309)" : "var(--text-tertiary)" }}>
                            {tool.status === "started" || tool.status === "processing" ? "↻" : tool.status === "error" ? "!" : "✓"}
                          </span>
                          {tool.label}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}

              {isThinking && (
                <div style={{ display: "flex", gap: "0.25rem", padding: "0.375rem 0.125rem", alignItems: "center" }}>
                  {[0, 1, 2].map((i) => (
                    <div
                      key={i}
                      className="sediment-typing-dot"
                      style={{ width: "0.3125rem", height: "0.3125rem", borderRadius: "50%", background: "var(--accent)", animationDelay: `${i * 0.2}s` }}
                    />
                  ))}
                </div>
              )}
              </div>
              <ConversationNavigator
                items={navigationItems}
                activeId={activeNavigationId ?? latestNavigationId}
                onActiveChange={setActiveNavigationId}
                onJump={jumpToMessage}
              />
            </div>

            {/* Input bar */}
            <div style={{ position: "relative", padding: "0.5rem 1rem 1rem", flexShrink: 0 }}>
              <AnimatePresence>
                {mentionOpen && mentionOptions.length > 0 && (
                  <m.div
                    initial={{ opacity: 0, y: 8, scale: 0.98 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: 8, scale: 0.98 }}
                    transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                    style={{
                      position: "absolute",
                      left: "1rem",
                      right: "1rem",
                      bottom: `calc(${inputHeight}px + 2.75rem)`,
                      zIndex: 4,
                      borderRadius: "0.375rem",
                      border: "0.0625rem solid var(--border)",
                      background: "var(--bg-primary)",
                      boxShadow: "0 0.5rem 1.5rem rgba(0,0,0,0.10)",
                      overflow: "hidden",
                    }}
                  >
                    {mentionOptions.map((paper, index) => (
                      <button
                        key={paper.openalexId}
                        type="button"
                        onMouseDown={(event) => {
                          event.preventDefault();
                          selectMention(paper);
                        }}
                        style={{
                          width: "100%",
                          display: "flex",
                          alignItems: "center",
                          gap: "0.625rem",
                          padding: "0.625rem 0.75rem",
                          border: "none",
                          borderTop: index === 0 ? "none" : "0.0625rem solid var(--border)",
                          background: "transparent",
                          color: "var(--text-primary)",
                          cursor: "pointer",
                          textAlign: "left",
                        }}
                        onMouseEnter={(event) => {
                          event.currentTarget.style.background = "var(--bg-secondary)";
                        }}
                        onMouseLeave={(event) => {
                          event.currentTarget.style.background = "transparent";
                        }}
                      >
                        <span
                          style={{
                            flexShrink: 0,
                            minWidth: "2.5rem",
                            color: "var(--accent)",
                            fontFamily: "var(--font-mono), monospace",
                            fontSize: "0.6875rem",
                          }}
                        >
                          {paper.year ?? "----"}
                        </span>
                        <span style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: "0.125rem" }}>
                          <span
                            style={{
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                              fontFamily: "var(--font-sans), sans-serif",
                              fontSize: "0.78125rem",
                              fontWeight: 600,
                            }}
                          >
                            {paper.title}
                          </span>
                          <span
                            style={{
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                              color: "var(--text-tertiary)",
                              fontFamily: "var(--font-mono), monospace",
                              fontSize: "0.625rem",
                            }}
                          >
                            {paper.openalexId}
                          </span>
                        </span>
                      </button>
                    ))}
                  </m.div>
                )}
              </AnimatePresence>
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void send();
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "flex-end",
                    gap: "0.5rem",
                    flexWrap: "nowrap",
                    background: "var(--bg-tertiary)",
                    borderRadius: "0.875rem",
                    padding: "0.75rem 0.75rem 0.75rem 0.875rem",
                  }}
                >
                  <textarea
                    ref={inputRef}
                    rows={1}
                    value={input}
                    onChange={(e) => {
                      const nextInput = e.target.value;
                      setInput(nextInput);
                      setMentionedPaperIds((current) => current.filter((id) => {
                        const paper = papers.find((item) => item.openalexId === id);
                        return paper ? nextInput.includes(`@${paper.title}`) : false;
                      }));
                      updateMentionSearch(nextInput, e.target.selectionStart);
                      resizeInput(e.currentTarget);
                    }}
                    onFocus={() => setInputFocused(true)}
                    onBlur={() => {
                      setInputFocused(false);
                      setMentionOpen(false);
                      setMentionQuery("");
                    }}
                    onClick={(e) => updateMentionSearch(input, e.currentTarget.selectionStart)}
                    onKeyUp={(e) => updateMentionSearch(input, e.currentTarget.selectionStart)}
                    onKeyDown={handleKey}
                    placeholder={papers.length === 0 ? "What are you working on?" : "Ask anything, @ to mention a paper"}
                    disabled={isThinking}
                    style={{
                      flex: 1,
                      height: `${inputHeight}px`,
                      minHeight: "1.5rem",
                      maxHeight: "8rem",
                      background: "none",
                      border: "none",
                      outline: "none",
                      color: "var(--text-primary)",
                      fontSize: "0.8125rem",
                      fontFamily: "var(--font-sans), sans-serif",
                      lineHeight: 1.5,
                      resize: "none",
                      overflowY: "hidden",
                      padding: 0,
                    }}
                  />
                  <button
                    type="submit"
                    aria-label="Send message"
                    disabled={isThinking || (!input.trim() && mentionedPaperIds.length === 0)}
                    style={{
                      background: "var(--accent)",
                      border: "none",
                      borderRadius: "0.375rem",
                      width: "1.75rem",
                      height: "1.75rem",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      cursor: input.trim() || mentionedPaperIds.length > 0 ? "pointer" : "default",
                      flexShrink: 0,
                      opacity: input.trim() || mentionedPaperIds.length > 0 ? 1 : 0,
                      transition: "opacity 0.15s",
                      pointerEvents: input.trim() || mentionedPaperIds.length > 0 ? "auto" : "none",
                    }}
                  >
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="var(--on-accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M14 8H2M8 2l6 6-6 6" />
                    </svg>
                  </button>
                </div>
              </form>
            </div>
          </m.div>
        )}
      </AnimatePresence>

    </div>
  );
}

function getActiveMention(value: string, cursor: number): { start: number; query: string } | null {
  const beforeCursor = value.slice(0, cursor);
  const atIndex = beforeCursor.lastIndexOf("@");
  if (atIndex < 0) return null;
  const charBeforeAt = atIndex > 0 ? beforeCursor[atIndex - 1] : " ";
  if (charBeforeAt && !/\s/.test(charBeforeAt)) return null;
  const query = beforeCursor.slice(atIndex + 1);
  if (/\s/.test(query)) return null;
  return { start: atIndex, query };
}

function restoredGlobalMetadata(toolUses: Record<string, unknown>[]): {
  highlightedPaperIds: string[];
  mentionedPaperIds: string[];
} {
  const responseMetadata = toolUses.find((item) => item.name === "global_response");
  const userMetadata = toolUses.find((item) => item.name === "global_user_message");
  const highlighted = Array.isArray(responseMetadata?.highlightedPaperIds)
    ? responseMetadata.highlightedPaperIds.filter((value): value is string => typeof value === "string")
    : [];
  const mentioned = Array.isArray(userMetadata?.mentionedPaperIds)
    ? userMetadata.mentionedPaperIds.filter((value): value is string => typeof value === "string")
    : [];
  return { highlightedPaperIds: highlighted, mentionedPaperIds: mentioned };
}

/** A sent message; a quote it starts with (from Cite) is shown set apart above the rest. */
function UserMessage({ text, mentionedPaperIds, papers }: {
  text: string;
  mentionedPaperIds: string[] | undefined;
  papers: { openalexId: string; title: string }[];
}) {
  const quoted = splitLeadingQuote(text);
  if (!quoted) return <span>{renderUserMessage(text, mentionedPaperIds, papers)}</span>;
  return (
    <>
      <span className="chat-quote">{quoted.quote}</span>
      {quoted.rest && <span>{renderUserMessage(quoted.rest, mentionedPaperIds, papers)}</span>}
    </>
  );
}

function renderUserMessage(
  text: string,
  mentionedPaperIds: string[] | undefined,
  papers: { openalexId: string; title: string }[],
): ReactNode {
  const paperByMention = new Map(
    (mentionedPaperIds ?? [])
      .map((id) => papers.find((paper) => paper.openalexId === id))
      .filter((paper): paper is { openalexId: string; title: string } => Boolean(paper))
      .map((paper) => [`@${paper.title}`, paper]),
  );
  if (paperByMention.size === 0) return text;

  const labels = [...paperByMention.keys()]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp);
  const parts = text.split(new RegExp(`(${labels.join("|")})`, "g"));
  return parts.map((part, index) => {
    const paper = paperByMention.get(part);
    if (!paper) return part;
    return (
      <span
        key={`${paper.openalexId}-${index}`}
        title={paper.title}
        style={{
          display: "inline-flex",
          alignItems: "center",
          maxWidth: "16rem",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          verticalAlign: "baseline",
          borderRadius: "999px",
          border: "0.0625rem solid color-mix(in srgb, white 46%, transparent)",
          background: "color-mix(in srgb, white 16%, transparent)",
          margin: "0 0.125rem",
          padding: "0.0625rem 0.4375rem",
          fontSize: "0.65625rem",
          lineHeight: 1.6,
          fontWeight: 600,
        }}
      >
        {part}
      </span>
    );
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globalToolLabel(name: string, status?: string, result?: Record<string, unknown>): string {
  if (name === "search_openalex_papers") {
    const count = typeof result?.paperCount === "number" ? result.paperCount : null;
    return count === null ? "Searching OpenAlex" : `Searched OpenAlex · ${count} candidates`;
  }
  if (name === "get_openalex_references") {
    const count = typeof result?.paperCount === "number" ? result.paperCount : null;
    return count === null ? "Reading references" : `Read references · ${count} papers`;
  }
  if (name === "get_openalex_citing_papers") {
    const count = typeof result?.paperCount === "number" ? result.paperCount : null;
    return count === null ? "Finding citing papers" : `Found ${count} citing papers`;
  }
  if (name === "update_canvas_papers") {
    const additions = typeof result?.addedPaperCount === "number" ? result.addedPaperCount : 0;
    const removals = Array.isArray(result?.removedPaperIds) ? result.removedPaperIds.length : 0;
    const links = typeof result?.edgeCount === "number" ? result.edgeCount : 0;
    if (status === "started") return "Updating canvas";
    const clustered = Array.isArray(result?.groups) ? result.groups.length : 0;
    if (additions || removals || links || clustered) {
      const parts = [
        additions ? `${additions} added` : "",
        removals ? `${removals} removed` : "",
        links ? `${links} linked` : "",
        clustered ? `${clustered} ${clustered === 1 ? "cluster" : "clusters"} set` : "",
      ].filter(Boolean);
      return `Canvas updated · ${parts.join(", ")}`;
    }
    return "No canvas change";
  }
  if (name === "update_timeline_node_colors") {
    const count = typeof result?.nodeColorCount === "number" ? result.nodeColorCount : null;
    return count === null ? "Coloring timeline nodes" : `Colored ${count} timeline node${count === 1 ? "" : "s"}`;
  }
  if (name === "read_timeline_node_colors") {
    const count = typeof result?.nodeColorCount === "number" ? result.nodeColorCount : null;
    return count === null ? "Reading timeline node colors" : `Read ${count} colored timeline node${count === 1 ? "" : "s"}`;
  }
  if (name === "read_timeline_notes") {
    const count = typeof result?.noteCount === "number" ? result.noteCount : null;
    return count === null ? "Reading canvas notes" : `Read ${count} canvas note${count === 1 ? "" : "s"}`;
  }
  if (name === "create_timeline_notes") {
    const count = typeof result?.createdNoteCount === "number" ? result.createdNoteCount : null;
    return count === null ? "Creating canvas notes" : `Created ${count} canvas note${count === 1 ? "" : "s"}`;
  }
  if (name === "update_timeline_notes") {
    const count = typeof result?.updatedNoteCount === "number" ? result.updatedNoteCount : null;
    return count === null ? "Updating canvas notes" : `Updated ${count} canvas note${count === 1 ? "" : "s"}`;
  }
  if (name === "create_canvas_artifact") {
    if (status === "started") return "Making an artifact";
    return status === "completed" ? "Added an artifact" : "Artifact not made";
  }
  if (name === "update_canvas_artifact") {
    if (status === "started") return "Updating the artifact";
    return status === "completed" ? "Updated the artifact" : "Artifact not changed";
  }
  if (name === "read_canvas_artifact") return status === "started" ? "Reading the artifact" : "Read the artifact";
  if (name === "check_paper_access") return status === "started" ? "Checking paper access" : "Checked paper access";
  if (name === "retrieve_paper_content") {
    if (status === "needs_confirmation") return "Complete paper access needs confirmation";
    if (status === "processing") return "Paper indexing is still in progress";
    return status === "started" ? "Accessing and indexing complete paper" : "Paper access finished";
  }
  if (name === "search_paper_content") {
    const count = typeof result?.matchCount === "number" ? result.matchCount : null;
    return count === null ? "Searching paper content" : `Searched paper content · ${count} matches`;
  }
  if (name === "web_search") return "Searched public sources";
  if (name === "update_canvas_details") {
    if (status === "started") return "Naming the canvas";
    return status === "skipped" ? "Left the canvas name as it was" : "Named and described the canvas";
  }
  return "Ran tool";
}
