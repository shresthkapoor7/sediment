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
    authors: dict[str, Authors]
    texts: dict[str, str]  # hash of each note's text


def _put_back(event: dict[str, Any], states: list[_State], at: int, logged: set[str]) -> int | None:
    """Which earlier (undo) or later (redo) state a whole-canvas restore returned to, or None if it matches none."""
    present = {item_key(key) for key in event["present"] if key}
    texts = event.get("texts") or {}

    def matches(state: _State) -> bool:
        # Items older than the log are in no state until someone works on them, so they can't be compared.
        return present & logged == state.authors.keys() & logged and all(texts.get(key, text) == text for key, text in state.texts.items())

    # `at` first: undoing a move leaves every item and text as it was.
    if event.get("redo"):
        order = [at, *range(at + 1, len(states))]
    else:
        order = [at, *range(at - 1, -1, -1), *range(at + 1, len(states))]
    return next((index for index in order if matches(states[index])), None)


def fold_authors(events: list[dict[str, Any]], viewer_id: str) -> dict[str, Authors]:
    """Replays the events from `canvas_author_events` into `{item key: everyone who worked on it, first to last}`.

    Working on an item means adding it or writing a note's text; moving or recolouring does not count. Removing an item
    and adding it again starts over. Undo, redo and restoring a version are not work: what they bring back has the
    authors it had then.
    """
    current: dict[str, Authors] = {}
    current_texts: dict[str, str] = {}
    removed: dict[str, Authors] = {}
    # (note key, hash of its text) -> its authors when it said that.
    written: dict[tuple[str, str], Authors] = {}
    logged: set[str] = set()
    # The states undo and redo step through, and where they are now; and every state by time, for restored versions.
    states = [_State({}, {})]
    at = 0
    timeline: list[tuple[float, _State]] = []

    for event in events:
        texts = event.get("texts") or {}
        if event.get("present") is not None:
            present = {item_key(key) for key in event["present"] if key}
            restored_from = event.get("restoredFrom")
            state = None
            stepped = None
            if restored_from is not None:
                state = next((state for time, state in reversed(timeline) if time <= restored_from), None)
            else:
                stepped = _put_back(event, states, at, logged)
                state = states[stepped] if stepped is not None else None
            for key in [key for key in current if key not in present]:
                removed[key] = current.pop(key)
            for key in [key for key in removed if key in present]:
                current[key] = removed.pop(key)
            if state is not None:
                current.update({key: authors for key, authors in state.authors.items() if key in present})
            else:
                # Not a state seen here (changes by others were merged in): go by each note's text.
                for key, text in texts.items():
                    if (key, text) in written:
                        current[key] = written[(key, text)]
            current_texts = {key: text for key, text in texts.items() if key in current}
            if stepped is not None:
                at = stepped
            else:
                states = [*states[:at + 1], _State(dict(current), dict(current_texts))]
                at += 1
            timeline.append((event.get("at") or 0, _State(dict(current), dict(current_texts))))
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
        logged |= added
        current_texts = {key: text for key, text in {**current_texts, **texts}.items() if key in current}
        state = _State(dict(current), current_texts)
        # A new change after undoing drops what could have been redone.
        del states[at + 1:]
        states.append(state)
        at += 1
        timeline.append((event.get("at") or 0, state))
    return current
