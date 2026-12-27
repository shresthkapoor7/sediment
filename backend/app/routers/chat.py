from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
from uuid import uuid4
from collections.abc import Awaitable, Callable, AsyncIterator
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import ValidationError

from ..config import settings
from ..db.supabase import SupabaseAPIError, SupabaseClient, SupabaseConfigError
from ..models import (
    MAX_TIMELINE_NOTE_CONNECTIONS,
    MAX_TIMELINE_NOTES,
    MAX_GROUP_LABEL_LENGTH,
    MAX_TIMELINE_PAPERS,
    ChatRequest,
    ChatResponse,
    ChatSessionRequest,
    ChatSessionResponse,
    ChatTab,
    ChatTabCreateRequest,
    GlobalChatRequest,
    GlobalChatResponse,
    PaperSummary,
)
from ..services.chat_memory import ChatContext, ChatMemoryService, ChatSessionNotFound, default_graph_chat_session, serialize_chat_context
from ..services.graph_retrieval import retrieve_graph_context
from ..services.llm import FULL_TEXT_TOOL_NAMES, LLMClient, LLMParseError
from ..services.openalex import OpenAlexClient, OpenAlexError
from ..services.paper_access import PaperAccessChecker
from ..services.paper_ingestion import IngestionError, PaperIngestionService
from ..services.paper_retrieval import PaperRetrievalService, RetrievalError
from ..services.special_notes import is_special_note
from ..services.artifacts import MAX_ARTIFACTS_PER_CANVAS, artifacts_from_graph, build_artifact, is_artifact_note
from ..services.usage_limiter import limiter
from ..actor import Actor, current_actor, owned_by
from .papers import resolve_identifier

router = APIRouter()
logger = logging.getLogger(__name__)
CONFIRMATION_RE = re.compile(r"\b(yes|yeah|yep|sure|confirm|confirmed|go ahead|do it|access it|retrieve it)\b", re.I)
FULL_PAPER_RE = re.compile(r"\b(full|complete|entire)\s+(paper|text|article)|\b(access|retrieve|get|read|load|index)\s+(the\s+)?(full|complete|entire)?\s*(paper|text|article)\b", re.I)
ChatEventEmitter = Callable[[str, dict[str, Any]], Awaitable[None]]
NOTE_KINDS = {"field_note", "question", "insight", "todo", "contradiction"}
NOTE_COLORS = {"paper", "amber", "blue", "green", "rose"}
NOTE_RELATIONS = {"about", "question", "insight", "todo", "contradiction"}
NODE_BORDER_COLORS = {"accent", "blue", "green", "purple", "amber", "rose"}
PAPER_LOOKUP_TOOLS = {"search_openalex_papers", "get_openalex_references", "get_openalex_citing_papers"}
MAX_CANVAS_EDGES_IN_PROMPT = 120
MAX_KNOWN_CANDIDATES_IN_PROMPT = 30
MAX_CHATS_PER_CANVAS = 12
CHAT_TITLE_LENGTH = 40

_llm = LLMClient(api_key=settings.anthropic_api_key, model=settings.llm_model)


def _db() -> SupabaseClient:
    try:
        return SupabaseClient()
    except SupabaseConfigError as exc:
        raise HTTPException(status_code=503, detail="Chat persistence is not configured.") from exc


def _graph_papers(graph_data: object) -> list[dict]:
    if not isinstance(graph_data, dict) or not isinstance(graph_data.get("nodes"), dict):
        return []
    papers: list[dict] = []
    for node in graph_data["nodes"].values():
        paper = node.get("paper") if isinstance(node, dict) else None
        if isinstance(paper, dict) and isinstance(paper.get("openalexId"), str):
            papers.append(paper)
    return papers


def _graph_root_openalex_id(graph_data: object) -> str | None:
    if not isinstance(graph_data, dict) or not isinstance(graph_data.get("nodes"), dict):
        return None
    root_id = graph_data.get("rootId")
    node = graph_data["nodes"].get(str(root_id))
    if node is None:
        node = graph_data["nodes"].get(root_id)
    paper = node.get("paper") if isinstance(node, dict) else None
    return paper.get("openalexId") if isinstance(paper, dict) and isinstance(paper.get("openalexId"), str) else None


def _normalize_openalex_id(paper_id: object) -> str:
    if not isinstance(paper_id, str):
        return ""
    value = paper_id.strip()
    if "/" in value:
        value = value.rstrip("/").rsplit("/", 1)[-1]
    return value.upper()


def _unique_openalex_ids(value: object, limit: int) -> list[str]:
    if not isinstance(value, list):
        return []
    unique: list[str] = []
    seen: set[str] = set()
    for paper_id in value:
        normalized = _normalize_openalex_id(paper_id)
        if normalized and normalized not in seen:
            seen.add(normalized)
            unique.append(normalized)
        if len(unique) >= limit:
            break
    return unique


def _note_context_from_graph(graph_data: object) -> dict[str, list[dict[str, str]]]:
    if not isinstance(graph_data, dict):
        return {"notes": [], "connections": []}
    raw_notes = graph_data.get("notes")
    notes: list[dict[str, str]] = []
    if isinstance(raw_notes, dict):
        for note_id, raw_note in raw_notes.items():
            if not isinstance(raw_note, dict):
                continue
            if is_special_note(raw_note) or is_artifact_note(raw_note):
                continue
            resolved_id = str(note_id).strip()
            text = str(raw_note.get("text") or "").strip()
            kind = raw_note.get("kind") if raw_note.get("kind") in NOTE_KINDS else "field_note"
            color = raw_note.get("color") if raw_note.get("color") in NOTE_COLORS else "paper"
            if resolved_id and text:
                notes.append({"id": resolved_id, "text": text, "kind": kind, "color": color})

    raw_nodes = graph_data.get("nodes")
    raw_connections = graph_data.get("noteEdges")
    visible_note_ids = {note["id"] for note in notes}
    connections: list[dict[str, str]] = []
    if isinstance(raw_nodes, dict) and isinstance(raw_connections, list):
        for raw_connection in raw_connections:
            if not isinstance(raw_connection, dict):
                continue
            note_id = str(raw_connection.get("noteId") or "").strip()
            if note_id not in visible_note_ids:
                continue
            node = raw_nodes.get(str(raw_connection.get("nodeId")))
            if node is None:
                node = raw_nodes.get(raw_connection.get("nodeId"))
            paper = node.get("paper") if isinstance(node, dict) else None
            paper_id = paper.get("openalexId") if isinstance(paper, dict) else None
            relation = raw_connection.get("relation") if raw_connection.get("relation") in NOTE_RELATIONS else "about"
            if note_id and isinstance(paper_id, str) and paper_id.strip():
                connections.append({"noteId": note_id, "paperId": paper_id, "relation": relation})
    return {"notes": notes, "connections": connections}


def _node_color_context_from_graph(graph_data: object) -> list[dict[str, str]]:
    if not isinstance(graph_data, dict) or not isinstance(graph_data.get("nodes"), dict):
        return []
    colors: list[dict[str, str]] = []
    for node in graph_data["nodes"].values():
        if not isinstance(node, dict):
            continue
        paper = node.get("paper")
        annotation = node.get("annotation")
        paper_id = paper.get("openalexId") if isinstance(paper, dict) else None
        border_color = annotation.get("borderColor") if isinstance(annotation, dict) else None
        if isinstance(paper_id, str) and paper_id.strip() and border_color in NODE_BORDER_COLORS:
            colors.append({"paperId": paper_id, "borderColor": border_color})
            if len(colors) >= MAX_TIMELINE_PAPERS:
                break
    return colors


def _lineage_paper_payload(paper: dict[str, Any]) -> dict[str, Any]:
    detail = str(paper.get("detail") or paper.get("abstract") or "").strip()
    summary = detail.split(".", 1)[0].strip()
    if summary:
        summary = f"{summary}."
    return {
        "openalexId": paper.get("openalexId"),
        "title": paper.get("title") or "Untitled paper",
        "year": paper.get("year") if isinstance(paper.get("year"), int) else None,
        "summary": summary[:500],
        "detail": detail[:4_000],
        "authors": [author for author in paper.get("authors", []) if isinstance(author, str)][:20],
        "doi": paper.get("doi") if isinstance(paper.get("doi"), str) else None,
        "oaUrl": paper.get("oaUrl") if isinstance(paper.get("oaUrl"), str) else None,
        "isOa": bool(paper.get("isOa")),
        "oaStatus": paper.get("oaStatus") if isinstance(paper.get("oaStatus"), str) else None,
        "hasFulltext": bool(paper.get("hasFulltext")),
        "hasContentPdf": bool(paper.get("hasContentPdf")),
        "hasContentTei": bool(paper.get("hasContentTei")),
        "oaLicense": paper.get("oaLicense") if isinstance(paper.get("oaLicense"), str) else None,
        "concepts": [concept for concept in paper.get("concepts", []) if isinstance(concept, str)][:5],
        "type": paper.get("type") if isinstance(paper.get("type"), str) else None,
        "citedByCount": paper.get("citedByCount") if isinstance(paper.get("citedByCount"), int) else 0,
        "referencesCount": paper.get("referencedWorksCount") if isinstance(paper.get("referencedWorksCount"), int) else 0,
    }


def _lineage_search_candidate(paper: dict[str, Any]) -> dict[str, Any]:
    payload = _lineage_paper_payload(paper)
    return {
        "openalexId": payload["openalexId"],
        "title": payload["title"],
        "year": payload["year"],
        "authors": payload["authors"][:4],
        "type": payload["type"],
        "citedByCount": payload["citedByCount"],
        "abstract": str(paper.get("abstract") or "")[:700],
        "referencedPaperIds": [
            paper_id
            for paper_id in paper.get("referencedWorks", [])
            if isinstance(paper_id, str)
        ][:30],
        "primaryTopic": paper.get("primaryTopic") if isinstance(paper.get("primaryTopic"), str) else None,
    }


def _edges_between(edges: list[dict[str, str]], papers: list[dict[str, Any]]) -> list[dict[str, str]]:
    """Saved links whose two papers are both still in the canvas the agent is shown."""
    current = {_normalize_openalex_id(paper.get("openalexId")) for paper in papers}
    return [
        edge for edge in edges
        if _normalize_openalex_id(edge.get("parentPaperId")) in current
        and _normalize_openalex_id(edge.get("childPaperId")) in current
    ]


def _canvas_edges_from_graph(graph_data: object) -> list[dict[str, str]]:
    """Paper-to-paper links on the saved canvas, as OpenAlex ID pairs."""
    if not isinstance(graph_data, dict):
        return []
    nodes = graph_data.get("nodes")
    adjacency = graph_data.get("adjacency")
    if not isinstance(nodes, dict) or not isinstance(adjacency, dict):
        return []

    def openalex_id(node_id: object) -> str | None:
        node = nodes.get(str(node_id))
        paper = node.get("paper") if isinstance(node, dict) else None
        value = paper.get("openalexId") if isinstance(paper, dict) else None
        return value if isinstance(value, str) and value else None

    edges: list[dict[str, str]] = []
    for parent_id, children in adjacency.items():
        parent = openalex_id(parent_id)
        if not parent or not isinstance(children, list):
            continue
        for child_id in children:
            child = openalex_id(child_id)
            if child:
                edges.append({"parentPaperId": parent, "childPaperId": child})
            if len(edges) >= MAX_CANVAS_EDGES_IN_PROMPT:
                return edges
    return edges


def _known_candidates_from_context(
    context: ChatContext | None,
    on_canvas_normalized_ids: set[str],
) -> list[dict[str, Any]]:
    """Papers earlier lookups in this conversation returned, newest first, so the agent can add them by ID."""
    if not context:
        return []
    candidates: dict[str, dict[str, Any]] = {}
    for message in reversed(context.messages):
        tool_uses = message.get("tool_uses") if message.get("role") == "assistant" else None
        if not isinstance(tool_uses, list):
            continue
        for tool in tool_uses:
            if not isinstance(tool, dict) or tool.get("name") not in PAPER_LOOKUP_TOOLS:
                continue
            result = tool.get("result")
            found = result.get("papers") if isinstance(result, dict) else None
            for paper in found if isinstance(found, list) else []:
                if not isinstance(paper, dict):
                    continue
                normalized = _normalize_openalex_id(paper.get("openalexId"))
                if not normalized or normalized in on_canvas_normalized_ids or normalized in candidates:
                    continue
                candidates[normalized] = {
                    "openalexId": paper.get("openalexId"),
                    "title": paper.get("title"),
                    "year": paper.get("year"),
                }
                if len(candidates) >= MAX_KNOWN_CANDIDATES_IN_PROMPT:
                    return list(candidates.values())
    return list(candidates.values())


def _latest_pending_action(context: ChatContext | None) -> dict[str, Any] | None:
    if not context:
        return None
    for message in reversed(context.messages):
        if message.get("role") != "assistant":
            continue
        tool_uses = message.get("tool_uses")
        if not isinstance(tool_uses, list):
            continue
        for tool in reversed(tool_uses):
            if not isinstance(tool, dict):
                continue
            result = tool.get("result")
            if (
                tool.get("name") == "retrieve_paper_content"
                and tool.get("status") == "needs_confirmation"
                and isinstance(result, dict)
            ):
                return {
                    "name": "retrieve_paper_content",
                    "message": result.get("message") or "Confirm to access the complete paper.",
                    "paperId": result.get("paperId"),
                }
    return None


def _has_recent_note_action(context: ChatContext | None) -> bool:
    if not context:
        return False
    for message in reversed(context.messages):
        if message.get("role") != "assistant":
            continue
        tool_uses = message.get("tool_uses")
        if not isinstance(tool_uses, list):
            continue
        for tool in reversed(tool_uses):
            if not isinstance(tool, dict) or tool.get("name") not in {"create_timeline_notes", "update_timeline_notes"}:
                continue
            result = tool.get("result")
            if not isinstance(result, dict):
                continue
            if any(result.get(key) for key in {"createdNotes", "updatedNotes", "deletedNoteIds", "connections", "disconnections"}):
                return True
        return False
    return False


def _allows_paper_retrieval(
    question: str,
    tool_input: dict[str, Any],
    pending_action: dict[str, Any] | None,
    requested_paper_id: str,
) -> bool:
    if pending_action and CONFIRMATION_RE.search(question):
        return _normalize_openalex_id(pending_action.get("paperId")) == _normalize_openalex_id(requested_paper_id)
    if bool(tool_input.get("confirmed")) and FULL_PAPER_RE.search(question):
        return True
    return False


def _tool_citations(result: dict[str, Any]) -> list[dict[str, Any]]:
    matches = result.get("matches")
    if not isinstance(matches, list):
        return []
    citations: list[dict[str, Any]] = []
    for match in matches:
        citation = match.get("citation") if isinstance(match, dict) else None
        if isinstance(citation, dict):
            citations.append(citation)
    return citations


async def _load_persistent_context(
    graph_id: str,
    user_id: str,
    scope: str,
    paper_openalex_id: str | None = None,
    message_limit: int = 24,
    session_id: str | None = None,
) -> tuple[SupabaseClient, dict, ChatMemoryService, ChatContext]:
    db = _db()
    graph = await db.get_graph(graph_id, user_id)
    if not graph:
        raise HTTPException(status_code=404, detail="Graph not found.")
    papers = _graph_papers(graph.get("data"))
    if scope == "paper" and not any(
        paper.get("openalexId") == paper_openalex_id for paper in papers
    ):
        raise HTTPException(status_code=404, detail="Paper is not present in this graph.")
    memory = ChatMemoryService(db)
    try:
        context = await memory.open(
            graph_id,
            user_id,
            scope,
            paper_openalex_id,
            message_limit=message_limit,
            session_id=session_id,
        )
    except ChatSessionNotFound as exc:
        raise HTTPException(status_code=404, detail="That chat no longer exists.") from exc
    return db, graph, memory, context


def _compact_tool_result_for_event(result: dict[str, Any]) -> dict[str, Any]:
    compact = {
        key: value
        for key, value in result.items()
        if key not in {"matches", "papers", "addedPapers", "edges", "relationships", "notes", "createdNotes", "updatedNotes", "connections", "disconnections", "nodeColorChanges", "nodeColors"}
    }
    matches = result.get("matches")
    if isinstance(matches, list):
        compact["matchCount"] = len(matches)
        compact["citations"] = _tool_citations(result)
    papers = result.get("papers")
    if isinstance(papers, list):
        compact["paperCount"] = len(papers)
    added_papers = result.get("addedPapers")
    if isinstance(added_papers, list):
        compact["addedPaperCount"] = len(added_papers)
    edges = result.get("edges")
    if isinstance(edges, list):
        compact["edgeCount"] = len(edges)
    relationships = result.get("relationships")
    if isinstance(relationships, list):
        compact["relationshipCount"] = len(relationships)
    notes = result.get("notes")
    if isinstance(notes, list):
        compact["noteCount"] = len(notes)
    created_notes = result.get("createdNotes")
    if isinstance(created_notes, list):
        compact["createdNoteCount"] = len(created_notes)
    updated_notes = result.get("updatedNotes")
    if isinstance(updated_notes, list):
        compact["updatedNoteCount"] = len(updated_notes)
    node_color_changes = result.get("nodeColorChanges")
    if isinstance(node_color_changes, list):
        compact["nodeColorCount"] = len(node_color_changes)
    node_colors = result.get("nodeColors")
    if isinstance(node_colors, list):
        compact["nodeColorCount"] = len(node_colors)
    return compact


async def _emit(event_emitter: ChatEventEmitter | None, event_type: str, payload: dict[str, Any]) -> None:
    if event_emitter:
        await event_emitter(event_type, payload)


async def _run_paper_chat(req: ChatRequest, actor: Actor, event_emitter: ChatEventEmitter | None = None) -> dict[str, Any]:
    await _emit(event_emitter, "message_started", {"paperId": req.paperId.upper()})
    await limiter.claim_request(actor, "chat")

    context = None
    memory = None
    persistent_paper = None
    if req.graphId and req.userId:
        await _emit(event_emitter, "status", {"message": "Restoring paper chat context"})
        try:
            _, graph, memory, context = await _load_persistent_context(
                req.graphId,
                req.userId,
                "paper",
                req.paperId.upper(),
            )
            persistent_paper = next(
                paper for paper in _graph_papers(graph.get("data"))
                if paper.get("openalexId") == req.paperId.upper()
            )
            await memory.append(
                context,
                req.userId,
                "user",
                req.question.strip(),
                tool_uses=(
                    [{"name": "paper_selected_excerpt", "excerpt": req.selectedExcerpt.strip()}]
                    if req.selectedExcerpt and req.selectedExcerpt.strip()
                    else None
                ),
            )
        except SupabaseAPIError as exc:
            logger.warning("Paper chat persistence failed for graph_id=%r", req.graphId, exc_info=exc)
            raise HTTPException(status_code=502, detail="Chat history could not be saved.") from exc

    paper = persistent_paper or {
        "openalexId": req.paperId,
        "title": req.title,
        "year": req.year,
        "summary": req.summary,
    }
    try:
        if context and memory and req.graphId and req.userId:
            pending_action = _latest_pending_action(context)
            if pending_action and not pending_action.get("paperId"):
                pending_action = {**pending_action, "paperId": req.paperId.upper()}
            retrieval = PaperRetrievalService(memory.db)

            async def run_paper_tool(name: str, tool_input: dict[str, Any]) -> dict[str, Any]:
                await _emit(event_emitter, "tool_started", {"name": name, "input": tool_input})
                await _emit(event_emitter, "status", {"message": _tool_status_message(name, "started")})
                if name == "check_paper_access":
                    result = await PaperAccessChecker().check(req.paperId.upper())
                    await _emit(event_emitter, "tool_completed", {
                        "name": name,
                        "status": result.get("accessStatus") or result.get("status") or "completed",
                        "result": _compact_tool_result_for_event(result),
                    })
                    return result

                if name == "retrieve_paper_content":
                    if not _allows_paper_retrieval(req.question, tool_input, pending_action, req.paperId):
                        result = {
                            "status": "needs_confirmation",
                            "requiresConfirmation": True,
                            "message": "Please confirm that you want me to access and index the complete paper.",
                            "paperId": req.paperId.upper(),
                        }
                        await _emit(event_emitter, "tool_completed", {
                            "name": name,
                            "status": result["status"],
                            "result": result,
                        })
                        return result
                    try:
                        result = await PaperIngestionService().ingest(req.paperId.upper(), paper, billing_ip=actor.usage_key)
                    except IngestionError as exc:
                        result = {
                            "status": "unavailable" if exc.code in {"access_provider_failed", "no_extractable_text"} else "error",
                            "message": str(exc),
                            "errorCode": exc.code,
                        }
                    await _emit(event_emitter, "tool_completed", {
                        "name": name,
                        "status": result.get("status") or "completed",
                        "result": _compact_tool_result_for_event(result),
                    })
                    return result

                if name == "search_paper_content":
                    query = str(tool_input.get("query") or req.question).strip()[:1000]
                    try:
                        search_result = await retrieval.search_paper(req.paperId.upper(), query, limit=6, billing_ip=actor.usage_key)
                        result = {
                            "status": "completed",
                            **search_result,
                            "citations": _tool_citations(search_result),
                        }
                    except RetrievalError as exc:
                        result = {"status": "error", "message": str(exc)}
                    await _emit(event_emitter, "tool_completed", {
                        "name": name,
                        "status": result.get("status") or "completed",
                        "result": _compact_tool_result_for_event(result),
                    })
                    if result.get("citations"):
                        await _emit(event_emitter, "citations", {"citations": result["citations"]})
                    return result

                result = {"status": "error", "message": "Unknown tool requested."}
                await _emit(event_emitter, "tool_completed", {"name": name, "status": "error", "result": result})
                return result

            await _emit(event_emitter, "status", {"message": "Thinking with paper tools"})
            result = await _llm.chat_about_paper_agentic(
                paper,
                req.question.strip(),
                tool_runner=run_paper_tool,
                text_emitter=(
                    (lambda text: _emit(event_emitter, "text_delta", {"text": text}))
                    if event_emitter
                    else None
                ),
                ip=actor.usage_key,
                history=context.history,
                summary=context.summary,
                selected_excerpt=req.selectedExcerpt.strip() if req.selectedExcerpt else None,
                pending_action=pending_action,
            )
        else:
            await _emit(event_emitter, "status", {"message": "Thinking"})
            result = await _llm.chat_about_paper(
                paper,
                req.question.strip(),
                ip=actor.usage_key,
                history=None,
                summary=None,
            )
    except LLMParseError as e:
        logger.warning("Paper chat failed for paper_id=%r", req.paperId, exc_info=e)
        raise HTTPException(status_code=502, detail="Chat service returned an invalid response.") from e
    except Exception as e:
        logger.warning("Paper chat upstream failed for paper_id=%r", req.paperId, exc_info=e)
        raise HTTPException(status_code=502, detail="Chat service is currently unavailable.") from e

    if result.get("text") and not result.get("textStreamed"):
        await _emit(event_emitter, "text_delta", {"text": result["text"]})
    if result.get("citations"):
        await _emit(event_emitter, "citations", {"citations": result["citations"]})

    if context and memory and req.userId:
        tool_uses = result.get("toolUses") or []
        try:
            assistant = await memory.append(
                context,
                req.userId,
                "assistant",
                result.get("text") or "",
                tool_uses=tool_uses,
                citations=result.get("citations") or [],
            )
            result["sessionId"] = context.session["id"]
            try:
                await memory.maybe_summarize(
                    context,
                    req.userId,
                    int(assistant["sequence_number"]),
                    _llm,
                    actor.usage_key,
                )
            except SupabaseAPIError as exc:
                logger.warning("Paper chat summary update failed", exc_info=exc)
        except SupabaseAPIError as exc:
            logger.warning("Assistant message persistence failed", exc_info=exc)
            raise HTTPException(status_code=502, detail="Chat response could not be saved.") from exc

    await _emit(event_emitter, "message_completed", {"response": result})
    return result


def _is_new_canvas(req: GlobalChatRequest, context: ChatContext | None) -> bool:
    """The first message of a canvas nobody has named: the one time the agent may name it unprompted.
    A canvas started from marked feed papers already has papers on it, so the paper count does not matter."""
    details = req.canvas
    untouched = details is not None and not details.titleSetBy and not details.descriptionSetBy
    return untouched and not (context and context.history)


def _quotes_question(quote: object, question: str) -> bool:
    """Whether the agent's quote really is part of the researcher's message, so it cannot invent a request."""
    text = " ".join(str(quote or "").split()).lower()
    return len(text) >= 3 and text in " ".join(question.split()).lower()


CANVAS_TITLE_LENGTH = 80
CANVAS_DESCRIPTION_LENGTH = 500
NOTE_TEXT_START_LENGTH = 160


def _note_text_start(text: object) -> str:
    compact = " ".join(str(text or "").split())
    return compact if len(compact) <= NOTE_TEXT_START_LENGTH else compact[: NOTE_TEXT_START_LENGTH - 1].rstrip() + "…"


def _tool_status_message(name: str, state: str) -> str:
    if name == "search_openalex_papers":
        return "Searching OpenAlex" if state == "started" else "OpenAlex search finished"
    if name == "get_openalex_references":
        return "Reading the paper's references" if state == "started" else "References read"
    if name == "get_openalex_citing_papers":
        return "Finding papers that cite it" if state == "started" else "Citing papers found"
    if name == "update_canvas_papers":
        return "Updating the canvas" if state == "started" else "Canvas updated"
    if name == "update_canvas_details":
        return "Naming the canvas" if state == "started" else "Canvas named"
    if name == "update_timeline_node_colors":
        return "Coloring timeline nodes" if state == "started" else "Timeline nodes colored"
    if name == "read_timeline_node_colors":
        return "Reading timeline node colors" if state == "started" else "Timeline node colors read"
    if name == "read_timeline_notes":
        return "Reading canvas notes" if state == "started" else "Canvas notes read"
    if name == "create_timeline_notes":
        return "Creating canvas notes" if state == "started" else "Canvas notes created"
    if name == "update_timeline_notes":
        return "Updating canvas notes" if state == "started" else "Canvas notes updated"
    if name == "create_canvas_artifact":
        return "Making an artifact" if state == "started" else "Artifact added"
    if name == "update_canvas_artifact":
        return "Updating the artifact" if state == "started" else "Artifact updated"
    if name == "read_canvas_artifact":
        return "Reading the artifact" if state == "started" else "Artifact read"
    if name == "check_paper_access":
        return "Checking paper access" if state == "started" else "Checked paper access"
    if name == "retrieve_paper_content":
        return "Accessing and indexing complete paper" if state == "started" else "Paper access finished"
    if name == "search_paper_content":
        return "Searching paper content" if state == "started" else "Paper search finished"
    if name == "search_graph_paper_content":
        return "Searching graph paper content" if state == "started" else "Graph paper search finished"
    if name == "retrieve_graph_context":
        return "Retrieving graph context" if state == "started" else "Graph context retrieved"
    if name == "web_search":
        return "Searching public sources"
    return "Running tool"


def _sse(event_type: str, payload: dict[str, Any]) -> str:
    return f"event: {event_type}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"


async def _paper_chat_event_stream(req: ChatRequest, actor: Actor) -> AsyncIterator[str]:
    queue: asyncio.Queue[tuple[str, dict[str, Any]] | None] = asyncio.Queue(maxsize=64)

    async def emit(event_type: str, payload: dict[str, Any]) -> None:
        await queue.put((event_type, payload))

    async def run() -> None:
        try:
            await _run_paper_chat(req, actor, emit)
        except HTTPException as exc:
            await emit("error", {"detail": exc.detail, "statusCode": exc.status_code})
        except Exception:
            logger.exception("Streaming paper chat failed")
            await emit("error", {"detail": "Chat failed.", "statusCode": 500})
        finally:
            await queue.put(None)

    task = asyncio.create_task(run())
    try:
        while True:
            item = await queue.get()
            if item is None:
                break
            yield _sse(item[0], item[1])
    finally:
        if not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task


def _paper_by_id(papers: list[dict], paper_id: str | None) -> dict | None:
    normalized = _normalize_openalex_id(paper_id)
    if not normalized:
        return None
    return next((paper for paper in papers if _normalize_openalex_id(paper.get("openalexId")) == normalized), None)


def _resolve_mentioned_paper_ids(
    paper_by_normalized_id: dict[str, dict],
    requested_paper_ids: list[str],
) -> list[str]:
    return list(dict.fromkeys(
        paper_by_normalized_id[normalized]["openalexId"]
        for paper_id in requested_paper_ids
        if (normalized := _normalize_openalex_id(paper_id)) in paper_by_normalized_id
    ))


async def _run_global_chat(req: GlobalChatRequest, actor: Actor, event_emitter: ChatEventEmitter | None = None) -> dict[str, Any]:
    await _emit(event_emitter, "message_started", {})
    await limiter.claim_request(actor, "chat_global")

    context = None
    memory = None
    graph_data: dict[str, Any] | None = None
    papers = [p.model_dump() for p in req.papers]
    paper_by_normalized_id = {
        _normalize_openalex_id(paper.get("openalexId")): paper
        for paper in papers
        if _normalize_openalex_id(paper.get("openalexId"))
    }
    mentioned_paper_ids = _resolve_mentioned_paper_ids(paper_by_normalized_id, req.mentionedPaperIds)
    if req.graphId and req.userId:
        await _emit(event_emitter, "status", {"message": "Restoring timeline chat context"})
        try:
            _, graph, memory, context = await _load_persistent_context(
                req.graphId,
                req.userId,
                "graph",
                session_id=req.sessionId,
            )
            graph_data = graph.get("data") if isinstance(graph.get("data"), dict) else None
            # The browser's list says which papers are on the canvas right now: it is ahead of the saved
            # copy whenever a change has not been written yet. The saved copy supplies the full details.
            saved_by_normalized_id = {
                _normalize_openalex_id(paper.get("openalexId")): paper
                for paper in _graph_papers(graph_data)
            }
            papers = [
                {
                    **saved_by_normalized_id.get(_normalize_openalex_id(paper.get("openalexId")), paper),
                    **({"group": paper["group"]} if paper.get("group") else {}),
                }
                for paper in papers
            ] if "papers" in req.model_fields_set else list(saved_by_normalized_id.values())
            paper_by_normalized_id = {
                _normalize_openalex_id(paper.get("openalexId")): paper
                for paper in papers
                if _normalize_openalex_id(paper.get("openalexId"))
            }
            mentioned_paper_ids = _resolve_mentioned_paper_ids(paper_by_normalized_id, req.mentionedPaperIds)
            if not context.session.get("title"):
                # A chat is named after its first message.
                words = " ".join(req.question.split())
                title = words if len(words) <= CHAT_TITLE_LENGTH else f"{words[:CHAT_TITLE_LENGTH - 1].rstrip()}…"
                try:
                    await memory.db.update_chat_session_title(context.session["id"], req.userId, title)
                    context.session["title"] = title
                except SupabaseAPIError:
                    logger.warning("Chat title could not be saved for session_id=%r", context.session.get("id"))
            await memory.append(
                context,
                req.userId,
                "user",
                req.question.strip(),
                tool_uses=(
                    [{"name": "global_user_message", "mentionedPaperIds": mentioned_paper_ids}]
                    if mentioned_paper_ids
                    else None
                ),
            )
        except SupabaseAPIError as exc:
            logger.warning("Global chat persistence failed for graph_id=%r", req.graphId, exc_info=exc)
            raise HTTPException(status_code=502, detail="Chat history could not be saved.") from exc

    valid_ids = {paper.get("openalexId") for paper in papers}
    primary_paper_id = mentioned_paper_ids[0] if mentioned_paper_ids else None
    root_paper_id = _graph_root_openalex_id(graph_data)
    pending_action = _latest_pending_action(context)
    has_recent_note_action = _has_recent_note_action(context)
    if pending_action and not pending_action.get("paperId") and primary_paper_id:
        pending_action = {**pending_action, "paperId": primary_paper_id}
    retrieval = PaperRetrievalService(memory.db) if memory else None
    searched_openalex_papers: dict[str, dict[str, Any]] = {}
    lineage_edges: list[dict[str, str]] = []
    raw_note_context = req.noteContext.model_dump() if req.noteContext else _note_context_from_graph(graph_data)
    raw_node_color_context = (
        [item.model_dump() for item in req.nodeColorContext]
        if req.nodeColorContext is not None
        else _node_color_context_from_graph(graph_data)
    )
    notes_by_id = {
        note["id"]: dict(note)
        for note in raw_note_context["notes"][:MAX_TIMELINE_NOTES]
        if note.get("id") and note.get("text")
    }

    def resolve_current_paper_id(paper_id: object) -> str | None:
        normalized_id = _normalize_openalex_id(paper_id)
        if not normalized_id:
            return None
        for paper in papers:
            if _normalize_openalex_id(paper.get("openalexId")) == normalized_id:
                return str(paper.get("openalexId"))
        return None

    node_colors_by_normalized_paper_id: dict[str, str] = {}
    for raw_color in raw_node_color_context:
        if not isinstance(raw_color, dict):
            continue
        canonical_paper_id = resolve_current_paper_id(raw_color.get("paperId"))
        border_color = raw_color.get("borderColor")
        if canonical_paper_id and border_color in NODE_BORDER_COLORS:
            node_colors_by_normalized_paper_id[_normalize_openalex_id(canonical_paper_id)] = border_color

    note_connections: list[dict[str, str]] = []
    seen_note_connection_keys: set[tuple[str, str]] = set()
    for raw_connection in raw_note_context["connections"]:
        if not isinstance(raw_connection, dict):
            continue
        note_id = str(raw_connection.get("noteId") or "").strip()
        canonical_paper_id = resolve_current_paper_id(raw_connection.get("paperId"))
        relation = raw_connection.get("relation")
        if (
            note_id not in notes_by_id
            or not canonical_paper_id
            or relation not in NOTE_RELATIONS
        ):
            continue
        key = (note_id, _normalize_openalex_id(canonical_paper_id))
        if key in seen_note_connection_keys:
            continue
        if len(note_connections) >= MAX_TIMELINE_NOTE_CONNECTIONS:
            break
        seen_note_connection_keys.add(key)
        note_connections.append({
            "noteId": note_id,
            "paperId": canonical_paper_id,
            "relation": relation,
        })

    timeline_note_index = [
        {
            "id": note["id"],
            "kind": note["kind"],
            "color": note["color"],
            "textStart": _note_text_start(note.get("text")),
            "connectedPaperIds": [
                connection["paperId"]
                for connection in note_connections
                if connection["noteId"] == note["id"]
            ],
        }
        for note in notes_by_id.values()
    ]

    def add_note_connection(note_id: str, paper_id: object, relation: object, skipped: list[dict[str, str]]) -> dict[str, str] | None:
        canonical_paper_id = resolve_current_paper_id(paper_id)
        if note_id not in notes_by_id:
            skipped.append({"noteId": note_id, "reason": "note_not_found"})
            return None
        if not canonical_paper_id:
            skipped.append({"noteId": note_id, "reason": "paper_not_in_timeline"})
            return None
        if relation not in NOTE_RELATIONS:
            skipped.append({"noteId": note_id, "reason": "invalid_note_relation"})
            return None
        connection = {"noteId": note_id, "paperId": canonical_paper_id, "relation": relation}
        if any(
            existing["noteId"] == note_id and _normalize_openalex_id(existing["paperId"]) == _normalize_openalex_id(canonical_paper_id)
            for existing in note_connections
        ):
            skipped.append({"noteId": note_id, "reason": "note_connection_duplicate"})
            return None
        if len(note_connections) >= MAX_TIMELINE_NOTE_CONNECTIONS:
            skipped.append({"noteId": note_id, "reason": "note_connection_limit_reached"})
            return None
        note_connections.append(connection)
        return connection

    # Artifacts: which are on the canvas comes from the browser when it says, their HTML from the saved canvas.
    saved_artifacts = artifacts_from_graph(graph_data)
    artifacts_by_id: dict[str, dict[str, Any]] = (
        {item.id: {"title": item.title, "description": item.description, **saved_artifacts.get(item.id, {})}
         for item in req.artifactContext}
        if req.artifactContext is not None
        else dict(saved_artifacts)
    )
    artifact_index = [
        {"id": note_id, "title": artifact.get("title") or "", "description": artifact.get("description") or ""}
        for note_id, artifact in artifacts_by_id.items()
    ]

    new_canvas = _is_new_canvas(req, context)

    async def run_global_tool(name: str, tool_input: dict[str, Any]) -> dict[str, Any]:
        if name in FULL_TEXT_TOOL_NAMES and not settings.full_paper_access_enabled:
            return {"status": "disabled", "reason": "Full paper text is turned off for now."}
        await _emit(event_emitter, "tool_started", {"name": name, "input": tool_input})
        await _emit(event_emitter, "status", {"message": _tool_status_message(name, "started")})

        if name == "search_openalex_papers":
            query = str(tool_input.get("query") or "").strip()[:300]
            try:
                limit = max(1, min(int(tool_input.get("limit") or 5), 8))
            except (TypeError, ValueError):
                limit = 5
            if not query:
                result = {"status": "error", "message": "A search query is required."}
                await _emit(event_emitter, "tool_completed", {"name": name, "status": "error", "result": result})
                return result
            try:
                async with OpenAlexClient(
                    api_key=settings.openalex_api_key,
                    mailto=settings.openalex_mailto,
                ) as openalex:
                    # A pasted DOI, arXiv link or OpenAlex ID names one paper: fetch it instead of searching.
                    identifier = resolve_identifier(query)
                    matches = []
                    if identifier:
                        try:
                            work = await openalex.fetch_work(identifier)
                            matches = [work] if work else []
                        except OpenAlexError:
                            matches = []
                    if not matches:
                        matches = await openalex.search_papers(query, limit=limit)
            except OpenAlexError:
                result = {"status": "error", "message": "OpenAlex search is currently unavailable."}
                await _emit(event_emitter, "tool_completed", {"name": name, "status": "error", "result": result})
                return result

            candidates = []
            for paper in matches[:8]:
                normalized = _normalize_openalex_id(paper.get("openalexId"))
                if not normalized:
                    continue
                searched_openalex_papers[normalized] = paper
                candidates.append(_lineage_search_candidate(paper))
            result = {"status": "completed", "query": query, "papers": candidates}
            await _emit(event_emitter, "tool_completed", {
                "name": name,
                "status": result["status"],
                "result": _compact_tool_result_for_event(result),
            })
            return result

        if name in {"get_openalex_references", "get_openalex_citing_papers"}:
            paper_id = _normalize_openalex_id(tool_input.get("paperId"))
            try:
                limit = max(1, min(int(tool_input.get("limit") or 8), 12))
            except (TypeError, ValueError):
                limit = 8
            if not paper_id:
                result = {"status": "error", "message": "An OpenAlex paper ID is required."}
                await _emit(event_emitter, "tool_completed", {"name": name, "status": "error", "result": result})
                return result
            try:
                async with OpenAlexClient(
                    api_key=settings.openalex_api_key,
                    mailto=settings.openalex_mailto,
                ) as openalex:
                    if name == "get_openalex_references":
                        matches = await openalex.fetch_references(paper_id, limit=40)
                    else:
                        matches = await openalex.fetch_citing_papers(paper_id, limit=limit)
            except OpenAlexError:
                result = {"status": "error", "message": "OpenAlex could not be reached for this paper."}
                await _emit(event_emitter, "tool_completed", {"name": name, "status": "error", "result": result})
                return result

            candidates = []
            for paper in matches[:limit]:
                normalized = _normalize_openalex_id(paper.get("openalexId"))
                if not normalized:
                    continue
                searched_openalex_papers[normalized] = paper
                candidates.append(_lineage_search_candidate(paper))
            result = {"status": "completed", "paperId": paper_id, "papers": candidates}
            await _emit(event_emitter, "tool_completed", {
                "name": name,
                "status": result["status"],
                "result": _compact_tool_result_for_event(result),
            })
            return result

        if name == "update_canvas_papers":
            asks_to_connect_a_note = bool(re.search(r"\bnote\b", req.question, re.I)) or (
                has_recent_note_action
                and bool(re.search(r"\b(connect|link)\s+(it|this|that)\b", req.question, re.I))
            )
            if asks_to_connect_a_note and not tool_input.get("addPaperIds") and not tool_input.get("removePaperIds"):
                result = {
                    "status": "error",
                    "message": "This request targets a canvas note. Use update_timeline_notes to connect the note to the paper.",
                }
                await _emit(event_emitter, "tool_completed", {"name": name, "status": "error", "result": result})
                return result
            if not req.graphId or not req.userId:
                result = {
                    "status": "error",
                    "message": "Canvas edits need a saved canvas. Ask the user to try again in a moment.",
                }
                await _emit(event_emitter, "tool_completed", {"name": name, "status": "error", "result": result})
                return result

            requested_additions = _unique_openalex_ids(tool_input.get("addPaperIds"), 8)
            requested_removals = _unique_openalex_ids(tool_input.get("removePaperIds"), 10)
            current_by_normalized_id = {
                _normalize_openalex_id(paper.get("openalexId")): paper
                for paper in papers
                if _normalize_openalex_id(paper.get("openalexId"))
            }
            skipped: list[dict[str, str]] = []
            removed_paper_ids: list[str] = []
            for paper_id in requested_removals:
                paper = current_by_normalized_id.get(paper_id)
                if not paper:
                    skipped.append({"paperId": paper_id, "reason": "not_in_timeline"})
                    continue
                canonical_id = str(paper.get("openalexId"))
                if _normalize_openalex_id(canonical_id) == _normalize_openalex_id(root_paper_id):
                    skipped.append({"paperId": canonical_id, "reason": "seed_paper"})
                    continue
                removed_paper_ids.append(canonical_id)

            # IDs from an earlier message are not in this message's lookup cache: fetch them by ID.
            unknown_ids = [
                paper_id for paper_id in requested_additions
                if paper_id not in current_by_normalized_id and paper_id not in searched_openalex_papers
            ]
            if unknown_ids:
                try:
                    async with OpenAlexClient(
                        api_key=settings.openalex_api_key,
                        mailto=settings.openalex_mailto,
                    ) as openalex:
                        for paper in await openalex.hydrate_works(unknown_ids):
                            normalized = _normalize_openalex_id(paper.get("openalexId"))
                            if normalized:
                                searched_openalex_papers[normalized] = paper
                except OpenAlexError:
                    logger.warning("Could not fetch papers by ID for a canvas update: %r", unknown_ids)

            room = max(0, MAX_TIMELINE_PAPERS - (len(papers) - len(removed_paper_ids)))
            added_papers: list[dict[str, Any]] = []
            for paper_id in requested_additions:
                if paper_id in current_by_normalized_id:
                    skipped.append({"paperId": current_by_normalized_id[paper_id]["openalexId"], "reason": "already_in_timeline"})
                    continue
                paper = searched_openalex_papers.get(paper_id)
                if not paper:
                    skipped.append({"paperId": paper_id, "reason": "not_found_in_openalex"})
                    continue
                if len(added_papers) >= room:
                    skipped.append({"paperId": paper_id, "reason": "canvas_paper_limit_reached"})
                    continue
                added_papers.append(_lineage_paper_payload(paper))

            retained_ids = {
                _normalize_openalex_id(paper.get("openalexId"))
                for paper in papers
                if _normalize_openalex_id(paper.get("openalexId"))
                and paper.get("openalexId") not in removed_paper_ids
            }
            known_papers = {
                **{
                    _normalize_openalex_id(paper.get("openalexId")): str(paper.get("openalexId"))
                    for paper in papers
                    if _normalize_openalex_id(paper.get("openalexId"))
                },
                **{
                    _normalize_openalex_id(paper.get("openalexId")): str(paper.get("openalexId"))
                    for paper in added_papers
                    if _normalize_openalex_id(paper.get("openalexId"))
                },
            }
            retained_ids.update(_normalize_openalex_id(paper.get("openalexId")) for paper in added_papers)
            edges: list[dict[str, str]] = []
            edge_keys = {
                f"{edge['parentOpenalexId']}->{edge['childOpenalexId']}"
                for edge in lineage_edges
            }
            raw_edges = tool_input.get("edges") if isinstance(tool_input.get("edges"), list) else []
            for raw_edge in raw_edges[:20]:
                if not isinstance(raw_edge, dict):
                    skipped.append({"paperId": "<invalid edge>", "reason": "edge_invalid_payload"})
                    continue
                parent_normalized = _normalize_openalex_id(raw_edge.get("parentPaperId"))
                child_normalized = _normalize_openalex_id(raw_edge.get("childPaperId"))
                edge_id = f"{raw_edge.get('parentPaperId') or '?'}->{raw_edge.get('childPaperId') or '?'}"
                if (
                    not parent_normalized
                    or not child_normalized
                    or parent_normalized not in retained_ids
                    or child_normalized not in retained_ids
                ):
                    skipped.append({"paperId": edge_id, "reason": "edge_invalid_reference"})
                    continue
                if parent_normalized == child_normalized:
                    skipped.append({"paperId": edge_id, "reason": "edge_self_loop"})
                    continue
                relation = raw_edge.get("relation")
                if relation not in {"influenced", "inferred"}:
                    skipped.append({"paperId": edge_id, "reason": "edge_invalid_relation"})
                    continue
                edge = {
                    "parentOpenalexId": known_papers[parent_normalized],
                    "childOpenalexId": known_papers[child_normalized],
                    "relation": relation,
                }
                key = f"{edge['parentOpenalexId']}->{edge['childOpenalexId']}"
                if key in edge_keys:
                    skipped.append({"paperId": edge_id, "reason": "edge_duplicate"})
                    continue
                edge_keys.add(key)
                edges.append(edge)

            # Cluster names for papers that will be on the canvas after this change.
            groups: list[dict[str, Any]] = []
            raw_groups = tool_input.get("groups") if isinstance(tool_input.get("groups"), list) else []
            for raw_group in raw_groups[:6]:
                if not isinstance(raw_group, dict):
                    continue
                label = " ".join(str(raw_group.get("label") or "").split())[:MAX_GROUP_LABEL_LENGTH]
                member_ids = [
                    known_papers[paper_id]
                    for paper_id in _unique_openalex_ids(raw_group.get("paperIds"), 20)
                    if paper_id in retained_ids and paper_id in known_papers
                ]
                if label and member_ids:
                    groups.append({"label": label, "paperIds": member_ids})

            result = {
                "status": "completed",
                "addedPapers": added_papers,
                "removedPaperIds": list(dict.fromkeys(removed_paper_ids)),
                "edges": edges,
                "groups": groups,
                "skipped": skipped,
            }
            removed_normalized_ids = {_normalize_openalex_id(paper_id) for paper_id in removed_paper_ids}
            papers[:] = [
                paper
                for paper in papers
                if _normalize_openalex_id(paper.get("openalexId")) not in removed_normalized_ids
            ]
            current_ids = {
                _normalize_openalex_id(paper.get("openalexId"))
                for paper in papers
                if _normalize_openalex_id(paper.get("openalexId"))
            }
            for paper in added_papers:
                normalized_id = _normalize_openalex_id(paper.get("openalexId"))
                if normalized_id and normalized_id not in current_ids:
                    papers.append(paper)
                    current_ids.add(normalized_id)
            valid_ids.clear()
            valid_ids.update(paper.get("openalexId") for paper in papers)
            if added_papers or removed_paper_ids or edges or groups:
                # Let the canvas change while the agent is still working, not only when it finishes.
                await _emit(event_emitter, "canvas_change", {"lineageChange": result})
            lineage_edges[:] = [
                edge
                for edge in [*lineage_edges, *edges]
                if (
                    _normalize_openalex_id(edge["parentOpenalexId"]) not in removed_normalized_ids
                    and _normalize_openalex_id(edge["childOpenalexId"]) not in removed_normalized_ids
                )
            ]
            await _emit(event_emitter, "tool_completed", {
                "name": name,
                "status": result["status"],
                "result": _compact_tool_result_for_event(result),
            })
            return result

        if name == "update_canvas_details":
            if not new_canvas and not _quotes_question(tool_input.get("researcherRequest"), req.question):
                result = {
                    "status": "skipped",
                    "reason": "Only rename or describe the canvas when the researcher asks in this message; quote their words in researcherRequest.",
                }
                await _emit(event_emitter, "tool_completed", {"name": name, "status": result["status"], "result": result})
                return result
            details: dict[str, str] = {}
            title = " ".join(str(tool_input.get("title") or "").split())
            description = " ".join(str(tool_input.get("description") or "").split())
            if title:
                details["title"] = title[:CANVAS_TITLE_LENGTH]
            if description:
                details["description"] = description[:CANVAS_DESCRIPTION_LENGTH]
            if not details:
                result = {"status": "skipped", "reason": "Give a title, a description, or both."}
            else:
                result = {"status": "completed", "canvasDetails": details}
                await _emit(event_emitter, "canvas_details", {"details": details})
            await _emit(event_emitter, "tool_completed", {"name": name, "status": result["status"], "result": result})
            return result

        if name == "read_timeline_node_colors":
            requested_paper_ids = {
                _normalize_openalex_id(paper_id)
                for paper_id in tool_input.get("paperIds", [])
                if isinstance(paper_id, str) and _normalize_openalex_id(paper_id)
            }
            requested_colors = {
                color
                for color in tool_input.get("colors", [])
                if color in NODE_BORDER_COLORS
            }
            node_colors = []
            for paper in papers:
                paper_id = str(paper.get("openalexId") or "")
                normalized_id = _normalize_openalex_id(paper_id)
                border_color = node_colors_by_normalized_paper_id.get(normalized_id)
                if not border_color:
                    continue
                if requested_paper_ids and normalized_id not in requested_paper_ids:
                    continue
                if requested_colors and border_color not in requested_colors:
                    continue
                node_colors.append({
                    "paperId": paper_id,
                    "title": str(paper.get("title") or "Untitled paper"),
                    "borderColor": border_color,
                })
            result = {"status": "completed", "nodeColors": node_colors}
            await _emit(event_emitter, "tool_completed", {
                "name": name,
                "status": result["status"],
                "result": _compact_tool_result_for_event(result),
            })
            return result

        if name == "update_timeline_node_colors":
            changes: list[dict[str, str | None]] = []
            skipped: list[dict[str, str]] = []
            seen_paper_ids: set[str] = set()
            raw_updates = tool_input.get("updates") if isinstance(tool_input.get("updates"), list) else []
            for raw_update in raw_updates[:10]:
                if not isinstance(raw_update, dict):
                    skipped.append({"paperId": "<unknown>", "reason": "invalid_node_color_payload"})
                    continue
                canonical_paper_id = resolve_current_paper_id(raw_update.get("paperId"))
                if not canonical_paper_id:
                    skipped.append({"paperId": str(raw_update.get("paperId") or "<unknown>"), "reason": "paper_not_in_timeline"})
                    continue
                normalized_id = _normalize_openalex_id(canonical_paper_id)
                if normalized_id in seen_paper_ids:
                    skipped.append({"paperId": canonical_paper_id, "reason": "node_color_duplicate"})
                    continue
                border_color = raw_update.get("borderColor")
                if border_color is not None and border_color not in NODE_BORDER_COLORS:
                    skipped.append({"paperId": canonical_paper_id, "reason": "invalid_node_border_color"})
                    continue
                seen_paper_ids.add(normalized_id)
                if node_colors_by_normalized_paper_id.get(normalized_id) == border_color:
                    skipped.append({"paperId": canonical_paper_id, "reason": "node_color_unchanged"})
                    continue
                if border_color is None:
                    node_colors_by_normalized_paper_id.pop(normalized_id, None)
                else:
                    node_colors_by_normalized_paper_id[normalized_id] = border_color
                changes.append({"paperId": canonical_paper_id, "borderColor": border_color})

            result = {"status": "completed", "nodeColorChanges": changes, "skipped": skipped}
            await _emit(event_emitter, "tool_completed", {
                "name": name,
                "status": result["status"],
                "result": _compact_tool_result_for_event(result),
            })
            return result

        if name == "read_timeline_notes":
            requested_ids = {
                str(note_id).strip()
                for note_id in tool_input.get("noteIds", [])
                if isinstance(note_id, str) and note_id.strip()
            }
            requested_colors = {
                color for color in tool_input.get("colors", [])
                if color in NOTE_COLORS
            }
            requested_kinds = {
                kind for kind in tool_input.get("kinds", [])
                if kind in NOTE_KINDS
            }
            query = str(tool_input.get("query") or "").strip().lower()[:300]
            try:
                limit = max(1, min(int(tool_input.get("limit") or 30), 50))
            except (TypeError, ValueError):
                limit = 30

            matching_notes = []
            for note in notes_by_id.values():
                if requested_ids and note["id"] not in requested_ids:
                    continue
                if requested_colors and note["color"] not in requested_colors:
                    continue
                if requested_kinds and note["kind"] not in requested_kinds:
                    continue
                if query and query not in note["text"].lower():
                    continue
                connections = [
                    {
                        "paperId": connection["paperId"],
                        "relation": connection["relation"],
                    }
                    for connection in note_connections
                    if connection["noteId"] == note["id"]
                ]
                matching_notes.append({**note, "connections": connections})
                if len(matching_notes) >= limit:
                    break
            result = {"status": "completed", "notes": matching_notes}
            await _emit(event_emitter, "tool_completed", {
                "name": name,
                "status": result["status"],
                "result": _compact_tool_result_for_event(result),
            })
            return result

        if name == "create_timeline_notes":
            created_notes: list[dict[str, str]] = []
            connections: list[dict[str, str]] = []
            skipped: list[dict[str, str]] = []
            raw_notes = tool_input.get("notes") if isinstance(tool_input.get("notes"), list) else []
            for raw_note in raw_notes[:5]:
                if not isinstance(raw_note, dict):
                    skipped.append({"noteId": "<new note>", "reason": "invalid_note_payload"})
                    continue
                text = str(raw_note.get("text") or "").strip()
                kind = raw_note.get("kind") if raw_note.get("kind") in NOTE_KINDS else "field_note"
                color = raw_note.get("color") if raw_note.get("color") in NOTE_COLORS else "paper"
                if not text:
                    skipped.append({"noteId": "<new note>", "reason": "empty_note_text"})
                    continue
                if len(notes_by_id) >= MAX_TIMELINE_NOTES:
                    skipped.append({"noteId": "<new note>", "reason": "note_limit_reached"})
                    continue
                note = {
                    "id": f"note-agent-{uuid4().hex[:12]}",
                    "text": text[:12_000],
                    "kind": kind,
                    "color": color,
                }
                notes_by_id[note["id"]] = note
                created_notes.append(note)
                relation = raw_note.get("relation") if raw_note.get("relation") in NOTE_RELATIONS else "about"
                paper_ids = raw_note.get("connectToPaperIds") if isinstance(raw_note.get("connectToPaperIds"), list) else []
                for paper_id in paper_ids[:5]:
                    connection = add_note_connection(note["id"], paper_id, relation, skipped)
                    if connection:
                        connections.append(connection)
            result = {
                "status": "completed",
                "createdNotes": created_notes,
                "updatedNotes": [],
                "deletedNoteIds": [],
                "connections": connections,
                "disconnections": [],
                "skipped": skipped,
            }
            await _emit(event_emitter, "tool_completed", {
                "name": name,
                "status": result["status"],
                "result": _compact_tool_result_for_event(result),
            })
            return result

        if name in {"create_canvas_artifact", "update_canvas_artifact"}:
            creating = name == "create_canvas_artifact"
            refused: str | None = None
            if not _quotes_question(tool_input.get("researcherRequest"), req.question):
                refused = (
                    "Only make or change an artifact when the researcher asks for it in this message; quote their "
                    "words in researcherRequest. Otherwise offer it in one line."
                )
            note_id = str(tool_input.get("noteId") or "").strip()
            existing = None if creating else artifacts_by_id.get(note_id)
            if not refused and not creating and existing is None:
                refused = "artifact_not_found"
            if not refused and not creating and "html" not in tool_input and not existing.get("html"):
                refused = "artifact_html_unavailable"
            if not refused and creating and len(artifacts_by_id) >= MAX_ARTIFACTS_PER_CANVAS:
                refused = f"artifact_limit_reached ({MAX_ARTIFACTS_PER_CANVAS} per canvas)"
            artifact = None
            if not refused:
                artifact, refused = build_artifact(tool_input, resolve_current_paper_id, existing)
            if refused or artifact is None:
                result = {"status": "skipped", "reason": refused or "invalid_artifact"}
                await _emit(event_emitter, "tool_completed", {"name": name, "status": "skipped", "result": result})
                return result
            connections: list[dict[str, str]] = []
            skipped: list[dict[str, str]] = []
            if creating:
                note_id = f"note-artifact-{uuid4().hex[:12]}"
                note = {"id": note_id, "text": artifact["title"], "kind": "artifact", "color": "paper", "artifact": artifact}
                artifacts_by_id[note_id] = artifact
                # Connections are checked against notes the agent knows; the artifact note is one of them now.
                notes_by_id[note_id] = {"id": note_id, "text": artifact["title"], "kind": "field_note", "color": "paper"}
                raw_ids = tool_input.get("connectToPaperIds") if isinstance(tool_input.get("connectToPaperIds"), list) else []
                for paper_id in raw_ids[:5]:
                    connection = add_note_connection(note_id, paper_id, "about", skipped)
                    if connection:
                        connections.append(connection)
                notes_by_id.pop(note_id, None)
                created, updated = [note], []
            else:
                artifacts_by_id[note_id] = artifact
                created, updated = [], [{"noteId": note_id, "patch": {"text": artifact["title"], "artifact": artifact}}]
            result = {
                "status": "completed",
                "artifactId": note_id,
                "createdNotes": created,
                "updatedNotes": updated,
                "deletedNoteIds": [],
                "connections": connections,
                "disconnections": [],
                "skipped": skipped,
            }
            await _emit(event_emitter, "tool_completed", {
                "name": name,
                "status": result["status"],
                "result": _compact_tool_result_for_event(result),
            })
            return result

        if name == "read_canvas_artifact":
            note_id = str(tool_input.get("noteId") or "").strip()
            artifact = artifacts_by_id.get(note_id)
            if artifact is None:
                result = {"status": "error", "message": "artifact_not_found"}
            elif not artifact.get("html"):
                result = {"status": "error", "message": "This artifact has not been saved yet; try again in a moment."}
            else:
                result = {"status": "completed", "artifactId": note_id, **artifact}
            await _emit(event_emitter, "tool_completed", {
                "name": name,
                "status": result["status"],
                "result": {"status": result["status"]},
            })
            return result

        if name == "update_timeline_notes":
            updated_notes: list[dict[str, Any]] = []
            deleted_note_ids: list[str] = []
            connections: list[dict[str, str]] = []
            disconnections: list[dict[str, str]] = []
            skipped: list[dict[str, str]] = []
            raw_updates = tool_input.get("updates") if isinstance(tool_input.get("updates"), list) else []
            for raw_update in raw_updates[:10]:
                if not isinstance(raw_update, dict):
                    skipped.append({"noteId": "<unknown>", "reason": "invalid_note_update"})
                    continue
                note_id = str(raw_update.get("noteId") or "").strip()
                note = notes_by_id.get(note_id)
                if not note:
                    skipped.append({"noteId": note_id or "<unknown>", "reason": "note_not_found"})
                    continue
                patch: dict[str, str] = {}
                if "text" in raw_update:
                    text = str(raw_update.get("text") or "").strip()
                    if not text:
                        skipped.append({"noteId": note_id, "reason": "empty_note_text"})
                    else:
                        patch["text"] = text[:12_000]
                if "kind" in raw_update:
                    if raw_update["kind"] in NOTE_KINDS:
                        patch["kind"] = raw_update["kind"]
                    else:
                        skipped.append({"noteId": note_id, "reason": "invalid_note_kind"})
                if "color" in raw_update:
                    if raw_update["color"] in NOTE_COLORS:
                        patch["color"] = raw_update["color"]
                    else:
                        skipped.append({"noteId": note_id, "reason": "invalid_note_color"})
                if not patch:
                    continue
                note.update(patch)
                updated_notes.append({"noteId": note_id, "patch": patch})

            raw_deletions = tool_input.get("deleteNoteIds") if isinstance(tool_input.get("deleteNoteIds"), list) else []
            for raw_note_id in raw_deletions[:10]:
                note_id = str(raw_note_id or "").strip()
                if note_id not in notes_by_id:
                    skipped.append({"noteId": note_id or "<unknown>", "reason": "note_not_found"})
                    continue
                del notes_by_id[note_id]
                note_connections[:] = [connection for connection in note_connections if connection["noteId"] != note_id]
                deleted_note_ids.append(note_id)

            raw_connections = tool_input.get("connections") if isinstance(tool_input.get("connections"), list) else []
            for raw_connection in raw_connections[:15]:
                if not isinstance(raw_connection, dict):
                    skipped.append({"noteId": "<unknown>", "reason": "invalid_note_connection"})
                    continue
                note_id = str(raw_connection.get("noteId") or "").strip()
                connection = add_note_connection(note_id, raw_connection.get("paperId"), raw_connection.get("relation"), skipped)
                if connection:
                    connections.append(connection)

            raw_disconnections = tool_input.get("disconnections") if isinstance(tool_input.get("disconnections"), list) else []
            for raw_connection in raw_disconnections[:15]:
                if not isinstance(raw_connection, dict):
                    skipped.append({"noteId": "<unknown>", "reason": "invalid_note_connection"})
                    continue
                note_id = str(raw_connection.get("noteId") or "").strip()
                canonical_paper_id = resolve_current_paper_id(raw_connection.get("paperId"))
                if note_id not in notes_by_id:
                    skipped.append({"noteId": note_id or "<unknown>", "reason": "note_not_found"})
                    continue
                if not canonical_paper_id:
                    skipped.append({"noteId": note_id, "reason": "paper_not_in_timeline"})
                    continue
                before = len(note_connections)
                note_connections[:] = [
                    connection
                    for connection in note_connections
                    if not (
                        connection["noteId"] == note_id
                        and _normalize_openalex_id(connection["paperId"]) == _normalize_openalex_id(canonical_paper_id)
                    )
                ]
                if len(note_connections) == before:
                    skipped.append({"noteId": note_id, "reason": "note_connection_not_found"})
                    continue
                disconnections.append({"noteId": note_id, "paperId": canonical_paper_id})

            result = {
                "status": "completed",
                "createdNotes": [],
                "updatedNotes": updated_notes,
                "deletedNoteIds": deleted_note_ids,
                "connections": connections,
                "disconnections": disconnections,
                "skipped": skipped,
            }
            await _emit(event_emitter, "tool_completed", {
                "name": name,
                "status": result["status"],
                "result": _compact_tool_result_for_event(result),
            })
            return result

        requested_paper_id = str(tool_input.get("paperId") or primary_paper_id or "")
        paper = _paper_by_id(papers, requested_paper_id)
        canonical_paper_id = paper.get("openalexId") if paper else requested_paper_id

        if name in {"check_paper_access", "retrieve_paper_content", "search_paper_content"} and not paper:
            result = {"status": "error", "message": "Tool requested a paper that is not present in this graph."}
            await _emit(event_emitter, "tool_completed", {"name": name, "status": "error", "result": result})
            return result

        if name == "check_paper_access":
            result = await PaperAccessChecker().check(canonical_paper_id)
            await _emit(event_emitter, "tool_completed", {
                "name": name,
                "status": result.get("accessStatus") or result.get("status") or "completed",
                "result": _compact_tool_result_for_event(result),
            })
            return result

        if name == "retrieve_paper_content":
            if not _allows_paper_retrieval(req.question, tool_input, pending_action, canonical_paper_id):
                result = {
                    "status": "needs_confirmation",
                    "requiresConfirmation": True,
                    "message": "Please confirm that you want me to access and index the complete paper.",
                    "paperId": canonical_paper_id,
                }
                await _emit(event_emitter, "tool_completed", {"name": name, "status": result["status"], "result": result})
                return result
            try:
                result = await PaperIngestionService().ingest(canonical_paper_id, paper, billing_ip=actor.usage_key)
            except IngestionError as exc:
                result = {
                    "status": "unavailable" if exc.code in {"access_provider_failed", "no_extractable_text"} else "error",
                    "message": str(exc),
                    "errorCode": exc.code,
                    "paperId": canonical_paper_id,
                }
            await _emit(event_emitter, "tool_completed", {
                "name": name,
                "status": result.get("status") or "completed",
                "result": _compact_tool_result_for_event(result),
            })
            return result

        if name == "search_paper_content":
            if retrieval is None:
                result = {"status": "error", "message": "Paper retrieval requires a saved graph context."}
            else:
                query = str(tool_input.get("query") or req.question).strip()[:1000]
                try:
                    search_result = await retrieval.search_paper(canonical_paper_id, query, limit=6, billing_ip=actor.usage_key)
                    result = {
                        "status": "completed",
                        **search_result,
                        "citations": _tool_citations(search_result),
                    }
                except RetrievalError as exc:
                    result = {"status": "error", "message": str(exc)}
            await _emit(event_emitter, "tool_completed", {
                "name": name,
                "status": result.get("status") or "completed",
                "result": _compact_tool_result_for_event(result),
            })
            if result.get("citations"):
                await _emit(event_emitter, "citations", {"citations": result["citations"]})
            return result

        if name == "search_graph_paper_content":
            if retrieval is None:
                result = {"status": "error", "message": "Graph retrieval requires a saved graph context."}
            else:
                query = str(tool_input.get("query") or req.question).strip()[:1000]
                try:
                    search_result = await retrieval.search_graph(
                        [str(paper.get("openalexId")) for paper in papers if paper.get("openalexId")],
                        query,
                        limit=6,
                        billing_ip=actor.usage_key,
                    )
                    result = {
                        "status": "completed",
                        **search_result,
                        "citations": _tool_citations(search_result),
                    }
                except RetrievalError as exc:
                    result = {"status": "error", "message": str(exc)}
            await _emit(event_emitter, "tool_completed", {
                "name": name,
                "status": result.get("status") or "completed",
                "result": _compact_tool_result_for_event(result),
            })
            if result.get("citations"):
                await _emit(event_emitter, "citations", {"citations": result["citations"]})
            return result

        if name == "retrieve_graph_context":
            query = str(tool_input.get("query") or req.question).strip()[:1_000]
            result = {
                "status": "completed",
                **retrieve_graph_context(
                    graph_data,
                    papers,
                    query,
                    notes=list(notes_by_id.values()),
                    note_connections=note_connections,
                ),
            }
            await _emit(event_emitter, "tool_completed", {
                "name": name,
                "status": result["status"],
                "result": _compact_tool_result_for_event(result),
            })
            return result

        result = {"status": "error", "message": "Unknown tool requested."}
        await _emit(event_emitter, "tool_completed", {"name": name, "status": "error", "result": result})
        return result

    # One message may spend at most the fixed per-message ceiling, and never more than is left today.
    turn_budget_micro_usd = round(settings.agent_turn_budget_usd * 1_000_000)
    remaining_micro_usd: int | None = None
    try:
        usage_summary = await limiter.get_summary(actor.usage_key)
        remaining_micro_usd = round(float(usage_summary["remaining"]) * 1_000_000)
    except HTTPException:
        logger.warning("Usage summary unavailable; using the per-message ceiling alone")
    if remaining_micro_usd is not None:
        # Nothing left today: do not start a model call at all.
        if remaining_micro_usd <= 0:
            raise HTTPException(status_code=429, detail="Today's usage limit is used up. It resets tomorrow.")
        turn_budget_micro_usd = min(turn_budget_micro_usd, remaining_micro_usd)

    try:
        await _emit(event_emitter, "status", {"message": "Thinking"})
        result = await _llm.chat_about_timeline_agentic(
            papers,
            req.question.strip(),
            tool_runner=run_global_tool,
            text_emitter=(
                (lambda text: _emit(event_emitter, "text_delta", {"text": text}))
                if event_emitter
                else None
            ),
            ip=actor.usage_key,
            history=context.history if context else None,
            summary=context.summary if context else None,
            mentioned_paper_ids=mentioned_paper_ids,
            pending_action=pending_action,
            timeline_note_index=timeline_note_index,
            artifact_index=artifact_index,
            canvas_edges=(
                [edge.model_dump() for edge in req.edges]
                if req.edges is not None
                else _edges_between(_canvas_edges_from_graph(graph_data), papers)
            )[:MAX_CANVAS_EDGES_IN_PROMPT],
            known_candidates=_known_candidates_from_context(context, set(paper_by_normalized_id)),
            canvas_details=req.canvas.model_dump() if req.canvas else None,
            paper_colors={
                resolved: str(item.get("borderColor"))
                for item in raw_node_color_context
                if item.get("borderColor") and (resolved := resolve_current_paper_id(item.get("paperId")))
            },
            budget_micro_usd=turn_budget_micro_usd,
            max_iterations=settings.agent_max_iterations,
        )
    except LLMParseError as e:
        logger.warning("Timeline chat failed for %s papers", len(req.papers), exc_info=e)
        raise HTTPException(status_code=502, detail="Timeline chat service returned an invalid response.") from e
    except Exception as e:
        logger.warning("Timeline chat upstream failed for %s papers", len(req.papers), exc_info=e)
        raise HTTPException(status_code=502, detail="Timeline chat service is currently unavailable.") from e

    result["highlightedPaperIds"] = [
        paper_id for paper_id in (result.get("highlightedPaperIds") or [])
        if paper_id in valid_ids
    ][:5]
    if result.get("text") and not result.get("textStreamed"):
        await _emit(event_emitter, "text_delta", {"text": result["text"]})
    if result.get("citations"):
        await _emit(event_emitter, "citations", {"citations": result["citations"]})

    if context and memory and req.userId:
        tool_uses = result.get("toolUses") or []
        if result.get("highlightedPaperIds"):
            tool_uses.append({
                "name": "global_response",
                "highlightedPaperIds": result.get("highlightedPaperIds") or [],
            })
        try:
            assistant = await memory.append(
                context,
                req.userId,
                "assistant",
                result.get("text") or "",
                tool_uses=tool_uses,
                citations=result.get("citations") or [],
            )
            result["sessionId"] = context.session["id"]
            try:
                await memory.maybe_summarize(
                    context,
                    req.userId,
                    int(assistant["sequence_number"]),
                    _llm,
                    actor.usage_key,
                )
            except SupabaseAPIError as exc:
                logger.warning("Global chat summary update failed", exc_info=exc)
        except SupabaseAPIError as exc:
            logger.warning("Global assistant message persistence failed", exc_info=exc)
            raise HTTPException(status_code=502, detail="Chat response could not be saved.") from exc

    await _emit(event_emitter, "message_completed", {"response": result})
    return result


async def _global_chat_event_stream(req: GlobalChatRequest, actor: Actor) -> AsyncIterator[str]:
    queue: asyncio.Queue[tuple[str, dict[str, Any]] | None] = asyncio.Queue(maxsize=64)

    async def emit(event_type: str, payload: dict[str, Any]) -> None:
        await queue.put((event_type, payload))

    async def run() -> None:
        try:
            await _run_global_chat(req, actor, emit)
        except HTTPException as exc:
            await emit("error", {"detail": exc.detail, "statusCode": exc.status_code})
        except Exception:
            logger.exception("Streaming global chat failed")
            await emit("error", {"detail": "Chat failed.", "statusCode": 500})
        finally:
            await queue.put(None)

    task = asyncio.create_task(run())
    try:
        while True:
            item = await queue.get()
            if item is None:
                break
            yield _sse(item[0], item[1])
    finally:
        if not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task


@router.post("/graphs/{graph_id}/chat/session", response_model=ChatSessionResponse)
async def open_chat_session(graph_id: str, req: ChatSessionRequest, actor: Actor = Depends(current_actor)):
    req = owned_by(req, actor)
    try:
        _, _, _, context = await _load_persistent_context(
            graph_id,
            req.userId,
            req.scope,
            req.paperOpenalexId.upper() if req.paperOpenalexId else None,
            message_limit=100,
            session_id=req.sessionId if req.scope == "graph" else None,
        )
        return ChatSessionResponse(**serialize_chat_context(context))
    except SupabaseAPIError as exc:
        logger.warning("Chat session restore failed for graph_id=%r", graph_id, exc_info=exc)
        raise HTTPException(status_code=502, detail="Chat history is currently unavailable.") from exc


def _chat_tab(session: dict[str, Any]) -> ChatTab:
    return ChatTab(
        sessionId=session["id"],
        title=session.get("title"),
        createdAt=session["created_at"],
        updatedAt=session["updated_at"],
    )


async def _require_owned_graph(db: SupabaseClient, graph_id: str, user_id: str) -> None:
    if not await db.get_graph(graph_id, user_id):
        raise HTTPException(status_code=404, detail="Graph not found.")


@router.get("/graphs/{graph_id}/chats", response_model=list[ChatTab])
async def list_chats(graph_id: str, actor: Actor = Depends(current_actor)):
    """The agent chats on a canvas, oldest first. A canvas with none gets its first one here."""
    userId = actor.id
    try:
        db = _db()
        await _require_owned_graph(db, graph_id, userId)
        sessions = await db.list_graph_chat_sessions(graph_id, userId)
        if not sessions:
            await default_graph_chat_session(db, graph_id, userId)
            sessions = await db.list_graph_chat_sessions(graph_id, userId)
        return [_chat_tab(session) for session in sessions]
    except SupabaseAPIError as exc:
        logger.warning("Chat list failed for graph_id=%r", graph_id, exc_info=exc)
        raise HTTPException(status_code=502, detail="Chats are currently unavailable.") from exc


@router.post("/graphs/{graph_id}/chats", response_model=ChatTab, status_code=201)
async def create_chat(graph_id: str, req: ChatTabCreateRequest, actor: Actor = Depends(current_actor)):
    req = owned_by(req, actor)
    try:
        db = _db()
        await _require_owned_graph(db, graph_id, req.userId)
        if len(await db.list_graph_chat_sessions(graph_id, req.userId)) >= MAX_CHATS_PER_CANVAS:
            raise HTTPException(status_code=409, detail=f"A canvas can hold up to {MAX_CHATS_PER_CANVAS} chats.")
        return _chat_tab(await db.create_graph_chat_session(graph_id, req.userId))
    except SupabaseAPIError as exc:
        logger.warning("Chat creation failed for graph_id=%r", graph_id, exc_info=exc)
        raise HTTPException(status_code=502, detail="A new chat could not be started.") from exc


@router.delete("/graphs/{graph_id}/chats/{session_id}", status_code=204)
async def delete_chat(graph_id: str, session_id: str, actor: Actor = Depends(current_actor)):
    userId = actor.id
    try:
        db = _db()
        await _require_owned_graph(db, graph_id, userId)
        await db.delete_graph_chat_session(graph_id, userId, session_id)
    except SupabaseAPIError as exc:
        logger.warning("Chat deletion failed for graph_id=%r", graph_id, exc_info=exc)
        raise HTTPException(status_code=502, detail="The chat could not be closed.") from exc


@router.post("/chat", response_model=ChatResponse)
async def chat(req: ChatRequest, actor: Actor = Depends(current_actor)):
    if not req.question.strip():
        raise HTTPException(status_code=400, detail="question required")

    result = await _run_paper_chat(owned_by(req, actor), actor)

    try:
        return ChatResponse(**result)
    except ValidationError as e:
        logger.warning("Paper chat produced invalid payload for paper_id=%r", req.paperId, exc_info=e)
        raise HTTPException(status_code=502, detail="Chat service returned an invalid payload.") from e


@router.post("/chat/stream")
async def chat_stream(req: ChatRequest, actor: Actor = Depends(current_actor)):
    if not req.question.strip():
        raise HTTPException(status_code=400, detail="question required")
    return StreamingResponse(
        _paper_chat_event_stream(owned_by(req, actor), actor),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-store",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/chat/global/suggestions", response_model=list[str])
async def suggest_questions(papers: list[PaperSummary], actor: Actor = Depends(current_actor)):
    if not papers:
        return []
    if len(papers) > MAX_TIMELINE_PAPERS:
        raise HTTPException(status_code=400, detail=f"At most {MAX_TIMELINE_PAPERS} papers are allowed.")
    await limiter.claim_request(actor, "chat_global_suggestions")
    try:
        return await _llm.suggest_timeline_questions([p.model_dump() for p in papers], ip=actor.usage_key)
    except LLMParseError as e:
        logger.warning("Timeline suggestion generation failed for %s papers", len(papers), exc_info=e)
        return []


@router.post("/chat/global", response_model=GlobalChatResponse)
async def chat_global(req: GlobalChatRequest, actor: Actor = Depends(current_actor)):
    if not req.question.strip():
        raise HTTPException(status_code=400, detail="question required")

    result = await _run_global_chat(owned_by(req, actor), actor)

    try:
        return GlobalChatResponse(**result)
    except ValidationError as e:
        logger.warning("Timeline chat produced invalid payload for %s papers", len(req.papers), exc_info=e)
        raise HTTPException(status_code=502, detail="Timeline chat service returned an invalid payload.") from e


@router.post("/chat/global/stream")
async def chat_global_stream(req: GlobalChatRequest, actor: Actor = Depends(current_actor)):
    if not req.question.strip():
        raise HTTPException(status_code=400, detail="question required")
    return StreamingResponse(
        _global_chat_event_stream(owned_by(req, actor), actor),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-store",
            "X-Accel-Buffering": "no",
        },
    )
