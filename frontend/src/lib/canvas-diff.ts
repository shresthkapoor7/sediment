import type { CanvasAuthor, TimelineData, TimelineNode, TimelineNote } from "./types";

/** What changed on a canvas between two versions, and who changed it, for the version history. */
export type ChangeKind = "added" | "edited" | "linked" | "moved" | "resized" | "removed";
/** A piece of a note's text; `by` is the key of the author who inserted or removed it. */
export interface TextPiece { text: string; by?: string; removed?: boolean }
export interface ItemChange {
  kind: ChangeKind;
  /** Keys of the authors who changed it, first to last. */
  by: string[];
  /** For a note whose text was edited. */
  text?: TextPiece[];
}
export interface VersionStep { data: TimelineData; author: CanvasAuthor | null }
export interface CanvasDiff {
  /** The canvas to draw: the newest version, plus what was removed, put back where it was. */
  data: TimelineData;
  /** Keyed like the author marks: "paper:<openalexId>" or "note:<id>", in reading order. */
  changes: Record<string, ItemChange>;
}

export const authorKey = (author: CanvasAuthor | null) =>
  author ? `${author.via}|${author.isYou ? "you" : author.name ?? ""}|${author.via === "mcp" ? author.app ?? "" : ""}` : "";

// Smaller differences are rounding, not a move.
const MOVE_THRESHOLD = 4;

type Items = { nodes: Map<string, TimelineNode>; notes: Map<string, TimelineNote>; links: Map<string, string[]> };

function itemsOf(data: TimelineData): Items {
  const ref = (id: number) => data.nodes[id]?.paper.openalexId;
  const nodes = new Map(Object.values(data.nodes).map((node) => [`paper:${node.paper.openalexId}`, node]));
  const notes = new Map(Object.values(data.notes ?? {}).map((note) => [`note:${note.id}`, note]));
  // A link is credited to the paper it points at, or to the note it starts from.
  const lists = new Map<string, string[]>();
  // "<openalexId> <relation>", so a link that changes its relation counts as changed.
  const add = (key: string, from: string, relation: string) => lists.set(key, [...(lists.get(key) ?? []), `${from} ${relation}`]);
  for (const [from, children] of Object.entries(data.adjacency)) {
    for (const to of children) {
      const source = ref(Number(from));
      const target = ref(to);
      if (source && target) add(`paper:${target}`, source, data.edgeRelations?.[`${from}->${to}`] ?? "influenced");
    }
  }
  for (const edge of data.noteEdges ?? []) {
    const target = ref(edge.nodeId);
    if (target) add(`note:${edge.noteId}`, target, edge.relation ?? "about");
  }
  return { nodes, notes, links: new Map([...lists].map(([key, values]) => [key, [...new Set(values)].sort()])) };
}

/** How far the whole board slid: it is moved over when something is dropped left of or above its origin. */
function boardShift(before: Items, after: Items): { dx: number; dy: number } {
  const counts = new Map<string, { dx: number; dy: number; n: number }>();
  let total = 0;
  const count = (a: { x: number; y: number } | undefined, b: { x: number; y: number }) => {
    if (!a) return;
    const dx = Math.round(b.x - a.x);
    const dy = Math.round(b.y - a.y);
    const entry = counts.get(`${dx},${dy}`) ?? { dx, dy, n: 0 };
    entry.n += 1;
    total += 1;
    counts.set(`${dx},${dy}`, entry);
  };
  after.nodes.forEach((node, key) => count(before.nodes.get(key), node));
  after.notes.forEach((note, key) => count(before.notes.get(key), note));
  const most = [...counts.values()].sort((a, b) => b.n - a.n)[0];
  return most && total > 1 && most.n > total / 2 ? { dx: most.dx, dy: most.dy } : { dx: 0, dy: 0 };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function compare(before: Items, after: Items): { kinds: Map<string, ChangeKind>; shift: { dx: number; dy: number } } {
  const kinds = new Map<string, ChangeKind>();
  const shift = boardShift(before, after);
  const moved = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    Math.abs(b.x - a.x - shift.dx) > MOVE_THRESHOLD || Math.abs(b.y - a.y - shift.dy) > MOVE_THRESHOLD;
  // Links to a paper that came or went are part of that paper's change, not of this item's.
  const links = (items: Items, key: string) =>
    (items.links.get(key) ?? []).filter((link) => {
      const ref = `paper:${link.split(" ")[0]}`;
      return before.nodes.has(ref) && after.nodes.has(ref);
    });
  const linked = (key: string) => !same(links(before, key), links(after, key));
  after.nodes.forEach((node, key) => {
    const old = before.nodes.get(key);
    if (!old) kinds.set(key, "added");
    else if (!same(old.annotation?.borderColor, node.annotation?.borderColor) || (old.group ?? "") !== (node.group ?? "")) kinds.set(key, "edited");
    else if (linked(key)) kinds.set(key, "linked");
    else if (moved(old, node)) kinds.set(key, "moved");
  });
  after.notes.forEach((note, key) => {
    const old = before.notes.get(key);
    if (!old) kinds.set(key, "added");
    else if (old.text !== note.text || (old.kind ?? "field_note") !== (note.kind ?? "field_note")
      || (old.color ?? "paper") !== (note.color ?? "paper") || old.specialNote?.id !== note.specialNote?.id) kinds.set(key, "edited");
    else if (linked(key)) kinds.set(key, "linked");
    else if (moved(old, note)) kinds.set(key, "moved");
    else if (!same(old.width, note.width) || (note.fixedHeight && !same(old.height, note.height)) || !!old.fixedHeight !== !!note.fixedHeight) kinds.set(key, "resized");
  });
  before.nodes.forEach((_, key) => { if (!after.nodes.has(key)) kinds.set(key, "removed"); });
  before.notes.forEach((_, key) => { if (!after.notes.has(key)) kinds.set(key, "removed"); });
  return { kinds, shift };
}

const words = (text: string) => text.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
// Longer texts than this are shown as replaced rather than compared word by word.
const MAX_CELLS = 4_000_000;

/** Applies one author's rewrite to a text, remembering who wrote each word that wasn't there to begin with. */
export function rewrite(pieces: TextPiece[], next: string, by: string): TextPiece[] {
  const live = pieces.filter((piece) => !piece.removed);
  const b = words(next);
  let start = 0;
  while (start < live.length && start < b.length && live[start].text === b[start]) start += 1;
  let endA = live.length;
  let endB = b.length;
  while (endA > start && endB > start && live[endA - 1].text === b[endB - 1]) { endA -= 1; endB -= 1; }
  const n = endA - start;
  const m = endB - start;
  // Longest common subsequence of what is left in the middle.
  const compared = n * m <= MAX_CELLS;
  const table = compared ? new Uint16Array((n + 1) * (m + 1)) : null;
  if (table) {
    for (let i = n - 1; i >= 0; i -= 1) for (let j = m - 1; j >= 0; j -= 1) {
      table[i * (m + 1) + j] = live[start + i].text === b[start + j]
        ? table[(i + 1) * (m + 1) + j + 1] + 1
        : Math.max(table[(i + 1) * (m + 1) + j], table[i * (m + 1) + j + 1]);
    }
  }
  const result: TextPiece[] = [];
  let at = 0; // position in `pieces`, which also holds what earlier authors removed
  const takeLive = (keep: boolean) => {
    while (pieces[at].removed) result.push(pieces[at++]);
    const piece = pieces[at++];
    if (keep) result.push(piece);
    // Words added and removed again within the version leave no trace.
    else if (!piece.by) result.push({ text: piece.text, by, removed: true });
  };
  for (let k = 0; k < start; k += 1) takeLive(true);
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (table && i < n && j < m && live[start + i].text === b[start + j]) { takeLive(true); i += 1; j += 1; }
    else if (i < n && (j >= m || !table || table[(i + 1) * (m + 1) + j] >= table[i * (m + 1) + j + 1])) { takeLive(false); i += 1; }
    else { result.push({ text: b[start + j], by }); j += 1; }
  }
  for (let k = endA; k < live.length; k += 1) takeLive(true);
  return [...result, ...pieces.slice(at)];
}

/** Joins neighbouring pieces that look the same. */
function joined(pieces: TextPiece[]): TextPiece[] {
  const result: TextPiece[] = [];
  for (const piece of pieces) {
    const last = result[result.length - 1];
    if (last && last.by === piece.by && !!last.removed === !!piece.removed) last.text += piece.text;
    else result.push({ ...piece });
  }
  return result;
}

/**
 * What `steps` (oldest first, at least one) changed since `base`. The outcome is judged from start to end, so
 * something added and taken away again doesn't count; each step says who to credit.
 */
export function diffVersions(base: TimelineData, steps: VersionStep[]): CanvasDiff {
  const items = [base, ...steps.map((step) => step.data)].map(itemsOf);
  const first = items[0];
  const last = items[items.length - 1];
  const { kinds } = compare(first, last);
  const by = new Map<string, string[]>();
  const texts = new Map<string, TextPiece[]>();
  // Where a removed item was when it went, carried along with the board since.
  const ghosts = new Map<string, { item: TimelineNode | TimelineNote; dx: number; dy: number }>();

  steps.forEach((step, index) => {
    const before = items[index];
    const after = items[index + 1];
    const author = authorKey(step.author);
    const change = compare(before, after);
    ghosts.forEach((ghost) => { ghost.dx += change.shift.dx; ghost.dy += change.shift.dy; });
    change.kinds.forEach((kind, key) => {
      if (!by.get(key)?.includes(author)) by.set(key, [...(by.get(key) ?? []), author]);
      if (kind === "removed") ghosts.set(key, { item: (before.nodes.get(key) ?? before.notes.get(key))!, ...change.shift });
      else ghosts.delete(key);
    });
    after.notes.forEach((note, key) => {
      const original = first.notes.get(key);
      const previous = before.notes.get(key) ?? original;
      if (!original || previous?.text === note.text) return;
      texts.set(key, rewrite(texts.get(key) ?? words(original.text).map((text) => ({ text })), note.text, author));
    });
  });

  const data: TimelineData = { ...steps[steps.length - 1].data };
  let nextId = Math.max(0, ...Object.keys(data.nodes).map(Number)) + 1;
  for (const [key, kind] of kinds) {
    const ghost = kind === "removed" ? ghosts.get(key) : undefined;
    if (!ghost) continue;
    const position = { x: ghost.item.x + ghost.dx, y: ghost.item.y + ghost.dy };
    if ("paper" in ghost.item) {
      // A new id: the old one may belong to another paper by now. Out of its cluster, so the cluster keeps its size.
      data.nodes = { ...data.nodes, [nextId]: { ...ghost.item, ...position, id: nextId, parentId: null, group: undefined } };
      nextId += 1;
    } else {
      data.notes = { ...data.notes, [ghost.item.id]: { ...ghost.item, ...position } };
    }
  }

  const place = (key: string) => itemPosition(data, key);
  const changes = [...kinds]
    .map(([key, kind]): [string, ItemChange] => {
      const text = kind === "edited" ? texts.get(key) : undefined;
      const authors = by.get(key) ?? [];
      return [key, { kind, by: authors, ...(text?.some((piece) => piece.by !== undefined) ? { text: joined(text) } : null) }];
    })
    .sort(([a], [b]) => { const p = place(a); const q = place(b); return p.y - q.y || p.x - q.x; });
  return { data, changes: Object.fromEntries(changes) };
}

function itemPosition(data: TimelineData, key: string): { x: number; y: number } {
  const item = key.startsWith("note:")
    ? data.notes?.[key.slice(5)]
    : Object.values(data.nodes).find((node) => `paper:${node.paper.openalexId}` === key);
  return { x: item?.x ?? 0, y: item?.y ?? 0 };
}
