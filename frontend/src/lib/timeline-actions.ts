import { ARTIFACT_DEFAULT_HEIGHT, ARTIFACT_DEFAULT_WIDTH, cleanArtifact } from "./artifact";
import { GraphEdge, GraphPaper, LineageChange, NodeBorderColor, TimelineData, TimelineGraphAction, TimelineNode, TimelineNodeColorChange, TimelineNote, TimelineNoteChange } from "./types";
import { GAP_X, LANE_HEIGHT, MAX_CANVAS_PAPERS, NODE_DIMENSIONS, PADDING_X, PADDING_Y } from "./layout-constants";
import { estimateTimelineNoteDimensions, layoutTimelineNotes } from "./note-layout";
import { computeGroupRegions, groupKey, regionAt, regionFrame } from "./groups";

interface TimelineGraphActionOptions {
  lockedOpenalexIds?: string[];
}

export function applyTimelineGraphAction(
  data: TimelineData,
  action: TimelineGraphAction,
  options: TimelineGraphActionOptions = {},
): TimelineData {
  if (action.type === "highlight_node") {
    return applyNodeHighlight(data, action.nodeId, action.borderColor);
  }
  if (action.type === "delete_node") {
    return applyNodeDeletion(data, action.nodeId, options);
  }
  if (action.type === "add_paper") {
    return applyPaperAddition(data, action);
  }
  if (action.type === "move_node") {
    const node = data.nodes[action.nodeId];
    if (!node || (node.x === action.x && node.y === action.y)) return data;
    return { ...data, nodes: { ...data.nodes, [node.id]: { ...node, x: action.x, y: action.y } } };
  }
  if (action.type === "set_node_group") {
    const node = data.nodes[action.nodeId];
    const group = cleanGroupLabel(action.group);
    if (!node || (node.group ?? null) === group) return data;
    const updated = { ...node };
    if (group) updated.group = group;
    else delete updated.group;
    const nodes = { ...data.nodes, [node.id]: updated };
    const notes = Object.values(data.notes ?? {});
    // A frame should hold exactly its cluster: bring a joining paper in, and move a leaving one out.
    // Leave the old frame first (not for a change of letter case, which is the same cluster), then join.
    if (node.group && !sameGroup(node.group, group ?? undefined)) seatOutsideGroup(nodes, notes, node.id, node.group);
    if (group) seatInsideGroup(nodes, notes, node.id);
    return { ...data, nodes };
  }
  if (action.type === "move_group") {
    if (!action.dx && !action.dy) return data;
    let changed = false;
    const nodes = Object.fromEntries(Object.entries(data.nodes).map(([id, node]) => {
      if (!sameGroup(node.group, action.label)) return [Number(id), node];
      changed = true;
      return [Number(id), { ...node, x: node.x + action.dx, y: node.y + action.dy }];
    }));
    return changed ? { ...data, nodes } : data;
  }
  if (action.type === "rename_group") {
    const to = cleanGroupLabel(action.to);
    // Reuse the spelling of a cluster that already carries the new name, so the two merge.
    const existing = to
      ? Object.values(data.nodes).find((node) => !sameGroup(node.group, action.from) && sameGroup(node.group, to))?.group
      : undefined;
    let changed = false;
    const nodes = Object.fromEntries(Object.entries(data.nodes).map(([id, node]) => {
      if (!sameGroup(node.group, action.from)) return [Number(id), node];
      changed = true;
      const updated = { ...node };
      if (to) updated.group = existing ?? to;
      else delete updated.group;
      return [Number(id), updated];
    }));
    return changed ? { ...data, nodes } : data;
  }
  if (action.type === "shift_canvas") {
    if (!action.dx && !action.dy) return data;
    return {
      ...data,
      boardShift: { x: (data.boardShift?.x ?? 0) + action.dx, y: (data.boardShift?.y ?? 0) + action.dy },
      nodes: Object.fromEntries(Object.entries(data.nodes).map(([id, node]) => [
        Number(id),
        { ...node, x: node.x + action.dx, y: node.y + action.dy },
      ])),
      notes: Object.fromEntries(Object.entries(data.notes ?? {}).map(([id, note]) => [
        id,
        { ...note, x: note.x + action.dx, y: note.y + action.dy },
      ])),
    };
  }
  if (action.type === "add_note") {
    const next = applyNoteAddition(data, action);
    return next === data ? data : layoutTimelineNotes(next, [action.note.id]);
  }
  if (action.type === "add_notes") {
    const next = action.notes.reduce<TimelineData>(
      (current, note) => applyNoteAddition(current, { ...action, type: "add_note", note }),
      data,
    );
    return next === data ? data : layoutTimelineNotes(next, action.notes.map((note) => note.id));
  }
  if (action.type === "update_note") {
    return applyNoteUpdate(data, action.noteId, action.patch);
  }
  if (action.type === "delete_note") {
    return applyNoteDeletion(data, action.noteId);
  }
  if (action.type === "connect_note") {
    return applyNoteConnection(data, action.noteId, action.nodeId, action.relation);
  }
  if (action.type === "disconnect_note") {
    return applyNoteDisconnection(data, action.noteId, action.nodeId);
  }
  return data;
}

export function applyTimelineLineageChanges(
  data: TimelineData,
  changes: LineageChange[],
  options: TimelineGraphActionOptions = {},
): TimelineData {
  return changes.reduce(
    (current, change) => applyTimelineLineageChange(current, change, options),
    data,
  );
}

export function applyTimelineNoteChanges(data: TimelineData, changes: TimelineNoteChange[]): TimelineData {
  return changes.reduce(
    (current, change) => applyTimelineNoteChange(current, change),
    data,
  );
}

export function applyTimelineNodeColorChanges(data: TimelineData, changes: TimelineNodeColorChange[]): TimelineData {
  return changes.reduce((current, change) => {
    const normalizedPaperId = normalizeOpenalexId(change.paperId);
    const node = Object.values(current.nodes).find(
      (candidate) => normalizeOpenalexId(candidate.paper.openalexId) === normalizedPaperId,
    );
    return node ? applyNodeHighlight(current, node.id, change.borderColor) : current;
  }, data);
}

function normalizeOpenalexId(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  return (trimmed.includes("/") ? trimmed.replace(/\/+$/, "").split("/").pop() ?? trimmed : trimmed).toUpperCase();
}

function isUsableGraphPaper(paper: GraphPaper | undefined | null): paper is GraphPaper {
  return Boolean(
    paper
    && typeof paper.openalexId === "string"
    && paper.openalexId.trim()
    && typeof paper.title === "string"
    && paper.title.trim(),
  );
}

function isUsableGraphEdge(edge: GraphEdge | undefined | null): edge is GraphEdge {
  return Boolean(
    edge
    && typeof edge.parentOpenalexId === "string"
    && typeof edge.childOpenalexId === "string"
    && (edge.relation === "influenced" || edge.relation === "inferred"),
  );
}

function graphPaperToTimelinePaper(paper: GraphPaper, id: number): TimelineNode["paper"] {
  return {
    id,
    openalexId: paper.openalexId,
    title: paper.title,
    year: paper.year ?? 0,
    summary: paper.summary ?? "",
    detail: paper.detail,
    authors: paper.authors ?? [],
    doi: paper.doi,
    oaUrl: paper.oaUrl,
    isOa: paper.isOa,
    oaStatus: paper.oaStatus,
    hasFulltext: paper.hasFulltext,
    hasContentPdf: paper.hasContentPdf,
    hasContentTei: paper.hasContentTei,
    oaLicense: paper.oaLicense,
    concepts: paper.concepts ?? [],
    type: paper.type,
    citedByCount: paper.citedByCount,
    referencesCount: paper.referencesCount,
  };
}

function cloneNodes(nodes: Record<number, TimelineNode>): Record<number, TimelineNode> {
  return Object.fromEntries(
    Object.entries(nodes).map(([id, node]) => [Number(id), {
      ...node,
      paper: { ...node.paper, authors: [...(node.paper.authors ?? [])] },
    }]),
  );
}

function cloneAdjacency(adjacency: Record<number, number[]>): Record<number, number[]> {
  return Object.fromEntries(
    Object.entries(adjacency).map(([id, children]) => [Number(id), [...children]]),
  );
}

function nextNumericId(nodes: Record<number, TimelineNode>): number {
  return Math.max(0, ...Object.keys(nodes).map(Number)) + 1;
}

function wouldCreateCycle(adjacency: Record<number, number[]>, parentId: number, childId: number): boolean {
  const queue = [childId];
  const visited = new Set<number>();
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current === parentId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    queue.push(...(adjacency[current] ?? []));
  }
  return false;
}

function strongerRelation(
  current: GraphEdge["relation"] | undefined,
  incoming: GraphEdge["relation"],
): GraphEdge["relation"] {
  return current === "influenced" || incoming === "influenced" ? "influenced" : "inferred";
}

function applyTimelineLineageChange(
  data: TimelineData,
  change: LineageChange,
  options: TimelineGraphActionOptions,
): TimelineData {
  let next = data;
  const removalIds = new Set(
    (change.removedPaperIds ?? [])
      .map(normalizeOpenalexId)
      .filter(Boolean),
  );
  for (const node of Object.values(next.nodes)) {
    if (removalIds.has(normalizeOpenalexId(node.paper.openalexId))) {
      next = applyNodeDeletion(next, node.id, options);
    }
  }

  const additions = (change.addedPapers ?? []).filter(isUsableGraphPaper);
  const edges = (change.edges ?? []).filter(isUsableGraphEdge);
  if (additions.length === 0 && edges.length === 0 && !change.groups?.length) return next;

  const nodes = cloneNodes(next.nodes);
  const adjacency = cloneAdjacency(next.adjacency);
  const edgeRelations = { ...(next.edgeRelations ?? {}) };
  const numericIdByOpenalexId = new Map(
    Object.values(nodes).map((node) => [normalizeOpenalexId(node.paper.openalexId), node.id]),
  );
  const addedNodeIds: number[] = [];
  let nextLane = Math.max(next.lanes, ...Object.values(nodes).map((node) => node.lane + 1), 0);

  for (const paper of additions) {
    const normalizedId = normalizeOpenalexId(paper.openalexId);
    if (!normalizedId || numericIdByOpenalexId.has(normalizedId)) continue;
    // Never past the cap, counted against the canvas as it is now (the user may have added papers meanwhile).
    if (Object.keys(nodes).length >= MAX_CANVAS_PAPERS) break;
    const nodeId = nextNumericId(nodes);
    const node: TimelineNode = {
      id: nodeId,
      paper: graphPaperToTimelinePaper(paper, nodeId),
      x: PADDING_X,
      y: PADDING_Y + nextLane * LANE_HEIGHT,
      lane: nextLane,
      parentId: null,
      expanded: false,
      generation: 0,
    };
    nodes[nodeId] = node;
    adjacency[nodeId] = [];
    numericIdByOpenalexId.set(normalizedId, nodeId);
    addedNodeIds.push(nodeId);
    nextLane += 1;
  }

  for (const edge of edges) {
    const parentId = numericIdByOpenalexId.get(normalizeOpenalexId(edge.parentOpenalexId));
    const childId = numericIdByOpenalexId.get(normalizeOpenalexId(edge.childOpenalexId));
    if (!parentId || !childId || parentId === childId || wouldCreateCycle(adjacency, parentId, childId)) continue;
    const children = adjacency[parentId] ?? [];
    if (!children.includes(childId)) {
      adjacency[parentId] = [...children, childId];
    }
    edgeRelations[edgeKey(parentId, childId)] = strongerRelation(edgeRelations[edgeKey(parentId, childId)], edge.relation);
  }

  // Cluster names: applied to papers already on the canvas as well as the new ones.
  const regroupedNodeIds: number[] = [];
  for (const group of change.groups ?? []) {
    const label = typeof group?.label === "string" ? group.label.trim().slice(0, 48) : "";
    if (!label || !Array.isArray(group.paperIds)) continue;
    for (const paperId of group.paperIds) {
      const nodeId = numericIdByOpenalexId.get(normalizeOpenalexId(paperId));
      if (!nodeId || !nodes[nodeId] || sameGroup(nodes[nodeId].group, label)) continue;
      nodes[nodeId] = { ...nodes[nodeId], group: label };
      if (!addedNodeIds.includes(nodeId)) regroupedNodeIds.push(nodeId);
    }
  }

  placeAddedNodes(nodes, adjacency, addedNodeIds, Object.values(next.notes ?? {}));
  // Papers that were already on the board move into the frame of the cluster they just joined.
  const pendingIds = new Set(addedNodeIds);
  for (const nodeId of regroupedNodeIds) {
    seatInsideGroup(nodes, Object.values(next.notes ?? {}), nodeId, pendingIds);
  }

  return {
    ...next,
    nodes,
    adjacency,
    edgeRelations,
    lanes: Math.max(next.lanes, nextLane),
  };
}

const REGION_GAP_X = 200;
const CARD_CLEARANCE = 24;

interface Box { x: number; y: number; width: number; height: number }

/**
 * The first free spot at or below (x, y) for a card: clear of every other card and note, and outside
 * the frame of any cluster the card does not belong to.
 */
function findFreeY(
  others: TimelineNode[],
  notes: TimelineNote[],
  group: string | undefined,
  x: number,
  y: number,
): number {
  const { width, height } = NODE_DIMENSIONS;
  const boxes: Box[] = [
    ...others.map((node) => ({ x: node.x, y: node.y, width, height })),
    ...notes.map((note) => ({ x: note.x, y: note.y, width: note.width ?? 260, height: note.height ?? 160 })),
  ];
  const frames = computeGroupRegions(others)
    .filter((region) => region.key !== groupKey(group))
    .map(regionFrame);
  const blocked = (cy: number) => boxes.some((box) => (
    x < box.x + box.width + CARD_CLEARANCE && x + width + CARD_CLEARANCE > box.x
    && cy < box.y + box.height + CARD_CLEARANCE && cy + height + CARD_CLEARANCE > box.y
  )) || frames.some((frame) => (
    x < frame.x + frame.width && x + width > frame.x && cy < frame.y + frame.height && cy + height > frame.y
  ));
  let freeY = y;
  for (let attempt = 0; attempt < 400 && blocked(freeY); attempt += 1) freeY += LANE_HEIGHT / 2;
  return freeY;
}

/** Move a paper under the rest of its cluster, unless it already sits inside that cluster's frame. */
function seatInsideGroup(
  nodes: Record<number, TimelineNode>,
  notes: TimelineNote[],
  nodeId: number,
  ignoreNodeIds: Set<number> = new Set(),
): void {
  const node = nodes[nodeId];
  // Papers just added this change do not define the cluster's frame yet, but they still take up room.
  const others = Object.values(nodes).filter((other) => other.id !== nodeId);
  const mates = others.filter((other) => !ignoreNodeIds.has(other.id) && sameGroup(other.group, node.group));
  const [region] = computeGroupRegions(mates);
  if (!region || regionAt([region], node)?.key === region.key) return;
  const x = region.minX;
  const y = findFreeY(others, notes, node.group, x, region.maxY + LANE_HEIGHT - NODE_DIMENSIONS.height);
  nodes[nodeId] = { ...node, x, y };
}

/** Move a paper that left a cluster out of that cluster's frame, to its right. */
function seatOutsideGroup(
  nodes: Record<number, TimelineNode>,
  notes: TimelineNote[],
  nodeId: number,
  formerGroup: string,
): void {
  const node = nodes[nodeId];
  const others = Object.values(nodes).filter((other) => other.id !== nodeId);
  const [region] = computeGroupRegions(others.filter((other) => sameGroup(other.group, formerGroup)));
  if (!region || !regionAt([region], node)) return;
  const frame = regionFrame(region);
  const x = frame.x + frame.width + GAP_X;
  nodes[nodeId] = { ...node, x, y: findFreeY(others, notes, undefined, x, node.y) };
}

function cleanGroupLabel(value: string | null | undefined): string | null {
  const label = (value ?? "").trim().replace(/\s+/g, " ").slice(0, 48);
  return label || null;
}

function sameGroup(a: string | undefined, b: string | undefined): boolean {
  return Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
}

/**
 * Decide where newly added papers go. A paper linked to one that already has a place sits beside it,
 * in reading order. A paper joining an existing cluster goes under that cluster. Anything else starts
 * a new column to the right of the board, one column per cluster, so unrelated work stays apart.
 */
function placeAddedNodes(
  nodes: Record<number, TimelineNode>,
  adjacency: Record<number, number[]>,
  addedNodeIds: number[],
  notes: TimelineNote[],
): void {
  if (addedNodeIds.length === 0) return;
  const { width, height } = NODE_DIMENSIONS;
  const columnWidth = width + GAP_X;
  const pending = new Set(addedNodeIds);
  const placed = Object.values(nodes).filter((node) => !pending.has(node.id));
  const settle = (nodeId: number, x: number, y: number, patch: Partial<TimelineNode> = {}) => {
    const group = patch.group ?? nodes[nodeId].group;
    const freeY = findFreeY(placed, notes, group, x, y);
    nodes[nodeId] = { ...nodes[nodeId], ...patch, x, y: freeY };
    placed.push(nodes[nodeId]);
    pending.delete(nodeId);
  };
  const parentsOf = (nodeId: number) => Object.entries(adjacency)
    .filter(([, children]) => children.includes(nodeId))
    .map(([parentId]) => Number(parentId));

  // Columns opened by this change, one per cluster name ("" for papers with no cluster).
  const newColumnX = new Map<string, number>();
  const boardTop = placed.length > 0 ? Math.min(...placed.map((node) => node.y)) : PADDING_Y;

  while (pending.size > 0) {
    let progressed = false;
    for (const nodeId of [...pending]) {
      const parent = parentsOf(nodeId).map((id) => nodes[id]).find((node) => node && !pending.has(node.id));
      const child = (adjacency[nodeId] ?? []).map((id) => nodes[id]).find((node) => node && !pending.has(node.id));
      // A linked paper with no cluster of its own joins the cluster of the paper it is linked to.
      const inherited = nodes[nodeId].group ? {} : { group: (parent ?? child)?.group };
      if (parent) {
        settle(nodeId, parent.x + columnWidth, parent.y, { ...inherited, parentId: parent.id, generation: parent.generation + 1 });
        progressed = true;
      } else if (child) {
        settle(nodeId, child.x - columnWidth, child.y, { ...inherited, generation: Math.max(0, child.generation - 1) });
        progressed = true;
      }
    }
    if (progressed || pending.size === 0) continue;

    // Nothing left is linked to a placed paper: seat the next one by its cluster.
    const nodeId = [...pending][0];
    const node = nodes[nodeId];
    const mates = placed.filter((other) => sameGroup(other.group, node.group));
    if (mates.length > 0) {
      settle(nodeId, Math.min(...mates.map((mate) => mate.x)), Math.max(...mates.map((mate) => mate.y)) + LANE_HEIGHT);
      continue;
    }
    const key = (node.group ?? "").trim().toLowerCase();
    let columnX = newColumnX.get(key);
    if (columnX === undefined) {
      const taken = [
        ...placed.map((other) => other.x + width),
        ...notes.map((note) => note.x + (note.width ?? 260)),
      ];
      const rightEdge = taken.length > 0 ? Math.max(...taken) : null;
      columnX = rightEdge === null ? PADDING_X : rightEdge + REGION_GAP_X;
      newColumnX.set(key, columnX);
    }
    settle(nodeId, columnX, boardTop);
  }
}

function applyPaperAddition(
  data: TimelineData,
  action: Extract<TimelineGraphAction, { type: "add_paper" }>,
): TimelineData {
  if (!isUsableGraphPaper(action.paper)) return data;
  const normalizedId = normalizeOpenalexId(action.paper.openalexId);
  const existing = Object.values(data.nodes);
  if (existing.some((node) => normalizeOpenalexId(node.paper.openalexId) === normalizedId)) return data;

  const nodeId = nextNumericId(data.nodes);
  const lane = Math.max(data.lanes, ...existing.map((node) => node.lane + 1), 0);
  const target = action.connectToNodeId != null ? data.nodes[action.connectToNodeId] : undefined;
  const columnWidth = NODE_DIMENSIONS.width + GAP_X;

  // Links run from the earlier paper to the later one. With no usable years, the new paper follows.
  const newYear = action.paper.year ?? 0;
  const newIsParent = Boolean(target && newYear > 0 && target.paper.year > 0 && newYear < target.paper.year);

  let x = action.x;
  let y = action.y;
  if (target) {
    x = newIsParent ? target.x - columnWidth : target.x + columnWidth;
    y = target.y;
  }
  // Step down until the card is clear of every other card and note.
  const occupied = [
    ...existing.map((node) => ({ x: node.x, y: node.y, width: NODE_DIMENSIONS.width, height: NODE_DIMENSIONS.height })),
    ...Object.values(data.notes ?? {}).map((note) => ({ x: note.x, y: note.y, width: note.width ?? 260, height: note.height ?? 160 })),
  ];
  const overlaps = (cx: number, cy: number) => occupied.some((box) => (
    cx < box.x + box.width + 24 && cx + NODE_DIMENSIONS.width + 24 > box.x
    && cy < box.y + box.height + 24 && cy + NODE_DIMENSIONS.height + 24 > box.y
  ));
  for (let attempt = 0; attempt < 200 && overlaps(x, y); attempt += 1) y += LANE_HEIGHT;

  const node: TimelineNode = {
    id: nodeId,
    paper: graphPaperToTimelinePaper(action.paper, nodeId),
    x,
    y,
    lane,
    parentId: target && !newIsParent ? target.id : null,
    expanded: false,
    generation: target ? Math.max(0, target.generation + (newIsParent ? -1 : 1)) : 0,
    ...(target?.group ? { group: target.group } : {}),
  };

  const adjacency = cloneAdjacency(data.adjacency);
  adjacency[nodeId] = [];
  const edgeRelations = { ...(data.edgeRelations ?? {}) };
  if (target) {
    const [parentId, childId] = newIsParent ? [nodeId, target.id] : [target.id, nodeId];
    adjacency[parentId] = [...(adjacency[parentId] ?? []), childId];
    edgeRelations[edgeKey(parentId, childId)] = "influenced";
  }

  return {
    ...data,
    nodes: { ...data.nodes, [nodeId]: node },
    adjacency,
    edgeRelations,
    lanes: lane + 1,
  };
}

function applyTimelineNoteChange(data: TimelineData, change: TimelineNoteChange): TimelineData {
  let next = data;
  const timestamp = new Date().toISOString();
  const createdNoteIds: string[] = [];

  for (const created of change.createdNotes ?? []) {
    if (
      !created
      || typeof created.id !== "string"
      || !created.id.trim()
      || typeof created.text !== "string"
      || !created.text.trim()
      || next.notes?.[created.id]
    ) {
      continue;
    }
    // An artifact arrives with its page; one that does not pass the checks is not added at all.
    const artifact = created.kind === "artifact" || created.artifact ? cleanArtifact(created.artifact) : undefined;
    if (artifact === null) continue;
    const dimensions = artifact
      ? { width: ARTIFACT_DEFAULT_WIDTH, height: ARTIFACT_DEFAULT_HEIGHT }
      : estimateTimelineNoteDimensions(created.text);
    const note: TimelineNote = {
      id: created.id,
      text: created.text,
      kind: artifact ? "artifact" : isNoteKind(created.kind) ? created.kind : "field_note",
      color: isNoteColor(created.color) ? created.color : "paper",
      x: PADDING_X,
      y: PADDING_Y,
      ...dimensions,
      ...(artifact ? { artifact } : {}),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    next = applyNoteAddition(next, {
      type: "add_note",
      note,
    });
    createdNoteIds.push(created.id);
  }

  for (const update of change.updatedNotes ?? []) {
    if (!update || typeof update.noteId !== "string" || !next.notes?.[update.noteId]) continue;
    const patch = update.patch ?? {};
    const safePatch: Partial<TimelineNote> = {
      updatedAt: timestamp,
    };
    if (typeof patch.text === "string" && patch.text.trim()) safePatch.text = patch.text;
    if (isNoteKind(patch.kind)) safePatch.kind = patch.kind;
    if (isNoteColor(patch.color)) safePatch.color = patch.color;
    if (patch.artifact !== undefined && next.notes?.[update.noteId]?.artifact) {
      const artifact = cleanArtifact(patch.artifact);
      if (artifact) safePatch.artifact = artifact;
    }
    next = applyNoteUpdate(next, update.noteId, safePatch);
  }

  for (const noteId of change.deletedNoteIds ?? []) {
    if (typeof noteId === "string") next = applyNoteDeletion(next, noteId);
  }

  for (const connection of change.connections ?? []) {
    if (!connection || typeof connection.noteId !== "string") continue;
    const nodeId = nodeIdForPaper(next, connection.paperId);
    if (nodeId === null) continue;
    next = applyNoteConnection(next, connection.noteId, nodeId, connection.relation);
  }

  for (const connection of change.disconnections ?? []) {
    if (!connection || typeof connection.noteId !== "string") continue;
    const nodeId = nodeIdForPaper(next, connection.paperId);
    if (nodeId === null) continue;
    next = applyNoteDisconnection(next, connection.noteId, nodeId);
  }

  return createdNoteIds.length ? layoutTimelineNotes(next, createdNoteIds) : next;
}

function nodeIdForPaper(data: TimelineData, paperId: unknown): number | null {
  const normalizedId = normalizeOpenalexId(paperId);
  if (!normalizedId) return null;
  return Object.values(data.nodes).find((node) => normalizeOpenalexId(node.paper.openalexId) === normalizedId)?.id ?? null;
}

function isNoteKind(value: unknown): value is NonNullable<TimelineNote["kind"]> {
  return value === "field_note" || value === "question" || value === "insight" || value === "todo" || value === "contradiction";
}

function isNoteColor(value: unknown): value is NonNullable<TimelineNote["color"]> {
  return value === "paper" || value === "amber" || value === "blue" || value === "green" || value === "rose";
}

function applyNodeHighlight(
  data: TimelineData,
  nodeId: number,
  borderColor: NodeBorderColor | null,
): TimelineData {
  const node = data.nodes[nodeId];
  if (!node) return data;

  const nextAnnotation = {
    ...(node.annotation ?? {}),
    borderColor: borderColor ?? undefined,
  };
  if (!nextAnnotation.borderColor) {
    delete nextAnnotation.borderColor;
  }

  return {
    ...data,
    nodes: {
      ...data.nodes,
      [nodeId]: {
        ...node,
        annotation: Object.keys(nextAnnotation).length ? nextAnnotation : undefined,
      },
    },
  };
}

function applyNodeDeletion(
  data: TimelineData,
  nodeId: number,
  options: TimelineGraphActionOptions,
): TimelineData {
  const node = data.nodes[nodeId];
  const lockedOpenalexIds = new Set((options.lockedOpenalexIds ?? []).filter(Boolean));
  if (
    !node ||
    nodeId === data.rootId ||
    lockedOpenalexIds.has(node.paper.openalexId)
  ) {
    return data;
  }

  const incomingParentIds = Object.entries(data.adjacency)
    .filter(([, children]) => children.includes(nodeId))
    .map(([fromId]) => Number(fromId))
    .filter((fromId) => fromId !== nodeId && data.nodes[fromId]);
  const outgoingChildIds = (data.adjacency[nodeId] ?? [])
    .filter((childId) => childId !== nodeId && data.nodes[childId]);
  const fallbackParentId = incomingParentIds[0] ?? null;

  const nodes = Object.fromEntries(
    Object.entries(data.nodes)
      .filter(([id]) => Number(id) !== nodeId)
      .map(([id, node]) => {
        const numericId = Number(id);
        const nextNode: TimelineNode = {
          ...node,
          parentId: node.parentId === nodeId ? fallbackParentId : node.parentId,
        };
        return [numericId, nextNode];
      }),
  );

  const adjacency = Object.fromEntries(
    Object.entries(data.adjacency)
      .filter(([fromId]) => Number(fromId) !== nodeId)
      .map(([fromId, children]) => [
        Number(fromId),
        children.filter((childId) => childId !== nodeId && nodes[childId]),
      ]),
  );

  Object.keys(nodes).forEach((id) => {
    const numericId = Number(id);
    if (!adjacency[numericId]) {
      adjacency[numericId] = [];
    }
  });

  const edgeRelations: Record<string, "influenced" | "inferred"> = Object.fromEntries(
    Object.entries(data.edgeRelations ?? {}).filter(([key]) => {
      const [fromId, toId] = key.split("->").map(Number);
      return fromId !== nodeId && toId !== nodeId && nodes[fromId] && nodes[toId];
    }),
  );

  incomingParentIds.forEach((parentId) => {
    if (!nodes[parentId]) return;
    const existingChildren = new Set(adjacency[parentId] ?? []);
    outgoingChildIds.forEach((childId) => {
      if (!nodes[childId] || childId === parentId) return;
      existingChildren.add(childId);
      edgeRelations[edgeKey(parentId, childId)] ??= "inferred";
    });
    adjacency[parentId] = [...existingChildren];
  });

  const affectedNodeIds = new Set<number>();
  outgoingChildIds.forEach((childId) => {
    collectDescendantIds(childId, adjacency, affectedNodeIds);
  });
  affectedNodeIds.forEach((affectedNodeId) => {
    const current = nodes[affectedNodeId];
    if (!current) return;
    const generation = computeGenerationFromParents(affectedNodeId, nodes);
    // Keep where the researcher put it; only a changed generation moves it sideways.
    if (generation === current.generation) return;
    nodes[affectedNodeId] = {
      ...current,
      generation,
      x: PADDING_X + generation * (NODE_DIMENSIONS.width + GAP_X),
    };
  });

  const remainingIds = Object.keys(nodes).map(Number).sort((a, b) => a - b);
  const rootId = nodes[data.rootId]
    ? data.rootId
    : remainingIds.find((id) => nodes[id].parentId === null) ?? remainingIds[0];

  return {
    ...data,
    nodes,
    adjacency,
    edgeRelations,
    noteEdges: (data.noteEdges ?? []).filter((edge) => edge.nodeId !== nodeId),
    rootId,
    expansions: data.expansions.filter((expansion) => expansion.sourceNodeId !== nodeId),
  };
}

function edgeKey(fromId: number, toId: number): string {
  return `${fromId}->${toId}`;
}

function applyNoteAddition(
  data: TimelineData,
  action: Extract<TimelineGraphAction, { type: "add_note" }>,
): TimelineData {
  if (!action.note.id) return data;
  const dimensions = estimateTimelineNoteDimensions(action.note.text || "New research note");

  const notes = {
    ...(data.notes ?? {}),
    [action.note.id]: {
      ...action.note,
      text: action.note.text ?? "",
      width: action.note.width ?? dimensions.width,
      height: action.note.height ?? dimensions.height,
    },
  };
  const noteEdges = [...(data.noteEdges ?? [])];
  if (
    action.connectToNodeId !== null &&
    action.connectToNodeId !== undefined &&
    data.nodes[action.connectToNodeId]
  ) {
    noteEdges.push({
      noteId: action.note.id,
      nodeId: action.connectToNodeId,
      relation: action.relation ?? "about",
    });
  }

  return dedupeNoteEdges({
    ...data,
    notes,
    noteEdges,
  });
}

function applyNoteUpdate(
  data: TimelineData,
  noteId: string,
  patch: Partial<NonNullable<TimelineData["notes"]>[string]>,
): TimelineData {
  const note = data.notes?.[noteId];
  if (!note) return data;

  return {
    ...data,
    notes: {
      ...(data.notes ?? {}),
      [noteId]: {
        ...note,
        ...patch,
        id: noteId,
      },
    },
  };
}

function applyNoteDeletion(data: TimelineData, noteId: string): TimelineData {
  if (!data.notes?.[noteId]) return data;

  const notes = { ...data.notes };
  delete notes[noteId];

  return {
    ...data,
    notes: Object.keys(notes).length ? notes : undefined,
    noteEdges: (data.noteEdges ?? []).filter((edge) => edge.noteId !== noteId),
  };
}

function applyNoteConnection(
  data: TimelineData,
  noteId: string,
  nodeId: number,
  relation: Extract<TimelineGraphAction, { type: "connect_note" }>["relation"],
): TimelineData {
  if (!data.notes?.[noteId] || !data.nodes[nodeId]) return data;

  return dedupeNoteEdges({
    ...data,
    noteEdges: [
      ...(data.noteEdges ?? []),
      { noteId, nodeId, relation: relation ?? "about" },
    ],
  });
}

function applyNoteDisconnection(data: TimelineData, noteId: string, nodeId: number): TimelineData {
  if (!data.notes?.[noteId]) return data;

  return {
    ...data,
    noteEdges: (data.noteEdges ?? []).filter((edge) => edge.noteId !== noteId || edge.nodeId !== nodeId),
  };
}

function dedupeNoteEdges(data: TimelineData): TimelineData {
  const seen = new Set<string>();
  return {
    ...data,
    noteEdges: (data.noteEdges ?? []).filter((edge) => {
      const key = `${edge.noteId}->${edge.nodeId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return Boolean(data.notes?.[edge.noteId] && data.nodes[edge.nodeId]);
    }),
  };
}

function collectDescendantIds(
  nodeId: number,
  adjacency: Record<number, number[]>,
  result: Set<number>,
): void {
  if (result.has(nodeId)) return;
  result.add(nodeId);
  (adjacency[nodeId] ?? []).forEach((childId) => {
    collectDescendantIds(childId, adjacency, result);
  });
}

function computeGenerationFromParents(nodeId: number, nodes: Record<number, TimelineNode>): number {
  const parentId = nodes[nodeId]?.parentId;
  if (parentId === null || parentId === undefined || !nodes[parentId]) {
    return 0;
  }
  return nodes[parentId].generation + 1;
}
