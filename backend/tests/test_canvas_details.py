import unittest
import uuid
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException

from app.models import UpdateCanvasDetailsRequest
from app.routers import persistence

ME = str(uuid.uuid4())
GRAPH = str(uuid.uuid4())


class CanvasDetailsTests(unittest.IsolatedAsyncioTestCase):
    async def update(self, result, **fields):
        db = AsyncMock()
        db.rpc.return_value = result
        with patch.object(persistence, "get_db", return_value=db):
            return await persistence.update_graph_details(GRAPH, UpdateCanvasDetailsRequest(**fields), userId=ME), db

    async def test_sends_only_what_was_given(self):
        result, db = await self.update({"title": "New", "description": "Kept"}, title="New")
        self.assertEqual(db.rpc.await_args.args[1]["p_patch"], {"title": "New", "titleSetBy": "user"})
        self.assertEqual((result.title, result.description), ("New", "Kept"))

    async def test_an_empty_description_clears_it(self):
        _, db = await self.update({}, description="")
        self.assertEqual(db.rpc.await_args.args[1]["p_patch"], {"description": "", "descriptionSetBy": "user"})

    async def test_the_agents_choice_is_marked_as_its_own(self):
        _, db = await self.update({}, title="New", setBy="agent")
        self.assertEqual(db.rpc.await_args.args[1]["p_patch"], {"title": "New", "titleSetBy": "agent"})

    async def test_nothing_to_change_and_unknown_canvas(self):
        for result, fields, status in (({}, {}, 400), (None, {"title": "x"}, 404)):
            with self.assertRaises(HTTPException) as caught:
                await self.update(result, **fields)
            self.assertEqual(caught.exception.status_code, status)


if __name__ == "__main__":
    unittest.main()
