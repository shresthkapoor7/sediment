"""Who added each paper and wrote each note on a canvas, worked out from its operation log."""

from __future__ import annotations

from typing import Any


def item_key(key: str) -> str:
    """Agents may name a paper by its full OpenAlex URL or in lower case; the canvas stores the bare ID."""
    kind, _, value = key.partition(":")
    return f"paper:{value.rsplit('/', 1)[-1].upper()}" if kind == "paper" else key


def fold_authors(events: list[dict[str, Any]], viewer_id: str) -> dict[str, dict[str, Any]]:
    """Replays the events from `canvas_author_events` into `{item key: author}`.

    Whoever added an item keeps it until it is removed and added again, except that rewriting a note's text makes it
    the rewriter's (moving or recolouring does not). Undo and redo are not authorship: what they bring back still
    belongs to whoever added or wrote it.
    """
    current: dict[str, dict[str, Any]] = {}
    removed: dict[str, dict[str, Any]] = {}
    # (note key, hash of its text) -> who wrote that text.
    written: dict[tuple[str, str], dict[str, Any]] = {}

    for event in events:
        texts = event.get("texts") or {}
        if event.get("present") is not None:
            present = {item_key(key) for key in event["present"] if key}
            for key in [key for key in current if key not in present]:
                removed[key] = current.pop(key)
            for key in [key for key in removed if key in present]:
                current[key] = removed.pop(key)
            for key, text in texts.items():
                if author := written.get((key, text)):
                    current[key] = author
            continue
        for key in event.get("removed") or []:
            if key and (author := current.pop(item_key(key), None)):
                removed[item_key(key)] = author
        author = {
            "via": event["via"],
            # Browser edits were made before signing in, by the person who then claimed the canvas.
            "isYou": event.get("actorId") == viewer_id or event.get("actorKind") == "browser",
            "name": event.get("actorName"),
            "avatar": event.get("actorAvatar"),
            "app": event.get("app"),
            "isClaude": bool(event.get("isClaude")),
        }
        added = {item_key(key) for key in event.get("added") or [] if key}
        for key in added:
            if key in current:
                continue
            current[key] = author
            removed.pop(key, None)
            if key in texts:
                written.setdefault((key, texts[key]), author)
        for key, text in texts.items():
            if key not in added:
                current[key] = author
                written.setdefault((key, text), author)
    return current
