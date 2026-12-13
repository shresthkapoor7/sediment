import unittest
import uuid
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException

from app.routers import persistence
from app.services.canvas_authors import fold_authors

ME = str(uuid.uuid4())


def event(via="ui", actor=ME, **keys):
    return {"via": via, "actorId": actor, "actorName": "Ada", "app": "Claude" if via == "mcp" else None, "isClaude": via == "mcp", **keys}


class FoldAuthorsTests(unittest.TestCase):
    def via(self, events):
        return {key: "+".join(author["via"] for author in authors) for key, authors in fold_authors(events, ME).items()}

    def test_first_adder_keeps_an_item_added_twice(self):
        self.assertEqual(self.via([event("mcp", added=["paper:W1"]), event("ui", added=["paper:W1"])]), {"paper:W1": "mcp"})

    def test_removed_then_added_again_belongs_to_the_new_adder(self):
        self.assertEqual(self.via([event("mcp", added=["paper:W1"]), event(removed=["paper:W1"]), event("agent", added=["paper:W1"])]),
                         {"paper:W1": "agent"})

    def test_undo_brings_an_item_back_with_its_original_author(self):
        events = [event("mcp", added=["note:n1"]), event(removed=["note:n1"]), event(present=["note:n1", "paper:W9"])]
        self.assertEqual(self.via(events), {"note:n1": "mcp"})

    def test_undoing_an_add_to_an_empty_canvas_clears_it(self):
        self.assertEqual(self.via([event("agent", added=["paper:W1"]), event(present=[])]), {})

    def test_paper_ids_match_in_any_form(self):
        self.assertEqual(self.via([event("mcp", added=["paper:W1"]), event(removed=["paper:https://openalex.org/w1"])]), {})

    def test_says_whether_it_was_the_viewer(self):
        authors = fold_authors([event("mcp", added=["note:a"]), event("mcp", actor="other", added=["note:b"])], ME)
        self.assertEqual((authors["note:a"][0]["isYou"], authors["note:b"][0]["isYou"]), (True, False))

    def test_a_note_lists_everyone_who_wrote_it_once(self):
        events = [event(added=["note:a"], texts={"note:a": "empty"}), event(texts={"note:a": "mine"}), event("agent", texts={"note:a": "better"}), event(texts={"note:a": "best"})]
        self.assertEqual(self.via(events), {"note:a": "ui+agent"})

    def test_a_note_rewritten_and_deleted_at_once_is_gone(self):
        self.assertEqual(self.via([event(added=["note:a"], texts={"note:a": "x"}), event("agent", removed=["note:a"], texts={"note:a": "y"})]), {})
        self.assertEqual(self.via([event("agent", added=["note:a"], removed=["note:a"], texts={"note:a": "y"})]), {})

    def test_undoing_a_rewrite_gives_the_note_back(self):
        events = [event(added=["note:a"], texts={"note:a": "mine"}), event("agent", texts={"note:a": "better"}),
                  event(present=["note:a"], texts={"note:a": "mine"})]
        self.assertEqual(self.via(events), {"note:a": "ui"})
        self.assertEqual(self.via(events + [event(present=["note:a"], texts={"note:a": "better"})]), {"note:a": "ui+agent"})

    def test_undo_and_redo_give_back_the_authors_of_the_state_they_return_to(self):
        events = [event("mcp", version=1, added=["paper:W1"]), event(version=2, opId="del", removed=["paper:W1"]),
                  event(version=2, opId="add", added=["paper:W1"])]
        back = lambda to: event(version=3, present=["paper:W1"], to=to)
        self.assertEqual(self.via([*events, back("v:1")]), {"paper:W1": "mcp"})  # two steps at once
        self.assertEqual(self.via([*events, back("v:1"), back("add")]), {"paper:W1": "ui"})
        self.assertEqual(self.via([*events, back("add")]), {"paper:W1": "ui"})  # undoing a move
        self.assertEqual(self.via([*events, back("v:0")]), {})  # on the canvas before the log began

    def test_undoing_to_between_two_edits_of_one_save(self):
        events = [event("mcp", version=1, added=["note:a"], texts={"note:a": "x"}), event(version=2, opId="A", texts={"note:a": "A"}),
                  event(version=2, opId="P", added=["paper:W1"]), event(version=2, opId="B", texts={"note:a": "B"})]
        undo = event(version=3, present=["note:a", "paper:W1"], texts={"note:a": "A"}, to="P")
        self.assertEqual(self.via([*events, undo]), {"note:a": "mcp+ui", "paper:W1": "ui"})

    def test_undoing_to_a_text_written_twice(self):
        events = [event(opId="1", added=["note:a"], texts={"note:a": "A"}), event("agent", opId="2", texts={"note:a": "B"}), event(opId="3", texts={"note:a": "A"})]
        for to, expected in (("1", "ui"), ("3", "ui+agent")):
            self.assertEqual(self.via([*events, event(present=["note:a"], texts={"note:a": "A"}, to=to)]), {"note:a": expected})

    def test_a_restored_version_has_the_authors_of_that_time(self):
        events = [event(at=1, added=["note:a"], texts={"note:a": "A"}), event("agent", at=2, texts={"note:a": "B"}), event(at=3, texts={"note:a": "A"})]
        for time, expected in ((1, "ui"), (3, "ui+agent")):
            restore = event(at=9, restoredFrom=time, present=["note:a"], texts={"note:a": "A"})
            self.assertEqual(self.via([*events, restore]), {"note:a": expected})

    def test_a_version_from_before_the_log_has_no_known_authors(self):
        events = [event("agent", at=5, texts={"note:a": "B"}), event(at=9, restoredFrom=1, present=["note:a"], texts={"note:a": "A"})]
        self.assertEqual(self.via(events), {})

    def test_edits_from_before_signing_in_are_the_viewers(self):
        authors = fold_authors([event(actor="browser-id", actorKind="browser", added=["note:a"])], ME)
        self.assertTrue(authors["note:a"][0]["isYou"])


class AuthorsRouteTests(unittest.IsolatedAsyncioTestCase):
    async def test_someone_elses_canvas_is_not_found(self):
        db = AsyncMock()
        db.rpc.return_value = None
        with patch.object(persistence, "get_db", return_value=db), self.assertRaises(HTTPException) as caught:
            await persistence.get_graph_authors(str(uuid.uuid4()), userId=ME)
        self.assertEqual(caught.exception.status_code, 404)


if __name__ == "__main__":
    unittest.main()
