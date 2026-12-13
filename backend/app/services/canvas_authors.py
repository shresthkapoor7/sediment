"""Who added each paper and note on a canvas, worked out from its operation log."""

from __future__ import annotations

from typing import Any


def item_key(key: str) -> str:
    """Agents may name a paper by its full OpenAlex URL or in lower case; the canvas stores the bare ID."""
    kind, _, value = key.partition(":")
    return f"paper:{value.rsplit('/', 1)[-1].upper()}" if kind == "paper" else key


def fold_authors(events: list[dict[str, Any]], viewer_id: str) -> dict[str, dict[str, Any]]:
    """Replays the events from `canvas_author_events` into `{item key: author}`.

    Whoever added an item keeps it until it is removed and added again. Undo and redo are not authorship: an item
    they bring back still belongs to whoever added it first.
    """
    current: dict[str, dict[str, Any]] = {}
    removed: dict[str, dict[str, Any]] = {}

    for event in events:
        if event.get("present") is not None:
            present = {item_key(key) for key in event["present"] if key}
            for key in [key for key in current if key not in present]:
                removed[key] = current.pop(key)
            for key in [key for key in removed if key in present]:
                current[key] = removed.pop(key)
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
        for key in event.get("added") or []:
            if key:
                current.setdefault(item_key(key), author)
                removed.pop(item_key(key), None)
    return current
