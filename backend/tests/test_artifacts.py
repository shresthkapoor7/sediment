from __future__ import annotations

import unittest
from unittest.mock import AsyncMock, patch

from app.actor import Actor
from app.models import GlobalChatRequest
from app.routers.chat import chat_global
from app.services.artifacts import MAX_ARTIFACT_HTML_CHARS, build_artifact, clean_sources, is_artifact_note
from app.services.llm import _input_without_html, _result_without_artifact_html

ON_CANVAS = {"W1": "https://openalex.org/W1"}


def resolve(paper_id: object) -> str | None:
    return ON_CANVAS.get(str(paper_id).rsplit("/", 1)[-1])


class ArtifactRulesTests(unittest.TestCase):
    def test_sources_must_name_a_canvas_paper_or_an_http_link(self) -> None:
        sources, problems = clean_sources([
            {"label": "On canvas", "paperId": "W1"},
            {"label": "Elsewhere", "paperId": "W9"},
            {"label": "Script", "url": "javascript:alert(1)"},
            {"label": "Link", "url": "https://example.org/data"},
            {"label": "", "url": "https://example.org"},
        ], resolve)
        self.assertEqual(sources, [
            {"label": "On canvas", "paperId": "https://openalex.org/W1"},
            {"label": "Link", "url": "https://example.org/data"},
        ])
        self.assertEqual(set(problems), {"source_paper_not_on_canvas", "source_url_not_http", "source_needs_label_and_paper_or_url"})

    def test_an_artifact_needs_a_title_html_and_a_source(self) -> None:
        base = {"title": "Timeline", "html": "<svg></svg>", "sources": [{"label": "A", "paperId": "W1"}]}
        self.assertIsNotNone(build_artifact(base, resolve)[0])
        self.assertEqual(build_artifact({**base, "sources": []}, resolve)[1], "missing_sources")
        self.assertEqual(build_artifact({**base, "html": " "}, resolve)[1], "missing_html")
        too_long = build_artifact({**base, "html": "x" * (MAX_ARTIFACT_HTML_CHARS + 1)}, resolve)[1]
        self.assertTrue(too_long.startswith("html_too_long"))

    def test_an_update_keeps_what_it_leaves_out(self) -> None:
        existing = {"title": "Old", "description": "d", "html": "<p>old</p>", "sources": [{"label": "A", "paperId": "https://openalex.org/W1"}]}
        artifact, problem = build_artifact({"title": "New"}, resolve, existing)
        self.assertIsNone(problem)
        self.assertEqual(artifact, {**existing, "title": "New"})

    def test_the_model_is_not_sent_its_own_html_again(self) -> None:
        result = {
            "status": "completed",
            "createdNotes": [{"id": "n", "artifact": {"title": "T", "html": "<p>big</p>", "sources": []}}],
            "updatedNotes": [],
        }
        self.assertNotIn("html", _result_without_artifact_html(result)["createdNotes"][0]["artifact"])
        self.assertEqual(result["createdNotes"][0]["artifact"]["html"], "<p>big</p>")
        self.assertEqual(_input_without_html({"html": "abcd"})["html"], "<4 characters>")
        read = {"status": "completed", "html": "<p>kept</p>"}
        self.assertIs(_result_without_artifact_html(read), read)


class ArtifactToolTests(unittest.IsolatedAsyncioTestCase):
    async def _run(self, question: str, calls) -> None:
        async def answer(_papers, _question, **kwargs):
            await calls(kwargs["tool_runner"], kwargs)
            return {"text": "Done.", "highlightedPaperIds": [], "suggestion": None, "toolUses": [], "citations": []}

        req = GlobalChatRequest(
            papers=[{"openalexId": "https://openalex.org/W1", "title": "Paper", "year": 2020, "summary": ""}],
            question=question,
            artifactContext=[{"id": "note-artifact-1", "title": "Existing chart", "description": ""}],
        )
        actor = Actor(kind="browser", id="00000000-0000-0000-0000-000000000002", ip="127.0.0.1")
        with patch("app.routers.chat.limiter.claim_request", AsyncMock()):
            with patch("app.routers.chat._llm.chat_about_timeline_agentic", AsyncMock(side_effect=answer)):
                await chat_global(req, actor)

    async def test_an_artifact_is_made_only_when_the_message_asks(self) -> None:
        tool = {
            "title": "Citations by year", "description": "Counts per year", "html": "<svg></svg>",
            "sources": [{"label": "Paper", "paperId": "W1"}], "connectToPaperIds": ["W1"],
        }

        async def calls(run, kwargs):
            refused = await run("create_canvas_artifact", {**tool, "researcherRequest": "make me a chart"})
            self.assertEqual(refused["status"], "skipped")
            made = await run("create_canvas_artifact", {**tool, "researcherRequest": "chart of citations"})
            self.assertEqual(made["status"], "completed")
            note = made["createdNotes"][0]
            self.assertEqual(note["kind"], "artifact")
            self.assertEqual(note["artifact"]["sources"], [{"label": "Paper", "paperId": "https://openalex.org/W1"}])
            self.assertEqual(made["connections"][0]["paperId"], "https://openalex.org/W1")
            self.assertEqual([item["title"] for item in kwargs["artifact_index"]], ["Existing chart"])

        await self._run("Can you draw a chart of citations by year?", calls)

    async def test_an_artifact_without_saved_html_cannot_be_changed_without_new_html(self) -> None:
        async def calls(run, _kwargs):
            result = await run("update_canvas_artifact", {"noteId": "note-artifact-1", "title": "Renamed", "researcherRequest": "rename it"})
            self.assertEqual(result["status"], "skipped")
            missing = await run("update_canvas_artifact", {"noteId": "nope", "researcherRequest": "rename it"})
            self.assertEqual(missing["reason"], "artifact_not_found")

        await self._run("rename it to Renamed", calls)


class ArtifactNoteTests(unittest.TestCase):
    def test_artifact_notes_are_recognised(self) -> None:
        self.assertTrue(is_artifact_note({"kind": "artifact"}))
        self.assertTrue(is_artifact_note({"artifact": {}}))
        self.assertFalse(is_artifact_note({"kind": "todo"}))


class ArtifactResponseTests(unittest.TestCase):
    def test_a_reply_that_made_an_artifact_validates(self) -> None:
        from app.models import GlobalChatResponse

        artifact = {"title": "T", "description": "", "html": "<p>x</p>", "sources": [{"label": "A", "paperId": "W1"}]}
        response = GlobalChatResponse(text="Done.", noteChanges=[{
            "createdNotes": [{"id": "note-artifact-1", "text": "T", "kind": "artifact", "color": "paper", "artifact": artifact}],
            "updatedNotes": [{"noteId": "note-artifact-1", "patch": {"text": "T", "artifact": artifact}}],
        }])
        self.assertEqual(response.noteChanges[0].createdNotes[0].artifact.title, "T")
