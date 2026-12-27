"""Artifacts: small HTML pages (charts, diagrams, interactive explainers) kept as a kind of canvas note.

Nothing here ever runs an artifact. The server only checks and stores its text. The researcher's browser shows it in a
sandboxed frame with no network access and no access to the app (see `frontend/src/lib/artifact.ts`), so the checks
here are about size and well-formed sources, not about making the HTML itself safe.
"""
from __future__ import annotations

from collections.abc import Callable
from typing import Any
from urllib.parse import urlparse

ARTIFACT_KIND = "artifact"
# Generating HTML costs output tokens, so artifacts stay small: this is a few thousand tokens.
MAX_ARTIFACT_HTML_CHARS = 30_000
MAX_ARTIFACT_TITLE_CHARS = 120
MAX_ARTIFACT_DESCRIPTION_CHARS = 400
MAX_ARTIFACT_SOURCES = 12
MAX_ARTIFACT_SOURCE_LABEL_CHARS = 200
MAX_ARTIFACT_URL_CHARS = 500
MAX_ARTIFACTS_PER_CANVAS = 12


def is_artifact_note(note: object) -> bool:
    return isinstance(note, dict) and (note.get("kind") == ARTIFACT_KIND or isinstance(note.get("artifact"), dict))


def _clean(value: object, limit: int) -> str:
    return " ".join(str(value or "").split())[:limit]


def _safe_url(value: object) -> str | None:
    url = str(value or "").strip()
    if not url or len(url) > MAX_ARTIFACT_URL_CHARS:
        return None
    parsed = urlparse(url)
    return url if parsed.scheme in {"http", "https"} and parsed.netloc else None


def clean_sources(
    raw_sources: object, resolve_paper_id: Callable[[object], str | None],
) -> tuple[list[dict[str, str]], list[str]]:
    """Keeps sources that name a canvas paper or an http(s) link. Returns them and the reasons others were dropped."""
    sources: list[dict[str, str]] = []
    problems: list[str] = []
    for raw in raw_sources if isinstance(raw_sources, list) else []:
        if len(sources) >= MAX_ARTIFACT_SOURCES:
            problems.append("too_many_sources")
            break
        if not isinstance(raw, dict):
            problems.append("invalid_source")
            continue
        label = _clean(raw.get("label"), MAX_ARTIFACT_SOURCE_LABEL_CHARS)
        source: dict[str, str] = {}
        if raw.get("paperId"):
            paper_id = resolve_paper_id(raw.get("paperId"))
            if not paper_id:
                problems.append("source_paper_not_on_canvas")
                continue
            source["paperId"] = paper_id
        if raw.get("url"):
            url = _safe_url(raw.get("url"))
            if not url:
                problems.append("source_url_not_http")
                continue
            source["url"] = url
        if not source or not label:
            problems.append("source_needs_label_and_paper_or_url")
            continue
        sources.append({"label": label, **source})
    return sources, problems


def build_artifact(
    raw: dict[str, Any], resolve_paper_id: Callable[[object], str | None], existing: dict[str, Any] | None = None,
) -> tuple[dict[str, Any] | None, str | None]:
    """The artifact a create or update asks for, or the reason it is refused. `existing` fills fields left out."""
    base = existing or {}
    title = _clean(raw.get("title"), MAX_ARTIFACT_TITLE_CHARS) if "title" in raw else str(base.get("title") or "")
    description = (
        _clean(raw.get("description"), MAX_ARTIFACT_DESCRIPTION_CHARS) if "description" in raw
        else str(base.get("description") or "")
    )
    html = str(raw.get("html") or "") if "html" in raw else str(base.get("html") or "")
    if "sources" in raw:
        sources, problems = clean_sources(raw.get("sources"), resolve_paper_id)
        if problems and not sources:
            return None, f"no usable sources ({', '.join(sorted(set(problems)))})"
    else:
        sources = list(base.get("sources") or [])
    if not title:
        return None, "missing_title"
    if not html.strip():
        return None, "missing_html"
    if len(html) > MAX_ARTIFACT_HTML_CHARS:
        return None, f"html_too_long (limit {MAX_ARTIFACT_HTML_CHARS} characters, got {len(html)})"
    if not sources:
        return None, "missing_sources"
    return {"title": title, "description": description, "html": html, "sources": sources}, None


def artifacts_from_graph(graph_data: object) -> dict[str, dict[str, Any]]:
    """The artifacts saved on a canvas, by note id."""
    notes = graph_data.get("notes") if isinstance(graph_data, dict) else None
    found: dict[str, dict[str, Any]] = {}
    for note_id, note in (notes.items() if isinstance(notes, dict) else []):
        if is_artifact_note(note) and isinstance(note.get("artifact"), dict):
            found[str(note_id)] = note["artifact"]
    return found
