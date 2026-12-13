export interface GraphPaper {
  openalexId: string;
  title: string;
  year: number | null;
  summary: string;
  detail?: string;
  authors?: string[];
  doi?: string | null;
  oaUrl?: string | null;
  isOa?: boolean;
  oaStatus?: string | null;
  hasFulltext?: boolean;
  hasContentPdf?: boolean;
  hasContentTei?: boolean;
  oaLicense?: string | null;
  concepts?: string[];
  type?: string | null;
  citedByCount?: number;
  referencesCount?: number;
}

export interface GraphEdge {
  parentOpenalexId: string;
  childOpenalexId: string;
  relation: "influenced" | "inferred";
}

export type NodeBorderColor = "accent" | "blue" | "green" | "purple" | "amber" | "rose";

export interface TimelineNodeAnnotation {
  borderColor?: NodeBorderColor;
}

export interface TimelineNodeColorChange {
  paperId: string;
  borderColor: NodeBorderColor | null;
}

export type TimelineNoteRelation = "about" | "question" | "insight" | "todo" | "contradiction";
export type TimelineNoteKind = "field_note" | "question" | "insight" | "todo" | "contradiction" | "special_note";

export type SpecialNoteFileType = "pdf" | "image" | "spreadsheet";

export interface SpecialNoteFile {
  id: string;
  filename: string;
  mediaType: string;
  fileType: SpecialNoteFileType;
  sizeBytes: number;
  createdAt: string;
}

export interface SpecialNoteFileListResponse {
  items: SpecialNoteFile[];
  usedBytes: number;
  limitBytes: number;
}

export interface TimelineNote {
  id: string;
  kind?: TimelineNoteKind;
  text: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
  /** The researcher dragged the height; otherwise a text note is as tall as its text. */
  fixedHeight?: boolean;
  color?: "paper" | "amber" | "blue" | "green" | "rose";
  specialNote?: SpecialNoteFile;
  createdAt?: string;
  updatedAt?: string;
}

export interface TimelineNoteEdge {
  noteId: string;
  nodeId: number;
  relation?: TimelineNoteRelation;
}

export type TimelineNoteSummary = Pick<TimelineNote, "id" | "text" | "kind" | "color">;

export interface TimelineNoteConnection {
  noteId: string;
  paperId: string;
  relation?: TimelineNoteRelation;
}

export interface TraceSummary {
  traceMode: "standard" | "deep";
  rationale: string;
  steps: string[];
}

export interface TraceSourcePaper {
  openalexId: string;
  title: string;
  year?: number | null;
  authors: string[];
}

export interface TraceSearchEvidence {
  query: string;
  papers: TraceSourcePaper[];
}

export interface TraceReferenceEvidence {
  paperId: string;
  paperTitle: string;
  kind: "references" | "related";
  papers: TraceSourcePaper[];
}

export interface TraceEvidence {
  searches: TraceSearchEvidence[];
  referenceLookups: TraceReferenceEvidence[];
}

export interface TimelineNoteDisconnection {
  noteId: string;
  paperId: string;
}

export interface TimelineNoteContext {
  notes: TimelineNoteSummary[];
  connections: TimelineNoteConnection[];
}

export interface TimelineNoteChange {
  createdNotes: TimelineNoteSummary[];
  updatedNotes: Array<{
    noteId: string;
    patch: Partial<Pick<TimelineNote, "text" | "kind" | "color">>;
  }>;
  deletedNoteIds: string[];
  connections: TimelineNoteConnection[];
  disconnections: TimelineNoteDisconnection[];
  skipped?: Array<{ noteId: string; reason: string }>;
}

export type TimelineGraphAction =
  | {
      type: "highlight_node";
      nodeId: number;
      borderColor: NodeBorderColor | null;
    }
  | {
      type: "delete_node";
      nodeId: number;
    }
  | {
      /** The user dragged a paper card to a new spot. */
      type: "move_node";
      nodeId: number;
      x: number;
      y: number;
    }
  | {
      /** Put a paper in a cluster, creating the cluster if the name is new; null takes it out. */
      type: "set_node_group";
      nodeId: number;
      group: string | null;
    }
  | {
      /** Drag a whole cluster: every paper in it moves by the same amount. */
      type: "move_group";
      label: string;
      dx: number;
      dy: number;
    }
  | {
      /** Rename a cluster, merging into one that already has the new name; null dissolves it. */
      type: "rename_group";
      from: string;
      to: string | null;
    }
  | {
      /** Slide everything by the same amount, to keep the board's content in positive coordinates. */
      type: "shift_canvas";
      dx: number;
      dy: number;
    }
  | {
      /** A paper the user picked by hand. It may stand alone or link to one existing paper. */
      type: "add_paper";
      paper: GraphPaper;
      /** Where to drop it (canvas coordinates) when it is not linked to anything. */
      x: number;
      y: number;
      connectToNodeId?: number | null;
    }
  | {
      type: "add_note";
      note: TimelineNote;
      connectToNodeId?: number | null;
      relation?: TimelineNoteRelation;
    }
  | {
      type: "add_notes";
      notes: TimelineNote[];
      connectToNodeId?: number | null;
      relation?: TimelineNoteRelation;
    }
  | {
      type: "update_note";
      noteId: string;
      patch: Partial<Omit<TimelineNote, "id">>;
    }
  | {
      type: "delete_note";
      noteId: string;
    }
  | {
      type: "connect_note";
      noteId: string;
      nodeId: number;
      relation?: TimelineNoteRelation;
    }
  | {
      type: "disconnect_note";
      noteId: string;
      nodeId: number;
    };

export interface ChatSuggestion {
  topic: string;
  query: string;
  nodeCount: number;
}

export interface PaperChatResponse {
  text: string;
  suggestion?: ChatSuggestion | null;
  sessionId?: string | null;
  toolUses?: Record<string, unknown>[];
  citations?: Record<string, unknown>[];
}

export type PaperChatStreamEvent =
  | { type: "message_started"; paperId?: string }
  | { type: "status"; message: string }
  | { type: "tool_started"; name: string; input?: Record<string, unknown> }
  | { type: "tool_completed"; name: string; status?: string; result?: Record<string, unknown> }
  | { type: "text_delta"; text: string }
  | { type: "citations"; citations: Record<string, unknown>[] }
  | { type: "message_completed"; response: PaperChatResponse }
  | { type: "error"; detail: string; statusCode?: number };

export interface GlobalChatResponse {
  text: string;
  highlightedPaperIds: string[];
  suggestion: ChatSuggestion | null;
  sessionId?: string | null;
  toolUses?: Record<string, unknown>[];
  citations?: Record<string, unknown>[];
  lineageChanges?: LineageChange[];
  noteChanges?: TimelineNoteChange[];
  nodeColorChanges?: TimelineNodeColorChange[];
  canvasDetails?: CanvasDetailsChange | null;
  costMicroUsd?: number;
  stoppedBy?: "budget" | "iterations" | null;
}

export interface PaperGroupAssignment {
  label: string;
  paperIds: string[];
}

export interface LineageChange {
  addedPapers: GraphPaper[];
  removedPaperIds: string[];
  edges: GraphEdge[];
  /** Cluster names for papers on the canvas after this change. */
  groups?: PaperGroupAssignment[];
  skipped?: { paperId: string; reason: string }[];
}

/** A canvas name and/or description chosen by the agent. */
export interface CanvasDetailsChange {
  title?: string;
  description?: string;
}

/** The canvas's name and description as the agent sees them, and who last set each. */
export interface CanvasDetails {
  title: string;
  description: string;
  titleSetBy: "user" | "agent" | null;
  descriptionSetBy: "user" | "agent" | null;
}

export type GlobalChatStreamEvent =
  | { type: "message_started" }
  | { type: "canvas_change"; lineageChange: LineageChange }
  | { type: "canvas_details"; details: CanvasDetailsChange }
  | { type: "status"; message: string }
  | { type: "tool_started"; name: string; input?: Record<string, unknown> }
  | { type: "tool_completed"; name: string; status?: string; result?: Record<string, unknown> }
  | { type: "text_delta"; text: string }
  | { type: "citations"; citations: Record<string, unknown>[] }
  | { type: "message_completed"; response: GlobalChatResponse }
  | { type: "error"; detail: string; statusCode?: number };

export interface PersistentChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  toolUses: Record<string, unknown>[];
  citations: Record<string, unknown>[];
  sequenceNumber: number;
  createdAt: string;
}

export interface PersistentChatSession {
  sessionId: string;
  scope: "paper" | "graph";
  paperOpenalexId?: string | null;
  summary?: string | null;
  messages: PersistentChatMessage[];
}

export interface Paper {
  id: number;
  openalexId: string;
  title: string;
  year: number;
  summary: string;
  detail?: string;
  authors?: string[];
  doi?: string | null;
  oaUrl?: string | null;
  isOa?: boolean;
  oaStatus?: string | null;
  hasFulltext?: boolean;
  hasContentPdf?: boolean;
  hasContentTei?: boolean;
  oaLicense?: string | null;
  concepts?: string[];
  type?: string | null;
  arxivId?: string;
  citedByCount?: number;
  referencesCount?: number;
}

export interface TimelineNode {
  id: number;
  paper: Paper;
  x: number;
  y: number;
  lane: number;
  parentId: number | null;
  expanded: boolean;
  generation: number;
  annotation?: TimelineNodeAnnotation;
  /** Name of the cluster this paper belongs to. Papers sharing a name sit in one labelled region. */
  group?: string;
}

export interface TimelineData {
  nodes: Record<number, TimelineNode>;
  adjacency: Record<number, number[]>;
  edgeRelations?: Record<string, GraphEdge["relation"]>;
  notes?: Record<string, TimelineNote>;
  noteEdges?: TimelineNoteEdge[];
  lanes: number;
  rootId: number;
  expansions: Expansion[];
  /** Which card size and spacing the stored positions were laid out with. */
  layoutVersion?: number;
  /** How far everything has been slid in all to keep the board clear of its origin. Tells sliding from moving. */
  boardShift?: { x: number; y: number };
  traceSummary?: TraceSummary;
  traceEvidence?: TraceEvidence;
}

export interface PaperAccessResponse {
  openalexId: string;
  accessStatus: "available" | "unavailable" | "failed";
  ingestionStatus: "ready" | "not_cached" | "processing" | "failed";
  sourceType: "openalex_tei" | "openalex_pdf" | "unpaywall_pdf" | null;
  license: string | null;
  requiresConfirmation: boolean;
  message: string;
}

export interface PaperContentChunk {
  chunkIndex: number;
  content: string;
  section: string | null;
  sectionType: string | null;
  pageStart: number | null;
  pageEnd: number | null;
}

export interface PaperContentResponse {
  openalexId: string;
  documentId: string;
  title: string;
  sourceType: string;
  sourceUrl: string | null;
  chunks: PaperContentChunk[];
  truncated: boolean;
}

export interface Expansion {
  sourceNodeId: number;
  query: string;
  lane: number;
}

export interface SavedGraphMetadata {
  title: string;
  /** What the canvas is for, written by its owner or the agent. */
  description?: string;
  /** Who last set the title and description; missing means the automatic default. */
  titleSetBy?: "user" | "agent" | null;
  descriptionSetBy?: "user" | "agent" | null;
  nodeCount: number;
  lastOpenedAt?: string | null;
  appVersion: string;
}

export interface SavedGraph {
  id: string;
  userId: string;
  query: string;
  data: TimelineData;
  metadata: SavedGraphMetadata;
  seedPaperId?: string | null;
  isPublic: boolean;
  shareId?: string | null;
  createdAt: string;
  updatedAt: string;
  /** Counts changes to `data`; canvas operations are committed against it. */
  version?: number;
}

/** Who added a paper or note: a person in the app, the in-app agent, or a connected MCP app acting for a person. */
export interface CanvasAuthor {
  via: "ui" | "agent" | "mcp";
  isYou: boolean;
  name?: string | null;
  avatar?: string | null;
  app?: string | null;
  isClaude?: boolean;
}

/** Everyone who worked on each item, first to last. Keyed "paper:<openalexId>" or "note:<id>". */
export type CanvasAuthors = Record<string, CanvasAuthor[]>;

/** One stretch of work on a canvas by one author; null for what was there before its history began. */
export interface CanvasVersion {
  id: number;
  /** The canvas version it holds; goes up while its author keeps working. */
  version: number;
  startedAt: string;
  endedAt: string;
  /** The time of the version this one put back. */
  restoredFrom?: string | null;
  author: CanvasAuthor | null;
}

export interface SavedGraphListItem {
  id: string;
  query: string;
  seedPaperId?: string | null;
  metadata: SavedGraphMetadata;
  createdAt: string;
  updatedAt: string;
}

export interface SavedGraphListResponse {
  items: SavedGraphListItem[];
  nextOffset?: number | null;
  hasMore: boolean;
}
