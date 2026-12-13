import { upgradeLegacyTimelineNoteLayout } from "./note-layout";
import {
  applyTimelineGraphAction, applyTimelineLineageChanges, applyTimelineNodeColorChanges, applyTimelineNoteChanges,
} from "./timeline-actions";
import type {
  LineageChange, TimelineData, TimelineGraphAction, TimelineNodeColorChange, TimelineNoteChange,
} from "./types";

/**
 * Canvas edits as operations (Phase B). The same reducer the browser uses to apply an edit runs on the server in
 * the ops route, so the app, the in-app agent and MCP clients all change a canvas the same way, and every change is
 * logged with who made it.
 */
type Locked = { lockedOpenalexIds?: string[] };
/**
 * Papers are addressed by numeric node id, but those ids are handed out in order, so a paper someone else added
 * first can take the id this browser used. Ops therefore also carry the paper's openalexId (`paperRef` for the
 * paper the op acts on, `connectRef` for the one it links to), and every replay (server retry, browser rebase)
 * resolves the id from it. An op whose paper is gone does nothing.
 */
export type PaperRefs = { paperRef?: string; connectRef?: string };
/** `id` is given by the browser, for a later undo to refer to. */
export type CanvasOp = { id?: string } & (
  | (TimelineGraphAction & Locked & PaperRefs)
  | ({ type: "lineage_changes"; changes: LineageChange[] } & Locked)
  | { type: "note_changes"; changes: TimelineNoteChange[] }
  | { type: "node_color_changes"; changes: TimelineNodeColorChange[] }
  /** Undo, redo and the version history put back a whole earlier state. For a version, `restoredFrom`
   *  is its time. For undo and redo, `to` says which state it was, so items get back the authors they had: the id of
   *  the last op in it that changed authors, or "v:<version>" for the canvas as it was loaded. */
  | { type: "restore"; data: TimelineData; restoredFrom?: string; to?: string }
);
export type CanvasOpSource = "ui" | "agent" | "mcp";

export const MAX_OPS_PER_COMMIT = 200;
/** How many the backend takes once lineage operations are split up (`CommitCanvasOpsRequest.ops`). */
const MAX_LOGGED_OPS = 2000;
export const MAX_GRAPH_DESCRIPTION_LENGTH = 500;

// Boundary validation: ops arrive as JSON from the browser, so check every field the reducer reads.
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const optStr = (v: unknown) => v === undefined || isStr(v);
const optNodeId = (v: unknown) => v === undefined || v === null || isNum(v);
const strArr = (v: unknown) => Array.isArray(v) && v.every(isStr);
// Read by the database as a timestamp, so only the full ISO form.
const isTimestamp = (v: string) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?(Z|[+-]\d\d:\d\d)$/.test(v) && !Number.isNaN(Date.parse(v));
const arrOf = (v: unknown, item: (x: unknown) => boolean) => Array.isArray(v) && v.every(item);
const isNote = (v: unknown) => isObj(v) && isStr(v.id) && isNum(v.x) && isNum(v.y);
const isPaper = (v: unknown) => isObj(v) && isStr(v.openalexId);

function isTimelineData(v: unknown): v is TimelineData {
  if (!isObj(v) || !isObj(v.nodes) || !isObj(v.adjacency) || !isNum(v.lanes) || !isNum(v.rootId)) return false;
  if (!Object.values(v.nodes).every((n) => isObj(n) && isNum(n.id) && isNum(n.x) && isNum(n.y) && isPaper(n.paper))) return false;
  if (!Object.values(v.adjacency).every((c) => arrOf(c, isNum))) return false;
  if (v.notes !== undefined && !(isObj(v.notes) && Object.values(v.notes).every(isNote))) return false;
  if (v.noteEdges !== undefined && !arrOf(v.noteEdges, (e) => isObj(e) && isStr(e.noteId) && isNum(e.nodeId))) return false;
  return true;
}

const VALIDATORS: Record<CanvasOp["type"], (op: Obj) => boolean> = {
  highlight_node: (o) => isNum(o.nodeId) && (o.borderColor === null || isStr(o.borderColor)),
  delete_node: (o) => isNum(o.nodeId),
  move_node: (o) => isNum(o.nodeId) && isNum(o.x) && isNum(o.y),
  set_node_group: (o) => isNum(o.nodeId) && (o.group === null || isStr(o.group)),
  move_group: (o) => isStr(o.label) && isNum(o.dx) && isNum(o.dy),
  rename_group: (o) => isStr(o.from) && (o.to === null || isStr(o.to)),
  shift_canvas: (o) => isNum(o.dx) && isNum(o.dy),
  add_paper: (o) => isPaper(o.paper) && isNum(o.x) && isNum(o.y) && optNodeId(o.connectToNodeId),
  add_note: (o) => isNote(o.note) && optNodeId(o.connectToNodeId) && optStr(o.relation),
  add_notes: (o) => arrOf(o.notes, isNote) && optNodeId(o.connectToNodeId) && optStr(o.relation),
  update_note: (o) => isStr(o.noteId) && isObj(o.patch),
  delete_note: (o) => isStr(o.noteId),
  connect_note: (o) => isStr(o.noteId) && isNum(o.nodeId) && optStr(o.relation),
  disconnect_note: (o) => isStr(o.noteId) && isNum(o.nodeId),
  lineage_changes: (o) => arrOf(o.changes, (c) => isObj(c) && arrOf(c.addedPapers, isPaper) && strArr(c.removedPaperIds)
    && Array.isArray(c.edges) && (c.groups === undefined || Array.isArray(c.groups))),
  note_changes: (o) => arrOf(o.changes, (c) => isObj(c) && Array.isArray(c.createdNotes) && Array.isArray(c.updatedNotes)
    && strArr(c.deletedNoteIds) && Array.isArray(c.connections) && Array.isArray(c.disconnections)),
  node_color_changes: (o) => arrOf(o.changes, (c) => isObj(c) && isStr(c.paperId) && (c.borderColor === null || isStr(c.borderColor))),
  restore: (o) => isTimelineData(o.data) && (o.restoredFrom === undefined || (isStr(o.restoredFrom) && isTimestamp(o.restoredFrom)))
    && optStr(o.to),
};

/** Checks the op's type and every field the reducer relies on. The reducer ignores ops that point at missing items. */
export function isCanvasOp(value: unknown): value is CanvasOp {
  if (!isObj(value) || !isStr(value.type) || !Object.hasOwn(VALIDATORS, value.type)) return false;
  if (!optStr(value.id) || !optStr(value.paperRef) || !optStr(value.connectRef)) return false;
  if (value.lockedOpenalexIds !== undefined && !strArr(value.lockedOpenalexIds)) return false;
  return VALIDATORS[value.type as CanvasOp["type"]](value);
}

const ITEM_OPS = new Set<CanvasOp["type"]>([
  "add_paper", "add_note", "add_notes", "lineage_changes", "note_changes", "delete_node", "delete_note", "restore",
]);
/** Whether the op can change who an item is credited to: adding, removing or rewriting, not moving or recolouring. */
export const changesAuthors = (op: CanvasOp) => ITEM_OPS.has(op.type) || (op.type === "update_note" && op.patch.text !== undefined);

const openalexOf = (data: TimelineData, nodeId: number | null | undefined) =>
  nodeId == null ? undefined : data.nodes[nodeId]?.paper.openalexId;
const nodeIdOf = (data: TimelineData, openalexId: string) =>
  Object.values(data.nodes).find((node) => node.paper.openalexId === openalexId)?.id;

/** Adds the paper references for `op` as `data` stands now (the state the user acted on). */
export function withPaperRefs(data: TimelineData, op: CanvasOp): CanvasOp {
  if ("nodeId" in op) {
    const paperRef = openalexOf(data, op.nodeId);
    if (paperRef) op = { ...op, paperRef };
  }
  if ("connectToNodeId" in op) {
    const connectRef = openalexOf(data, op.connectToNodeId);
    if (connectRef) op = { ...op, connectRef };
  }
  return op;
}

/** Re-points `op` at the current ids of the papers it references; null when one of them is no longer there. */
function resolvePaperRefs(data: TimelineData, op: CanvasOp): CanvasOp | null {
  if ("nodeId" in op && "paperRef" in op && op.paperRef) {
    const nodeId = nodeIdOf(data, op.paperRef);
    if (nodeId === undefined) return null;
    if (nodeId !== op.nodeId) op = { ...op, nodeId };
  }
  if ("connectToNodeId" in op && "connectRef" in op && op.connectRef) {
    const connectToNodeId = nodeIdOf(data, op.connectRef) ?? null;
    if (connectToNodeId !== op.connectToNodeId) op = { ...op, connectToNodeId };
  }
  return op;
}

export function applyCanvasOp(data: TimelineData, input: CanvasOp): TimelineData {
  const op = resolvePaperRefs(data, input);
  if (!op) return data;
  const options = { lockedOpenalexIds: "lockedOpenalexIds" in op ? op.lockedOpenalexIds : undefined };
  switch (op.type) {
    case "lineage_changes": return applyTimelineLineageChanges(data, op.changes, options);
    case "note_changes": return applyTimelineNoteChanges(data, op.changes);
    case "node_color_changes": return applyTimelineNodeColorChanges(data, op.changes);
    case "restore": return op.data;
    default: return applyTimelineGraphAction(data, op, options);
  }
}

export function applyCanvasOps(data: TimelineData, ops: CanvasOp[]): TimelineData {
  return ops.reduce(applyCanvasOp, data);
}

const bareId = (openalexId: string) => openalexId.slice(openalexId.lastIndexOf("/") + 1).toUpperCase();

type LineageOp = Extract<CanvasOp, { type: "lineage_changes" }>;

/** One operation per change, so the log keeps their order: a paper removed and then added again is new. */
function effectiveLineage(data: TimelineData, op: LineageOp): LineageOp[] {
  let current = data;
  return op.changes.map((change) => {
    // A change removes first and adds after, so look at what its removals alone leave.
    const removed = applyCanvasOp(current, { ...op, changes: [{ ...change, addedPapers: [], edges: [], groups: undefined }] });
    const left = new Set(Object.values(removed.nodes).map((node) => bareId(node.paper.openalexId)));
    const single = { ...op, changes: [{ ...change, removedPaperIds: change.removedPaperIds.filter((id) => !left.has(bareId(id))) }] };
    current = applyCanvasOp(current, single);
    return single;
  });
}

/**
 * Applies `ops` and returns them as they took effect, for the log: without the ones that did nothing, and without
 * removals the canvas refused (its root and locked papers stay), so nobody is logged as removing what is still there.
 */
export function applyAndTrimCanvasOps(data: TimelineData, ops: CanvasOp[]): { data: TimelineData; ops: CanvasOp[] } {
  const effective: CanvasOp[] = [];
  let current = data;
  for (const [index, op] of ops.entries()) {
    const next = applyCanvasOp(current, op);
    if (next === current) continue;
    const before = current;
    current = next;
    if (op.type === "lineage_changes") {
      const split = effectiveLineage(before, op);
      // Too many to log one by one, with room for the rest: keep them together rather than have the save refused.
      const fits = effective.length + split.length + (ops.length - index - 1) <= MAX_LOGGED_OPS;
      if (fits) effective.push(...split);
      else effective.push({ ...op, changes: split.flatMap((single) => single.changes) });
    } else effective.push(op);
  }
  return { data: current, ops: effective };
}

/** What a canvas looks like once loaded: older saves get their notes re-laid out, in the browser and server alike. */
export const loadCanvasData = upgradeLegacyTimelineNoteLayout;
