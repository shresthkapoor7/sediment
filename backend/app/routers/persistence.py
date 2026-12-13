import logging
import secrets
import uuid
from typing import Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile

from ..config import settings as app_settings
from ..db.supabase import SupabaseAPIError, SupabaseClient, SupabaseConfigError
from ..services.special_notes import (
    SPECIAL_NOTE_BUCKET,
    SPECIAL_NOTE_SIGNED_URL_TTL_SECONDS,
    classify_special_note_upload,
    format_special_note_storage_quota,
    redact_special_notes_from_shared_graph_data,
)
from ..services.canvas_authors import author_of, fold_authors
from ..models import (
    CanvasAuthorsResponse,
    CanvasDetailsResponse,
    CanvasVersion,
    CanvasVersionData,
    CanvasVersionsResponse,
    CommitCanvasOpsRequest,
    CommitCanvasOpsResponse,
    GraphListItem,
    GraphListResponse,
    GraphRecord,
    SaveGraphRequest,
    SharedGraphRecord,
    ShareGraphResponse,
    SpecialNoteFile,
    SpecialNoteFileListResponse,
    SpecialNoteFileUrl,
    UpdateCanvasDetailsRequest,
    UpdateGraphRequest,
    UserRecord,
    UserUpsertRequest,
)

from ..actor import Actor, current_actor, current_actor_id, owned_by
router = APIRouter()
logger = logging.getLogger(__name__)


def _normalise_uuid(value: str, field_name: str) -> str:
    try:
        return str(uuid.UUID(value.strip()))
    except (AttributeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=f"{field_name} must be a valid UUID.") from exc


def get_db() -> SupabaseClient:
    try:
        return SupabaseClient()
    except SupabaseConfigError as e:
        logger.error("Supabase configuration error", exc_info=e)
        raise HTTPException(status_code=503, detail="Persistence service is not configured.") from e


def to_graph_record(row: dict) -> GraphRecord:
    return GraphRecord(
        id=row["id"],
        userId=row["user_id"],
        query=row["query"],
        data=row["data"],
        metadata=row.get("metadata") or {},
        seedPaperId=row.get("seed_paper_id"),
        isPublic=row.get("is_public", False),
        shareId=row.get("share_id"),
        createdAt=row["created_at"],
        updatedAt=row["updated_at"],
        version=row.get("version") or 0,
    )


def to_special_note_file(row: dict) -> SpecialNoteFile:
    return SpecialNoteFile(
        id=row["id"],
        filename=row["original_filename"],
        mediaType=row["media_type"],
        fileType=row["file_kind"],
        sizeBytes=row["size_bytes"],
        createdAt=row["created_at"],
    )


@router.post("/users", response_model=UserRecord)
async def upsert_user(req: UserUpsertRequest, actor: Actor = Depends(current_actor)):
    req = req.model_copy(update={"id": actor.id})
    if not req.id.strip():
        raise HTTPException(status_code=400, detail="id required")

    try:
        row = await get_db().upsert_user(req.id.strip())
    except SupabaseAPIError as e:
        logger.warning("User upsert failed", exc_info=e)
        raise HTTPException(status_code=502, detail="Persistence service is currently unavailable.") from e

    return UserRecord(**row)


@router.post("/graphs", response_model=GraphRecord)
async def create_graph(req: SaveGraphRequest, actor: Actor = Depends(current_actor)):
    req = owned_by(req, actor)
    if not req.userId.strip():
        raise HTTPException(status_code=400, detail="userId required")
    if not req.query.strip():
        raise HTTPException(status_code=400, detail="query required")

    payload = {
        "user_id": req.userId.strip(),
        "query": req.query.strip(),
        "data": req.data,
        "metadata": req.metadata.model_dump(),
        "seed_paper_id": req.seedPaperId,
    }

    try:
        db = get_db()
        await db.upsert_user(req.userId.strip())
        row = await db.create_graph(payload)
    except SupabaseAPIError as e:
        logger.warning("Graph create failed", exc_info=e)
        raise HTTPException(status_code=502, detail="Failed to save graph.") from e

    return to_graph_record(row)


@router.patch("/graphs/{graph_id}", response_model=GraphRecord)
async def update_graph(graph_id: str, req: UpdateGraphRequest, actor: Actor = Depends(current_actor)):
    req = owned_by(req, actor)
    if not req.userId.strip():
        raise HTTPException(status_code=400, detail="userId required")

    payload = {}
    if req.query is not None:
        query = req.query.strip()
        if not query:
            raise HTTPException(status_code=400, detail="query required")
        payload["query"] = query
    if req.data is not None:
        payload["data"] = req.data
    if req.metadata is not None:
        payload["metadata"] = req.metadata.model_dump()
    if req.seedPaperId is not None:
        payload["seed_paper_id"] = req.seedPaperId

    try:
        row = await get_db().update_graph(graph_id, req.userId.strip(), payload)
    except SupabaseAPIError as e:
        logger.warning("Graph update failed for graph_id=%r", graph_id, exc_info=e)
        raise HTTPException(status_code=502, detail="Failed to update graph.") from e

    if not row:
        raise HTTPException(status_code=404, detail="graph not found")

    return to_graph_record(row)


@router.patch("/graphs/{graph_id}/details", response_model=CanvasDetailsResponse)
async def update_graph_details(graph_id: str, req: UpdateCanvasDetailsRequest, userId: str = Depends(current_actor_id)):
    """Sets the title, the description or both without touching the rest of the canvas's metadata."""
    graph = _normalise_uuid(graph_id, "graphId")
    owner = _normalise_uuid(userId, "userId")
    patch: dict[str, str] = {}
    # Marked as the researcher's own, so the in-app agent does not replace it later.
    if req.title is not None:
        patch.update(title=req.title, titleSetBy="user")
    if req.description is not None:
        patch.update(description=req.description, descriptionSetBy="user")
    if not patch:
        raise HTTPException(status_code=400, detail="title or description required")
    try:
        metadata = await get_db().rpc("update_graph_metadata", {"p_graph_id": graph, "p_user_id": owner, "p_patch": patch})
    except SupabaseAPIError as e:
        logger.warning("Canvas details update failed for graph_id=%r", graph_id, exc_info=e)
        raise HTTPException(status_code=502, detail="Failed to update the canvas.") from e
    if not isinstance(metadata, dict):
        raise HTTPException(status_code=404, detail="graph not found")
    return CanvasDetailsResponse(title=metadata.get("title") or "", description=metadata.get("description") or "")


@router.post("/graphs/{graph_id}/ops/commit", response_model=CommitCanvasOpsResponse)
async def commit_canvas_ops(graph_id: str, req: CommitCanvasOpsRequest, actor: Actor = Depends(current_actor)):
    """Stores the result of a batch of canvas operations if the canvas is still at `baseVersion`, and logs them.

    409 means someone else changed the canvas first: the caller reloads, re-applies its operations and retries.
    """
    graph = _normalise_uuid(graph_id, "graphId")
    owner = _normalise_uuid(actor.id, "userId")
    # The source is taken from the token, not the request: OAuth-client tokens are MCP, nothing else may claim it.
    via = "mcp" if actor.client_id else ("ui" if req.via == "mcp" else req.via)
    try:
        version = await get_db().rpc("commit_canvas_ops", {
            "p_graph_id": graph, "p_user_id": owner, "p_base_version": req.baseVersion, "p_data": req.data,
            "p_ops": req.ops, "p_actor_kind": actor.kind, "p_actor_id": actor.id, "p_via": via,
            "p_batch_id": str(req.batchId) if req.batchId else None, "p_client_id": actor.client_id,
        })
    except SupabaseAPIError as e:
        logger.warning("Canvas commit failed for graph_id=%r", graph_id, exc_info=e)
        raise HTTPException(status_code=502, detail="Failed to save the canvas.") from e
    if isinstance(version, list):
        version = version[0] if version else None
    if not isinstance(version, dict):
        raise HTTPException(status_code=409, detail="The canvas changed; reload and try again.")
    return CommitCanvasOpsResponse(version=int(version["version"]), duplicate=bool(version.get("duplicate")))


@router.get("/graphs/{graph_id}/authors", response_model=CanvasAuthorsResponse)
async def get_graph_authors(graph_id: str, userId: str = Depends(current_actor_id)):
    """Who added each paper and note, for the marks on the canvas."""
    graph = _normalise_uuid(graph_id, "graphId")
    owner = _normalise_uuid(userId, "userId")
    try:
        events = await get_db().rpc("canvas_author_events", {"p_graph_id": graph, "p_user_id": owner})
    except SupabaseAPIError as e:
        logger.warning("Canvas authors failed for graph_id=%r", graph_id, exc_info=e)
        raise HTTPException(status_code=502, detail="Failed to load who added what.") from e
    if events is None:
        raise HTTPException(status_code=404, detail="graph not found")
    return CanvasAuthorsResponse(items=fold_authors(events, owner))


@router.get("/graphs/{graph_id}/versions", response_model=CanvasVersionsResponse)
async def list_graph_versions(graph_id: str, userId: str = Depends(current_actor_id)):
    """The canvas's version history, newest first, without the canvases themselves."""
    graph = _normalise_uuid(graph_id, "graphId")
    owner = _normalise_uuid(userId, "userId")
    try:
        rows = await get_db().rpc("list_canvas_versions", {"p_graph_id": graph, "p_user_id": owner})
    except SupabaseAPIError as e:
        logger.warning("Canvas versions failed for graph_id=%r", graph_id, exc_info=e)
        raise HTTPException(status_code=502, detail="Failed to load the version history.") from e
    if rows is None:
        raise HTTPException(status_code=404, detail="graph not found")
    return CanvasVersionsResponse(items=[
        CanvasVersion(id=row["id"], version=row["version"], startedAt=row["startedAt"], endedAt=row["endedAt"], restoredFrom=row.get("restoredFrom"),
                      author=author_of(row, owner) if row.get("via") else None)
        for row in rows
    ])


@router.get("/graphs/{graph_id}/versions/{version_id}", response_model=CanvasVersionData)
async def get_graph_version(
    graph_id: str, version_id: int, version: Optional[int] = None, userId: str = Depends(current_actor_id),
):
    """The canvas of one version. With `version`, only if it still holds that version of the canvas."""
    graph = _normalise_uuid(graph_id, "graphId")
    owner = _normalise_uuid(userId, "userId")
    try:
        data = await get_db().rpc("get_canvas_version", {
            "p_graph_id": graph, "p_user_id": owner, "p_version_id": version_id, "p_version": version,
        })
    except SupabaseAPIError as e:
        logger.warning("Canvas version failed for graph_id=%r version_id=%r", graph_id, version_id, exc_info=e)
        raise HTTPException(status_code=502, detail="Failed to load this version.") from e
    if not isinstance(data, dict):
        raise HTTPException(status_code=404, detail="version not found")
    return CanvasVersionData(data=data)


@router.post("/graphs/{graph_id}/share", response_model=ShareGraphResponse)
async def share_graph(graph_id: str, userId: str = Depends(current_actor_id)):
    if not userId.strip():
        raise HTTPException(status_code=400, detail="userId required")

    try:
        db = get_db()
        existing = await db.get_graph(graph_id, userId.strip())
    except SupabaseAPIError as e:
        logger.warning("Graph lookup failed before share for graph_id=%r", graph_id, exc_info=e)
        raise HTTPException(status_code=502, detail="Failed to load graph.") from e

    if not existing:
        raise HTTPException(status_code=404, detail="graph not found")

    share_id = existing.get("share_id") or secrets.token_urlsafe(6)

    if not existing.get("share_id"):
        try:
            updated = await db.share_graph(graph_id, userId.strip(), share_id)
        except SupabaseAPIError as e:
            logger.warning("Graph share failed for graph_id=%r", graph_id, exc_info=e)
            raise HTTPException(status_code=502, detail="Failed to create share link.") from e

        if not updated or updated.get("share_id") != share_id:
            raise HTTPException(status_code=502, detail="failed to persist share link")

    app_url = getattr(app_settings, "app_url", "").rstrip("/")
    share_url = f"{app_url}/s/{share_id}" if app_url else f"/s/{share_id}"

    return ShareGraphResponse(shareId=share_id, shareUrl=share_url)


@router.get("/share/{share_id}", response_model=SharedGraphRecord)
async def get_shared_graph(share_id: str):
    try:
        row = await get_db().get_graph_by_share_id(share_id)
    except SupabaseAPIError as e:
        logger.warning("Shared graph lookup failed for share_id=%r", share_id, exc_info=e)
        raise HTTPException(status_code=502, detail="Failed to load shared graph.") from e

    if not row:
        raise HTTPException(status_code=404, detail="shared graph not found")

    return SharedGraphRecord(
        id=row["id"],
        query=row["query"],
        data=redact_special_notes_from_shared_graph_data(row["data"]),
        metadata=row.get("metadata") or {},
        seedPaperId=row.get("seed_paper_id"),
        isPublic=row.get("is_public", True),
        shareId=row.get("share_id"),
        createdAt=row["created_at"],
        updatedAt=row["updated_at"],
    )


@router.get("/graphs", response_model=GraphListResponse)
async def list_graphs(
    userId: str = Depends(current_actor_id),
    limit: int = Query(10, ge=1, le=50),
    offset: int = Query(0, ge=0),
):
    if not userId.strip():
        raise HTTPException(status_code=400, detail="userId required")

    fetch_limit = limit + 1
    try:
        rows = await get_db().list_graphs(userId.strip(), limit=fetch_limit, offset=offset)
    except SupabaseAPIError as e:
        logger.warning("Graph list failed", exc_info=e)
        raise HTTPException(status_code=502, detail="Failed to list graphs.") from e

    page_rows = rows[:limit]
    return GraphListResponse(
        items=[
            GraphListItem(
                id=row["id"],
                query=row["query"],
                seedPaperId=row.get("seed_paper_id"),
                metadata=row.get("metadata") or {},
                createdAt=row["created_at"],
                updatedAt=row["updated_at"],
            )
            for row in page_rows
        ],
        hasMore=len(rows) > limit,
        nextOffset=offset + len(page_rows) if len(rows) > limit else None,
    )


@router.get("/graphs/{graph_id}", response_model=GraphRecord)
async def get_graph(graph_id: str, userId: str = Depends(current_actor_id)):
    if not userId.strip():
        raise HTTPException(status_code=400, detail="userId required")

    try:
        row = await get_db().get_graph(graph_id, userId.strip())
    except SupabaseAPIError as e:
        logger.warning("Graph fetch failed for graph_id=%r", graph_id, exc_info=e)
        raise HTTPException(status_code=502, detail="Failed to load graph.") from e

    if not row:
        raise HTTPException(status_code=404, detail="graph not found")

    return to_graph_record(row)


@router.get("/graphs/{graph_id}/special-notes", response_model=SpecialNoteFileListResponse)
async def list_special_note_files(graph_id: str, userId: str = Depends(current_actor_id)):
    user_id = _normalise_uuid(userId, "userId")
    graph_id = _normalise_uuid(graph_id, "graphId")
    try:
        db = get_db()
        graph = await db.get_graph(graph_id, user_id)
        if not graph:
            raise HTTPException(status_code=404, detail="graph not found")
        rows = await db.list_special_note_files(graph_id, user_id)
        used_bytes = await db.get_special_note_storage_usage(user_id)
    except SupabaseAPIError as e:
        logger.warning("Special note list failed for graph_id=%r", graph_id, exc_info=e)
        raise HTTPException(status_code=502, detail="Failed to load special notes.") from e

    return SpecialNoteFileListResponse(
        items=[to_special_note_file(row) for row in rows],
        usedBytes=used_bytes,
        limitBytes=app_settings.special_note_storage_quota_bytes,
    )


@router.post("/graphs/{graph_id}/special-notes", response_model=SpecialNoteFile, status_code=201)
async def upload_special_note_file(
    graph_id: str,
    userId: str = Depends(current_actor_id),
    file: UploadFile = File(...),
):
    user_id = _normalise_uuid(userId, "userId")
    graph_id = _normalise_uuid(graph_id, "graphId")
    try:
        try:
            db = get_db()
            graph = await db.get_graph(graph_id, user_id)
        except SupabaseAPIError as e:
            logger.warning("Special note graph lookup failed for graph_id=%r", graph_id, exc_info=e)
            raise HTTPException(status_code=502, detail="Failed to load graph.") from e
        if not graph:
            raise HTTPException(status_code=404, detail="graph not found")
        content = await file.read(app_settings.special_note_storage_quota_bytes + 1)
    finally:
        await file.close()

    if not content:
        raise HTTPException(status_code=400, detail="Choose a non-empty file.")
    if len(content) > app_settings.special_note_storage_quota_bytes:
        raise HTTPException(
            status_code=413,
            detail=f"A special note file cannot exceed {format_special_note_storage_quota(app_settings.special_note_storage_quota_bytes)}.",
        )

    try:
        filename, extension, file_kind, media_type = classify_special_note_upload(file.filename or "", content)
    except ValueError as e:
        raise HTTPException(status_code=415, detail=str(e)) from e

    file_id = str(uuid.uuid4())
    storage_path = f"{user_id}/{file_id}{extension}"
    reservation = {
        "p_graph_id": graph_id,
        "p_user_id": user_id,
        "p_storage_path": storage_path,
        "p_original_filename": filename,
        "p_media_type": media_type,
        "p_file_kind": file_kind,
        "p_size_bytes": len(content),
    }
    try:
        row = await db.reserve_special_note_file(reservation)
    except SupabaseAPIError as e:
        if e.sqlstate == "22023":
            quota = format_special_note_storage_quota(app_settings.special_note_storage_quota_bytes)
            raise HTTPException(status_code=409, detail=f"Your {quota} special note storage is full. Delete a previous special note to add this file.") from e
        if e.sqlstate == "P0002":
            raise HTTPException(status_code=404, detail="graph not found") from e
        logger.warning("Special note reservation failed for graph_id=%r", graph_id, exc_info=e)
        raise HTTPException(status_code=502, detail="Failed to reserve special note storage.") from e

    try:
        await db.upload_storage_object(SPECIAL_NOTE_BUCKET, storage_path, content, media_type)
    except Exception as e:
        logger.warning("Special note upload failed for file_id=%r", file_id, exc_info=e)
        try:
            await db.delete_storage_object(SPECIAL_NOTE_BUCKET, storage_path)
        except Exception:
            logger.exception("Could not remove failed special note storage object for file_id=%r", file_id)
        try:
            await db.delete_special_note_file(graph_id, user_id, file_id)
        except Exception:
            logger.exception("Could not release failed special note reservation for file_id=%r", file_id)
        raise HTTPException(status_code=502, detail="Failed to upload special note file.") from e

    return to_special_note_file(row)


@router.get("/graphs/{graph_id}/special-notes/{file_id}/url", response_model=SpecialNoteFileUrl)
async def get_special_note_file_url(graph_id: str, file_id: str, userId: str = Depends(current_actor_id)):
    user_id = _normalise_uuid(userId, "userId")
    graph_id = _normalise_uuid(graph_id, "graphId")
    file_id = _normalise_uuid(file_id, "fileId")
    try:
        db = get_db()
        row = await db.get_special_note_file(graph_id, user_id, file_id)
        if not row:
            raise HTTPException(status_code=404, detail="special note file not found")
        url = await db.create_storage_signed_url(
            SPECIAL_NOTE_BUCKET,
            row["storage_path"],
            SPECIAL_NOTE_SIGNED_URL_TTL_SECONDS,
        )
    except SupabaseAPIError as e:
        logger.warning("Special note URL request failed for file_id=%r", file_id, exc_info=e)
        raise HTTPException(status_code=502, detail="Failed to open special note file.") from e
    return SpecialNoteFileUrl(url=url)


@router.delete("/graphs/{graph_id}/special-notes/{file_id}", status_code=204)
async def delete_special_note_file(graph_id: str, file_id: str, userId: str = Depends(current_actor_id)):
    user_id = _normalise_uuid(userId, "userId")
    graph_id = _normalise_uuid(graph_id, "graphId")
    file_id = _normalise_uuid(file_id, "fileId")
    try:
        db = get_db()
        row = await db.delete_special_note_file(graph_id, user_id, file_id)
    except SupabaseAPIError as e:
        logger.warning("Special note deletion failed for file_id=%r", file_id, exc_info=e)
        raise HTTPException(status_code=502, detail="Failed to delete special note file.") from e
    if not row:
        raise HTTPException(status_code=404, detail="special note file not found")

    try:
        await db.delete_storage_object(SPECIAL_NOTE_BUCKET, row["storage_path"])
    except SupabaseAPIError:
        logger.exception("Special note storage object cleanup failed for file_id=%r", file_id)


@router.delete("/graphs/{graph_id}", status_code=204)
async def delete_graph(graph_id: str, userId: str = Depends(current_actor_id)):
    if not userId.strip():
        raise HTTPException(status_code=400, detail="userId required")

    try:
        db = get_db()
        row = await db.soft_delete_graph(graph_id, userId.strip())
        if row:
            special_note_files = await db.delete_special_note_files_for_graph(graph_id, userId.strip())
            for special_note_file in special_note_files:
                try:
                    await db.delete_storage_object(SPECIAL_NOTE_BUCKET, special_note_file["storage_path"])
                except SupabaseAPIError:
                    logger.exception(
                        "Special note storage cleanup failed while deleting graph_id=%r file_id=%r",
                        graph_id,
                        special_note_file["id"],
                    )
    except SupabaseAPIError as e:
        logger.warning("Graph deletion failed for graph_id=%r", graph_id, exc_info=e)
        raise HTTPException(status_code=502, detail="Failed to delete graph.") from e

    if not row:
        raise HTTPException(status_code=404, detail="graph not found")
