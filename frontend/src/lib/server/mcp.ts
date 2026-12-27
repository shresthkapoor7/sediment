import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { getBackendBaseUrl } from "@/app/api/_lib/backend-proxy";
import { MAX_GRAPH_DESCRIPTION_LENGTH, type CanvasOp } from "@/lib/canvas-ops";
import { commitCanvasOps } from "@/lib/server/canvas-commit";
import { MAX_ARTIFACT_HTML_CHARS, cleanArtifact, isArtifactNote, safeSourceUrl } from "@/lib/artifact";
import { createEmptyTimeline } from "@/lib/timeline-builder";
import type { GraphPaper, TimelineData, TimelineNoteKind } from "@/lib/types";

/**
 * Sediment's MCP tools. Every call runs as the signed-in account behind the OAuth token: reads go to FastAPI with
 * that token, and canvas edits go through the same operations as the app (logged `via: mcp`). Papers are named by
 * OpenAlex ID throughout, the same way the in-app agent names them.
 */
type Text = { content: { type: "text"; text: string }[]; isError?: boolean };
const text = (value: unknown): Text => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] });
const failure = (message: string): Text => ({ ...text(message), isError: true });

const NOTE_KINDS = ["field_note", "question", "insight", "todo", "contradiction"] as const;

/** What an agent needs to work with a canvas, without layout coordinates. */
function summarize(id: string, title: string, description: string, data: TimelineData) {
  const nodes = Object.values(data.nodes);
  const byNumeric = new Map(nodes.map((node) => [node.id, node.paper.openalexId]));
  return {
    id,
    title,
    description,
    papers: nodes.map((node) => ({
      openalexId: node.paper.openalexId, title: node.paper.title, year: node.paper.year,
      authors: (node.paper.authors ?? []).slice(0, 4), cluster: node.group ?? null,
    })),
    links: Object.entries(data.adjacency).flatMap(([parent, children]) => children.map((child) => ({
      from: byNumeric.get(Number(parent)), to: byNumeric.get(child),
      relation: data.edgeRelations?.[`${parent}-${child}`] ?? "influenced",
    }))),
    notes: Object.values(data.notes ?? {}).filter((note) => !isArtifactNote(note)).map((note) => ({
      id: note.id, kind: note.kind ?? "field_note", text: note.text,
      about: (data.noteEdges ?? []).filter((edge) => edge.noteId === note.id).map((edge) => byNumeric.get(edge.nodeId)),
    })),
    // Titles only: get_artifact returns an artifact's HTML.
    artifacts: Object.values(data.notes ?? {}).flatMap((note) => note.artifact ? [{
      id: note.id, title: note.artifact.title, description: note.artifact.description ?? "", sources: note.artifact.sources.length,
    }] : []),
  };
}

export function createSedimentMcpServer(token: string): McpServer {
  const server = new McpServer({ name: "sediment", version: "0.1.0" });
  const identity = { Authorization: `Bearer ${token}` };
  const api = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${getBackendBaseUrl()}/api${path}`, {
      ...init, cache: "no-store",
      headers: { ...(init.body ? { "Content-Type": "application/json" } : {}), ...identity, ...(init.headers ?? {}) },
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error((body as { detail?: string }).detail || `Sediment returned ${response.status}`);
    return body;
  };
  const edit = async (canvasId: string, ops: CanvasOp[]) => {
    const result = await commitCanvasOps(canvasId, ops, "mcp", identity);
    if (!result.ok) throw new Error(result.detail);
    return result;
  };
  const run = (fn: () => Promise<Text>) => fn().catch((error: unknown) => failure(error instanceof Error ? error.message : String(error)));
  const lookupPapers = async (ids: string[]) => {
    const papers: GraphPaper[] = [];
    for (const id of ids) {
      const found = await api(`/papers/search?q=${encodeURIComponent(id)}&limit=1`) as GraphPaper[];
      if (found[0]) papers.push(found[0]);
    }
    return papers;
  };

  server.registerTool("search_papers", {
    title: "Search papers",
    description: "Search OpenAlex for papers by topic, title, DOI or OpenAlex ID. Returns OpenAlex IDs to use with the canvas tools.",
    inputSchema: { query: z.string().min(2), limit: z.number().int().min(1).max(20).optional(), semantic: z.boolean().optional() },
    annotations: { readOnlyHint: true },
  }, ({ query, limit, semantic }) => run(async () => {
    const papers = await api(`/papers/search?q=${encodeURIComponent(query)}&limit=${limit ?? 10}&mode=${semantic ? "semantic" : "keyword"}`) as GraphPaper[];
    return text(papers.map((paper) => ({
      openalexId: paper.openalexId, title: paper.title, year: paper.year, authors: (paper.authors ?? []).slice(0, 4),
      citedByCount: paper.citedByCount, summary: paper.summary,
    })));
  }));

  server.registerTool("list_canvases", {
    title: "List canvases",
    description: "The signed-in researcher's canvases, newest first.",
    inputSchema: { limit: z.number().int().min(1).max(50).optional() },
    annotations: { readOnlyHint: true },
  }, ({ limit }) => run(async () => {
    const list = await api(`/graphs?limit=${limit ?? 20}`) as { items: { id: string; query: string; metadata: { title?: string; nodeCount?: number }; updatedAt: string }[] };
    return text(list.items.map((item) => ({ id: item.id, title: item.metadata.title || item.query, papers: item.metadata.nodeCount ?? 0, updatedAt: item.updatedAt })));
  }));

  server.registerTool("get_canvas", {
    title: "Read a canvas",
    description: "A canvas's title, description, papers (with clusters), the links between them, and its notes.",
    inputSchema: { canvasId: z.string() },
    annotations: { readOnlyHint: true },
  }, ({ canvasId }) => run(async () => {
    const graph = await api(`/graphs/${encodeURIComponent(canvasId)}`) as { id: string; query: string; data: TimelineData; metadata: { title?: string; description?: string } };
    return text(summarize(graph.id, graph.metadata.title || graph.query, graph.metadata.description ?? "", graph.data));
  }));

  server.registerTool("create_canvas", {
    title: "Create a canvas",
    description: "Start a new, empty canvas. Add papers to it with add_papers.",
    inputSchema: { title: z.string().trim().min(1).max(120), description: z.string().trim().max(MAX_GRAPH_DESCRIPTION_LENGTH).optional() },
  }, ({ title, description }) => run(async () => {
    const data = createEmptyTimeline();
    const graph = await api("/graphs", {
      method: "POST",
      body: JSON.stringify({ userId: "-", query: title, data, metadata: { title, description: description ?? "", titleSetBy: "agent", descriptionSetBy: description ? "agent" : null, nodeCount: 0 } }),
    }) as { id: string };
    return text({ canvasId: graph.id, title, description: description ?? "" });
  }));

  server.registerTool("update_canvas", {
    title: "Rename or describe a canvas",
    description: "Change a canvas's title, its description (what the canvas is for, shown beside the title), or both. Pass an empty description to clear it.",
    inputSchema: {
      canvasId: z.string(),
      title: z.string().trim().min(1).max(120).optional(),
      description: z.string().trim().max(MAX_GRAPH_DESCRIPTION_LENGTH).optional(),
    },
    annotations: { idempotentHint: true },
  }, ({ canvasId, title, description }) => run(async () => {
    if (title === undefined && description === undefined) return failure("Give a title or a description to change.");
    const details = await api(`/graphs/${encodeURIComponent(canvasId)}/details`, { method: "PATCH", body: JSON.stringify({ title, description }) });
    return text({ canvasId, ...(details as { title: string; description: string }) });
  }));

  server.registerTool("add_papers", {
    title: "Add papers",
    description: "Add papers to a canvas by OpenAlex ID, optionally linking them (from = earlier/influencing paper, to = later) and putting them in a cluster.",
    inputSchema: {
      canvasId: z.string(),
      openalexIds: z.array(z.string()).min(1).max(20),
      links: z.array(z.object({ from: z.string(), to: z.string(), relation: z.enum(["influenced", "inferred"]).optional() })).max(40).optional(),
      cluster: z.string().max(60).optional(),
    },
  }, ({ canvasId, openalexIds, links, cluster }) => run(async () => {
    const papers = await lookupPapers(openalexIds);
    const result = await edit(canvasId, [{
      type: "lineage_changes",
      changes: [{
        addedPapers: papers,
        removedPaperIds: [],
        edges: (links ?? []).map((link) => ({ parentOpenalexId: link.from, childOpenalexId: link.to, relation: link.relation ?? "influenced" })),
        groups: cluster ? [{ label: cluster, paperIds: papers.map((paper) => paper.openalexId) }] : undefined,
      }],
    }]);
    return text({ added: papers.map((paper) => paper.title), notFound: openalexIds.length - papers.length, papersOnCanvas: Object.keys(result.data.nodes).length });
  }));

  server.registerTool("link_papers", {
    title: "Link papers",
    description: "Draw lineage links between papers already on the canvas (from = influencing paper, to = influenced).",
    inputSchema: { canvasId: z.string(), links: z.array(z.object({ from: z.string(), to: z.string(), relation: z.enum(["influenced", "inferred"]).optional() })).min(1).max(40) },
  }, ({ canvasId, links }) => run(async () => {
    const result = await edit(canvasId, [{
      type: "lineage_changes",
      changes: [{ addedPapers: [], removedPaperIds: [], edges: links.map((link) => ({ parentOpenalexId: link.from, childOpenalexId: link.to, relation: link.relation ?? "influenced" })) }],
    }]);
    return text({ changed: result.changed });
  }));

  server.registerTool("remove_papers", {
    title: "Remove papers",
    description: "Take papers off a canvas by OpenAlex ID.",
    inputSchema: { canvasId: z.string(), openalexIds: z.array(z.string()).min(1).max(40) },
    annotations: { destructiveHint: true },
  }, ({ canvasId, openalexIds }) => run(async () => {
    const result = await edit(canvasId, [{ type: "lineage_changes", changes: [{ addedPapers: [], removedPaperIds: openalexIds, edges: [] }] }]);
    return text({ changed: result.changed, papersOnCanvas: Object.keys(result.data.nodes).length });
  }));

  server.registerTool("set_cluster", {
    title: "Cluster papers",
    description: "Put papers into a named cluster (a labelled region on the canvas). Pass cluster null to take them out.",
    inputSchema: { canvasId: z.string(), openalexIds: z.array(z.string()).min(1).max(40), cluster: z.string().max(60).nullable() },
  }, ({ canvasId, openalexIds, cluster }) => run(async () => {
    const graph = await api(`/graphs/${encodeURIComponent(canvasId)}`) as { data: TimelineData };
    const wanted = new Set(openalexIds.map((id) => id.toUpperCase().replace(/^HTTPS:\/\/OPENALEX\.ORG\//, "")));
    const ops: CanvasOp[] = Object.values(graph.data.nodes)
      .filter((node) => wanted.has(node.paper.openalexId.toUpperCase().replace(/^HTTPS:\/\/OPENALEX\.ORG\//, "")))
      .map((node) => ({ type: "set_node_group", nodeId: node.id, group: cluster, paperRef: node.paper.openalexId }));
    if (!ops.length) return failure("None of those papers are on this canvas.");
    await edit(canvasId, ops);
    return text({ clustered: ops.length, cluster });
  }));

  server.registerTool("add_note", {
    title: "Add a note",
    description: "Add a note to a canvas, optionally attached to papers on it.",
    inputSchema: {
      canvasId: z.string(), text: z.string().min(1).max(4000),
      kind: z.enum(NOTE_KINDS).optional(), aboutOpenalexIds: z.array(z.string()).max(10).optional(),
    },
  }, ({ canvasId, text: body, kind, aboutOpenalexIds }) => run(async () => {
    const noteId = crypto.randomUUID();
    await edit(canvasId, [{
      type: "note_changes",
      changes: [{
        createdNotes: [{ id: noteId, text: body, kind: (kind ?? "field_note") as TimelineNoteKind }],
        updatedNotes: [], deletedNoteIds: [], disconnections: [],
        connections: (aboutOpenalexIds ?? []).map((paperId) => ({ noteId, paperId, relation: "about" as const })),
      }],
    }]);
    return text({ noteId });
  }));

  const ARTIFACT_HTML = "The body of a small self-contained page (inline <style>/<script> allowed). It runs sandboxed with "
    + "no network, so no CDNs, fetch, external images or fonts. On the canvas it is shown with scripts off, so draw the content "
    + "in plain HTML and inline SVG and keep scripts for interaction. Leave the background alone and "
    + "use the CSS variables --text, --muted, --border, --surface, --accent, --chart-1 to --chart-6, --radius, --font-sans "
    + `and --font-mono so it fits the app in light and dark mode. At most ${MAX_ARTIFACT_HTML_CHARS} characters.`;
  const artifactSources = z.array(z.object({
    label: z.string().trim().min(1).max(200),
    paperId: z.string().max(200).optional().describe("OpenAlex ID of a paper on the canvas"),
    url: z.string().max(500).optional().describe("http(s) link the content comes from"),
  })).min(1).max(12).describe("Where every number or claim in the artifact comes from.");
  /** Sources that point at a paper on the canvas or an http(s) link; anything else is refused. */
  const checkSources = (data: TimelineData, sources: z.infer<typeof artifactSources>) => {
    const onCanvas = new Set(Object.values(data.nodes).map((node) => node.paper.openalexId.toUpperCase().replace(/^HTTPS:\/\/OPENALEX\.ORG\//, "")));
    for (const source of sources) {
      if (!source.paperId && !source.url) return `Source "${source.label}" needs a paperId or a url.`;
      if (source.paperId && !onCanvas.has(source.paperId.toUpperCase().replace(/^HTTPS:\/\/OPENALEX\.ORG\//, ""))) return `Paper ${source.paperId} is not on this canvas.`;
      if (source.url && !safeSourceUrl(source)) return `Source "${source.label}" needs an http(s) url.`;
    }
    return null;
  };

  server.registerTool("add_artifact", {
    title: "Add an artifact",
    description: "Put an artifact on a canvas: a small HTML page such as a chart, timeline, comparison table or diagram, "
      + "built from the canvas's papers or other cited data. Use it when the researcher asks for something visual. " + ARTIFACT_HTML,
    inputSchema: {
      canvasId: z.string(),
      title: z.string().trim().min(1).max(120),
      description: z.string().trim().max(400).optional(),
      html: z.string().min(1).max(MAX_ARTIFACT_HTML_CHARS),
      sources: artifactSources,
      aboutOpenalexIds: z.array(z.string()).max(5).optional(),
    },
  }, ({ canvasId, title, description, html, sources, aboutOpenalexIds }) => run(async () => {
    const graph = await api(`/graphs/${encodeURIComponent(canvasId)}`) as { data: TimelineData };
    const problem = checkSources(graph.data, sources);
    if (problem) return failure(problem);
    const artifact = cleanArtifact({ title, description, html, sources });
    if (!artifact) return failure("The artifact could not be read.");
    const noteId = `note-artifact-${crypto.randomUUID()}`;
    await edit(canvasId, [{
      type: "note_changes",
      changes: [{
        createdNotes: [{ id: noteId, text: artifact.title, kind: "artifact", artifact }],
        updatedNotes: [], deletedNoteIds: [], disconnections: [],
        connections: (aboutOpenalexIds ?? []).map((paperId) => ({ noteId, paperId, relation: "about" as const })),
      }],
    }]);
    return text({ artifactId: noteId });
  }));

  server.registerTool("get_artifact", {
    title: "Read an artifact",
    description: "An artifact's title, description, HTML and sources.",
    inputSchema: { canvasId: z.string(), artifactId: z.string() },
    annotations: { readOnlyHint: true },
  }, ({ canvasId, artifactId }) => run(async () => {
    const graph = await api(`/graphs/${encodeURIComponent(canvasId)}`) as { data: TimelineData };
    const artifact = graph.data.notes?.[artifactId]?.artifact;
    return artifact ? text({ artifactId, ...artifact }) : failure("No artifact with that id on this canvas.");
  }));

  server.registerTool("update_artifact", {
    title: "Change an artifact",
    description: "Change an artifact's title, description, HTML or sources. Fields left out stay as they are; html replaces "
      + "the whole page, so read it with get_artifact first. " + ARTIFACT_HTML,
    inputSchema: {
      canvasId: z.string(),
      artifactId: z.string(),
      title: z.string().trim().min(1).max(120).optional(),
      description: z.string().trim().max(400).optional(),
      html: z.string().min(1).max(MAX_ARTIFACT_HTML_CHARS).optional(),
      sources: artifactSources.optional(),
    },
    annotations: { idempotentHint: true },
  }, ({ canvasId, artifactId, title, description, html, sources }) => run(async () => {
    const graph = await api(`/graphs/${encodeURIComponent(canvasId)}`) as { data: TimelineData };
    const current = graph.data.notes?.[artifactId]?.artifact;
    if (!current) return failure("No artifact with that id on this canvas.");
    if (sources) {
      const problem = checkSources(graph.data, sources);
      if (problem) return failure(problem);
    }
    const artifact = cleanArtifact({ ...current, ...(title ? { title } : {}), ...(description !== undefined ? { description } : {}), ...(html ? { html } : {}), ...(sources ? { sources } : {}) });
    if (!artifact) return failure("The artifact could not be read.");
    await edit(canvasId, [{
      type: "note_changes",
      changes: [{ createdNotes: [], updatedNotes: [{ noteId: artifactId, patch: { text: artifact.title, artifact } }], deletedNoteIds: [], connections: [], disconnections: [] }],
    }]);
    return text({ artifactId, changed: true });
  }));

  return server;
}
