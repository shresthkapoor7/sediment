"""Who added each paper and wrote each note on a canvas, worked out from its operation log."""

from __future__ import annotations

from typing import Any, NamedTuple


def item_key(key: str) -> str:
    """Agents may name a paper by its full OpenAlex URL or in lower case; the canvas stores the bare ID."""
    kind, _, value = key.partition(":")
    return f"paper:{value.rsplit('/', 1)[-1].upper()}" if kind == "paper" else key


Authors = list[dict[str, Any]]


def _joined(authors: Authors, author: dict[str, Any]) -> Authors:
    return authors if author in authors else [*authors, author]


def author_of(event: dict[str, Any], viewer_id: str) -> dict[str, Any]:
    """The person, agent or app behind a row of the operation log or version history."""
    return {
        "via": event["via"],
        # Browser edits were made before signing in, by the person who then claimed the canvas.
        "isYou": event.get("actorId") == viewer_id or event.get("actorKind") == "browser",
        "name": event.get("actorName"),
        "avatar": event.get("actorAvatar"),
        "app": event.get("app"),
        "isClaude": bool(event.get("isClaude")),
    }


class _State(NamedTuple):
    """Who had worked on what after one operation."""
    at: float
    version: int
    op_id: str | None
    authors: dict[str, Authors]


def _state(event: dict[str, Any], current: dict[str, Authors]) -> _State:
    return _State(event.get("at") or 0, event.get("version") or 0, event.get("opId"), dict(current))


def _target(event: dict[str, Any], states: list[_State]) -> dict[str, Authors] | None:
    """The authors of the canvas a restore put back, or None when it doesn't say which one (or isn't in the log)."""
    time, to = event.get("restoredFrom"), event.get("to")
    if time is not None:
        found = (state for state in reversed(states) if state.at <= time)
    elif to and to.startswith("v:") and to[2:].isdigit():
        version = int(to[2:])
        # Nothing logged by then: whatever was on the canvas has no known authors.
        return next((state.authors for state in reversed(states) if state.version <= version), {})
    elif to:
        found = (state for state in reversed(states) if state.op_id == to)
    else:
        return None
    return next((state.authors for state in found), None)


def fold_authors(events: list[dict[str, Any]], viewer_id: str) -> dict[str, Authors]:
    """Replays the events from `canvas_author_events` into `{item key: everyone who worked on it, first to last}`.

    Working on an item means adding it or writing a note's text; moving or recolouring does not count. Removing an item
    and adding it again starts over. Undo, redo and restoring a version are not work: what they bring back has the
    authors it had then.
    """
    current: dict[str, Authors] = {}
    removed: dict[str, Authors] = {}
    # (note key, hash of its text) -> its authors when it said that.
    written: dict[tuple[str, str], Authors] = {}
    states: list[_State] = []

    for event in events:
        texts = event.get("texts") or {}
        if event.get("present") is not None:
            present = {item_key(key) for key in event["present"] if key}
            for key in [key for key in current if key not in present]:
                removed[key] = current.pop(key)
            for key in [key for key in removed if key in present]:
                current[key] = removed.pop(key)
            target = _target(event, states)
            if target is not None:
                current = {key: authors for key, authors in target.items() if key in present}
            else:
                for key, text in texts.items():
                    if (key, text) in written:
                        current[key] = written[(key, text)]
            states.append(_state(event, current))
            continue
        gone = {item_key(key) for key in event.get("removed") or [] if key}
        for key in gone:
            if authors := current.pop(key, None):
                removed[key] = authors
        author = author_of(event, viewer_id)
        added = {item_key(key) for key in event.get("added") or [] if key}
        for key in {key for key in added if not (key in gone and key.startswith("note:"))} - current.keys():
            current[key] = [author]
            removed.pop(key, None)
            if key in texts:
                written[(key, texts[key])] = current[key]
        for key, text in texts.items():
            # One operation can rewrite a note and delete it; the deletion comes last.
            if key not in added and key not in gone:
                current[key] = _joined(current.get(key, []), author)
                written[(key, text)] = current[key]
        states.append(_state(event, current))
    return current
