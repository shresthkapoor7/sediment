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
