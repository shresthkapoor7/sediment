import unittest
import uuid
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException

from app.routers import persistence

ME = str(uuid.uuid4())
GRAPH = str(uuid.uuid4())
AT = "2026-12-12T10:00:00+00:00"


class VersionRouteTests(unittest.IsolatedAsyncioTestCase):
    def db(self, result):
        db = AsyncMock()
        db.rpc.return_value = result
        return patch.object(persistence, "get_db", return_value=db)

    async def test_lists_who_made_each_version(self):
        rows = [
            {"id": 3, "version": 30, "startedAt": AT, "endedAt": AT, "restoredFrom": AT, "via": "ui", "actorKind": "account", "actorId": ME, "actorName": "Ada"},
            {"id": 2, "version": 20, "startedAt": AT, "endedAt": AT, "via": "mcp", "actorKind": "account", "actorId": ME, "app": "Claude", "isClaude": True},
            {"id": 1, "version": 10, "startedAt": AT, "endedAt": AT, "via": None, "actorKind": None, "actorId": None},
        ]
        with self.db(rows):
            items = (await persistence.list_graph_versions(GRAPH, userId=ME)).items
        self.assertEqual([(item.id, item.version) for item in items], [(3, 30), (2, 20), (1, 10)])
        self.assertEqual((items[0].restoredFrom, items[0].author.name, items[0].author.isYou), (AT, "Ada", True))
        self.assertTrue(items[1].author.isClaude)
        self.assertIsNone(items[2].author)

    async def test_someone_elses_history_is_not_found(self):
        for call in (persistence.list_graph_versions(GRAPH, userId=ME), persistence.get_graph_version(GRAPH, 1, userId=ME)):
            with self.db(None), self.assertRaises(HTTPException) as caught:
                await call
            self.assertEqual(caught.exception.status_code, 404)

    async def test_returns_the_canvas_of_a_version(self):
        with self.db({"nodes": {}}):
            self.assertEqual((await persistence.get_graph_version(GRAPH, 7, userId=ME)).data, {"nodes": {}})


if __name__ == "__main__":
    unittest.main()
