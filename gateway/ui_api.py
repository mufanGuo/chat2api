"""Backend for the modern UI preview.

The browser never receives the login token. All upstream calls are made here
using the existing gateway session and proxy configuration.
"""

import asyncio
import base64
from collections import defaultdict
import hashlib
import json
import logging
import mimetypes
import os
import re
import secrets
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from fastapi import HTTPException, Request
from fastapi.responses import FileResponse, RedirectResponse, Response, StreamingResponse
from starlette.background import BackgroundTask

from app import app
from api.chat2api import process
from chatgpt.authorization import verify_token
from chatgpt.fp import get_fp
from gateway.login import login_html, set_login_cookie, valid_login_token
from gateway.reverseProxy import get_real_req_token
from utils.Client import Client
from utils.configs import chatgpt_base_url_list
from utils.retry import async_retry


DIST = Path("ui_dist").resolve()
UI_DATA = Path("ui_data").resolve()
PREVIEW_HEADERS = {
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "same-origin",
}
CONVERSATION_ID = re.compile(r"^[0-9a-fA-F-]{36}$")
FILE_ID = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
_loopback_server = None
_handoffs: dict[str, tuple[str, float]] = {}
_task_tokens: dict[str, str] = {}
_task_worker_handle = None
_images_cache: dict[str, tuple[float, list]] = {}
_request_times: dict[str, list[float]] = defaultdict(list)
logger = logging.getLogger(__name__)


def _rate_limit(token: str, kind: str, *, count: int, seconds: int):
    key = f"{hashlib.sha256(token.encode()).hexdigest()}:{kind}"
    now = time.time()
    recent = [stamp for stamp in _request_times[key] if stamp > now - seconds]
    if len(recent) >= count:
        raise HTTPException(status_code=429, detail="请求过于频繁，请稍后重试")
    recent.append(now)
    _request_times[key] = recent


async def _json_object(request: Request):
    try:
        body = await request.json()
    except ValueError:
        raise HTTPException(status_code=400, detail="请求格式无效")
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="请求格式无效")
    return body


@contextmanager
def _library_db():
    UI_DATA.mkdir(mode=0o700, exist_ok=True)
    UI_DATA.chmod(0o700)
    connection = sqlite3.connect(UI_DATA / "library.sqlite3")
    (UI_DATA / "library.sqlite3").chmod(0o600)
    try:
        connection.execute("CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, account TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL)")
        connection.execute("CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, account TEXT NOT NULL, title TEXT NOT NULL, prompt TEXT NOT NULL, interval_minutes INTEGER NOT NULL, next_run INTEGER NOT NULL, enabled INTEGER NOT NULL, last_run INTEGER, last_status TEXT, last_result TEXT)")
        yield connection
        connection.commit()
    finally:
        connection.close()


async def _account_key(request: Request) -> str:
    _session(request)
    profile = await _upstream(request, "backend-api/me", params={})
    identity = profile.get("id") or profile.get("user_id") or profile.get("email")
    if not identity:
        raise HTTPException(status_code=502, detail="无法确认当前账号")
    return hashlib.sha256(str(identity).encode()).hexdigest()


def _task_dict(row):
    return dict(zip(("id", "title", "prompt", "interval_minutes", "next_run", "enabled", "last_run", "last_status", "last_result"), row))


async def _execute_task(task_id: str, account: str, token: str):
    with _library_db() as db:
        row = db.execute("SELECT prompt FROM tasks WHERE id=? AND account=?", (task_id, account)).fetchone()
    if not row:
        return
    service = None
    try:
        service, response = await async_retry(process, {
            "model": "auto", "stream": False, "history_disabled": False,
            "messages": [{"role": "user", "content": row[0]}],
        }, token)
        answer = response.get("choices", [{}])[0].get("message", {}).get("content", "") if isinstance(response, dict) else ""
        if not isinstance(answer, str) or not answer:
            raise ValueError("没有收到回答")
        status, result = "完成", answer[:10000]
    except Exception:
        status, result = "失败", "执行失败，请检查账号或代理连接后重试"
    finally:
        if service:
            await service.close_client()
    with _library_db() as db:
        db.execute("UPDATE tasks SET last_status=?, last_result=? WHERE id=? AND account=?", (status, result, task_id, account))


async def _task_worker():
    while True:
        now = int(time.time())
        with _library_db() as db:
            due = db.execute("SELECT id, account, interval_minutes FROM tasks WHERE enabled=1 AND next_run<=?", (now,)).fetchall()
            for task_id, account, interval_minutes in due:
                token = _task_tokens.get(account)
                if token:
                    db.execute("UPDATE tasks SET next_run=?, last_run=?, last_status='运行中', last_result=NULL WHERE id=?", (now + interval_minutes * 60, now, task_id))
                    asyncio.create_task(_execute_task(task_id, account, token))
                else:
                    db.execute("UPDATE tasks SET last_status='等待账号登录' WHERE id=?", (task_id,))
        await asyncio.sleep(15)


@app.on_event("startup")
async def start_ui_tasks():
    global _task_worker_handle
    _task_worker_handle = asyncio.create_task(_task_worker())


@app.on_event("shutdown")
async def stop_ui_tasks():
    if _task_worker_handle:
        _task_worker_handle.cancel()
        try:
            await _task_worker_handle
        except asyncio.CancelledError:
            pass


async def _forward_loopback(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
    target = os.environ.get("UI_LAN_IP", "")
    if not target:
        writer.close()
        return
    try:
        upstream_reader, upstream_writer = await asyncio.open_connection(target, 5005)
    except OSError:
        writer.close()
        return

    async def pipe(source, destination):
        try:
            while data := await source.read(65536):
                destination.write(data)
                await destination.drain()
        except (OSError, ConnectionError):
            pass
        finally:
            destination.close()

    await asyncio.gather(pipe(reader, upstream_writer), pipe(upstream_reader, writer))


@app.on_event("startup")
async def start_ui_loopback():
    global _loopback_server
    if os.environ.get("UI_LAN_IP"):
        _loopback_server = await asyncio.start_server(_forward_loopback, "127.0.0.1", 5005)


@app.on_event("shutdown")
async def stop_ui_loopback():
    if _loopback_server:
        _loopback_server.close()
        await _loopback_server.wait_closed()


def _session(request: Request, *, mutate: bool = False) -> str:
    token = request.cookies.get("token", "")
    if not valid_login_token(token):
        raise HTTPException(status_code=401, detail="请重新登录")
    if mutate:
        origin = request.headers.get("origin", "")
        expected = f"{request.url.scheme}://{request.headers.get('host', '')}"
        if origin != expected or request.headers.get("x-ui-request") != "1":
            raise HTTPException(status_code=403, detail="请求来源无效")
    return token


async def _upstream(request: Request, path: str, *, media: bool = False, params=None):
    token = _session(request)
    req_token = await get_real_req_token(token)
    access_token = await verify_token(req_token)
    fp = get_fp(req_token).copy()
    proxy_url = fp.pop("proxy_url", None)
    impersonate = fp.pop("impersonate", "safari15_3")
    if proxy_url:
        proxy_url = proxy_url.replace("{}", hashlib.md5(req_token.encode()).hexdigest())
    base = chatgpt_base_url_list[0] if chatgpt_base_url_list else "https://chatgpt.com"
    headers = {
        "accept": "*/*" if media else "application/json",
        "authorization": f"Bearer {access_token}",
        "origin": base,
        "referer": f"{base}/",
    }
    headers.update(fp)
    client = Client(proxy=proxy_url, impersonate=impersonate, timeout=20)
    try:
        response = await client.get(f"{base}/{path}", headers=headers,
                                    params=dict(request.query_params) if params is None else params, timeout=20)
        content = response.content
        if response.status_code != 200:
            raise HTTPException(status_code=response.status_code,
                                detail="账号接口暂时不可用" if response.status_code >= 500 else "当前账号无法访问此内容")
        if media:
            return content, response.headers.get("content-type", "application/octet-stream")
        try:
            return response.json()
        except (ValueError, json.JSONDecodeError):
            raise HTTPException(status_code=502, detail="账号接口返回了无效数据")
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning("Upstream request failed for %s: %s", path, type(exc).__name__)
        raise HTTPException(status_code=502, detail="账号连接暂时中断，请稍后重试") from exc
    finally:
        await client.close()


@app.get("/ui-api/me")
async def ui_me(request: Request):
    return await _upstream(request, "backend-api/me")


@app.get("/ui-api/conversations")
async def ui_conversations(request: Request):
    return await _upstream(request, "backend-api/conversations")


@app.get("/ui-api/conversations/{conversation_id}")
async def ui_conversation(request: Request, conversation_id: str):
    if not CONVERSATION_ID.fullmatch(conversation_id):
        raise HTTPException(status_code=400, detail="无效的会话编号")
    return await _upstream(request, f"backend-api/conversation/{conversation_id}")


@app.get("/ui-api/projects")
async def ui_projects(request: Request):
    return await _upstream(request, "backend-api/gizmos/snorlax/sidebar")


@app.get("/ui-api/plugins")
async def ui_plugins(request: Request):
    _session(request)
    found = {}
    for path in ("backend-api/gizmos/pinned", "public-api/gizmos/discovery/recent"):
        try:
            data = await _upstream(request, path, params={})
        except HTTPException as exc:
            if exc.status_code in (403, 404):
                continue
            raise
        items = data.get("items") or data.get("list", {}).get("items") or data.get("gizmos") or []
        for item in items:
            gizmo = item.get("gizmo", item) if isinstance(item, dict) else {}
            if not isinstance(gizmo, dict):
                continue
            gizmo_id = gizmo.get("id", "")
            if isinstance(gizmo_id, str) and re.fullmatch(r"g-[A-Za-z0-9_-]+", gizmo_id) and not gizmo_id.startswith("g-p-"):
                display = gizmo.get("display") or {}
                found[gizmo_id] = {
                    "id": gizmo_id,
                    "name": display.get("name") or gizmo.get("name") or "未命名 GPT",
                    "description": display.get("description") or "",
                }
    return {"items": list(found.values())}


@app.get("/ui-api/images")
async def ui_images(request: Request):
    account = await _account_key(request)
    cached = _images_cache.get(account)
    if cached and cached[0] > time.time():
        return {"items": cached[1]}
    _rate_limit(_session(request), "images", count=3, seconds=300)
    listing = await _upstream(request, "backend-api/conversations", params={"offset": 0, "limit": 50})
    conversations = listing.get("items", []) if isinstance(listing, dict) else []
    semaphore = asyncio.Semaphore(2)
    failures = 0

    async def read_images(conversation):
        nonlocal failures
        conversation_id = conversation.get("id", "")
        if not CONVERSATION_ID.fullmatch(conversation_id):
            return []
        async with semaphore:
            try:
                detail = await _upstream(request, f"backend-api/conversation/{conversation_id}", params={})
            except HTTPException:
                failures += 1
                return []
        output = []
        for entry in (detail.get("mapping") or {}).values():
            message = entry.get("message") or {}
            if (message.get("author") or {}).get("role") != "tool":
                continue
            for part in (message.get("content") or {}).get("parts") or []:
                if not isinstance(part, dict) or part.get("content_type") != "image_asset_pointer":
                    continue
                match = re.fullmatch(r"sediment://(file_[A-Za-z0-9_-]+)", part.get("asset_pointer", ""))
                if match:
                    output.append({"conversation_id": conversation_id, "title": conversation.get("title") or "图像", "file_id": match.group(1)})
        return output

    scan = conversations[:50]
    groups = await asyncio.gather(*(read_images(item) for item in scan))
    items = [image for group in groups for image in group]
    if failures == len(scan) and scan:
        raise HTTPException(status_code=502, detail="图像列表暂时不可用，请稍后重试")
    if not failures:
        _images_cache[account] = (time.time() + 300, items)
    return {"items": items, "partial": bool(failures)}


@app.get("/ui-api/tasks")
async def ui_tasks(request: Request):
    account = await _account_key(request)
    _task_tokens[account] = _session(request)
    with _library_db() as db:
        rows = db.execute("SELECT id, title, prompt, interval_minutes, next_run, enabled, last_run, last_status, last_result FROM tasks WHERE account=? ORDER BY next_run", (account,)).fetchall()
    return {"items": [_task_dict(row) for row in rows], "source": "local"}


@app.post("/ui-api/tasks")
async def ui_create_task(request: Request):
    token = _session(request, mutate=True)
    _rate_limit(token, "task_create", count=10, seconds=60)
    account = await _account_key(request)
    body = await _json_object(request)
    title, prompt, interval = body.get("title"), body.get("prompt"), body.get("interval_minutes")
    if not isinstance(title, str) or not title.strip() or len(title) > 100 or not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 5000 or not isinstance(interval, int) or interval < 1 or interval > 10080:
        raise HTTPException(status_code=400, detail="任务标题、内容或间隔无效")
    _task_tokens[account] = token
    task_id = secrets.token_urlsafe(18)
    next_run = int(time.time()) + interval * 60
    with _library_db() as db:
        db.execute("INSERT INTO tasks (id, account, title, prompt, interval_minutes, next_run, enabled) VALUES (?, ?, ?, ?, ?, ?, 1)",
                   (task_id, account, title.strip(), prompt.strip(), interval, next_run))
    return {"id": task_id, "next_run": next_run}


@app.patch("/ui-api/tasks/{task_id}")
async def ui_update_task(request: Request, task_id: str):
    _session(request, mutate=True)
    if not FILE_ID.fullmatch(task_id):
        raise HTTPException(status_code=400, detail="任务编号无效")
    account = await _account_key(request)
    body = await _json_object(request)
    with _library_db() as db:
        row = db.execute("SELECT title, prompt, interval_minutes, enabled FROM tasks WHERE id=? AND account=?", (task_id, account)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="任务不存在")
        title = body.get("title", row[0])
        prompt = body.get("prompt", row[1])
        interval = body.get("interval_minutes", row[2])
        enabled = body.get("enabled", bool(row[3]))
        if not isinstance(title, str) or not title.strip() or len(title) > 100 or not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 5000 or not isinstance(interval, int) or interval < 1 or interval > 10080 or not isinstance(enabled, bool):
            raise HTTPException(status_code=400, detail="任务信息无效")
        db.execute("UPDATE tasks SET title=?, prompt=?, interval_minutes=?, enabled=?, next_run=? WHERE id=? AND account=?",
                   (title.strip(), prompt.strip(), interval, int(enabled), int(time.time()) + interval * 60, task_id, account))
    return {"ok": True}


@app.delete("/ui-api/tasks/{task_id}")
async def ui_delete_task(request: Request, task_id: str):
    _session(request, mutate=True)
    if not FILE_ID.fullmatch(task_id):
        raise HTTPException(status_code=400, detail="任务编号无效")
    account = await _account_key(request)
    with _library_db() as db:
        db.execute("DELETE FROM tasks WHERE id=? AND account=?", (task_id, account))
    return {"ok": True}


@app.post("/ui-api/tasks/{task_id}/run")
async def ui_run_task(request: Request, task_id: str):
    token = _session(request, mutate=True)
    _rate_limit(token, "task_run", count=5, seconds=60)
    if not FILE_ID.fullmatch(task_id):
        raise HTTPException(status_code=400, detail="任务编号无效")
    account = await _account_key(request)
    with _library_db() as db:
        row = db.execute("SELECT interval_minutes FROM tasks WHERE id=? AND account=?", (task_id, account)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="任务不存在")
        now = int(time.time())
        db.execute("UPDATE tasks SET last_run=?, next_run=?, last_status='运行中', last_result=NULL WHERE id=?", (now, now + row[0] * 60, task_id))
    _task_tokens[account] = token
    asyncio.create_task(_execute_task(task_id, account, token))
    return {"ok": True}


@app.get("/ui-api/library")
async def ui_library(request: Request):
    account = await _account_key(request)
    with _library_db() as db:
        rows = db.execute("SELECT id, name, mime, size, created_at FROM files WHERE account=? ORDER BY created_at DESC", (account,)).fetchall()
    return {"items": [dict(zip(("id", "name", "mime", "size", "created_at"), row)) for row in rows]}


@app.post("/ui-api/library")
async def ui_library_upload(request: Request):
    token = _session(request, mutate=True)
    _rate_limit(token, "library_upload", count=20, seconds=60)
    account = await _account_key(request)
    body = await _json_object(request)
    name = body.get("name", "")
    data_url = body.get("data_url", "")
    if not isinstance(name, str) or not name or len(name) > 255 or any(ord(char) < 32 for char in name) or not isinstance(data_url, str):
        raise HTTPException(status_code=400, detail="文件信息无效")
    match = re.fullmatch(r"data:([A-Za-z0-9.+/-]+);base64,([A-Za-z0-9+/=]+)", data_url)
    if not match or len(data_url) > 12_000_000:
        raise HTTPException(status_code=400, detail="文件格式无效或超过 8 MB")
    mime = match.group(1)
    allowed = mime in {"image/jpeg", "image/png", "image/gif", "image/webp", "text/plain", "text/markdown", "text/csv"} or mime in {
        "application/pdf", "application/json", "application/msword",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    }
    if not allowed:
        raise HTTPException(status_code=400, detail="暂不支持此文件类型")
    try:
        content = base64.b64decode(match.group(2), validate=True)
    except ValueError:
        raise HTTPException(status_code=400, detail="文件编码无效")
    if not content or len(content) > 8 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="文件为空或超过 8 MB")
    file_id = secrets.token_urlsafe(24)
    (UI_DATA / file_id).write_bytes(content)
    (UI_DATA / file_id).chmod(0o600)
    with _library_db() as db:
        db.execute("INSERT INTO files VALUES (?, ?, ?, ?, ?, ?)",
                   (file_id, account, name.replace("/", "_").replace("\\", "_"), mime, len(content), int(time.time())))
    return {"id": file_id, "name": name, "mime": mime, "size": len(content)}


@app.get("/ui-api/library/{file_id}")
async def ui_library_file(request: Request, file_id: str):
    if not FILE_ID.fullmatch(file_id):
        raise HTTPException(status_code=400, detail="文件编号无效")
    account = await _account_key(request)
    with _library_db() as db:
        row = db.execute("SELECT name, mime FROM files WHERE id=? AND account=?", (file_id, account)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="文件不存在")
    safe_inline = row[1] in {"image/jpeg", "image/png", "image/gif", "image/webp", "application/pdf", "text/plain"}
    disposition = "inline" if request.query_params.get("inline") == "1" and safe_inline else "attachment"
    return FileResponse(UI_DATA / file_id, media_type=row[1], filename=row[0], content_disposition_type=disposition,
                        headers={"Cache-Control": "private", "X-Content-Type-Options": "nosniff"})


@app.get("/ui-api/media/estuary/{asset_path:path}")
async def ui_estuary_media(request: Request, asset_path: str):
    if not asset_path or ".." in asset_path or not re.fullmatch(r"[A-Za-z0-9_./-]+", asset_path):
        raise HTTPException(status_code=400, detail="无效的媒体路径")
    content, content_type = await _upstream(request, f"backend-api/estuary/content/{asset_path}", media=True)
    return Response(content=content, media_type=content_type,
                    headers={"Cache-Control": "private, max-age=300"})


@app.get("/ui-api/media/conversations/{conversation_id}/attachments/{file_id}")
async def ui_conversation_attachment(request: Request, conversation_id: str, file_id: str):
    if not CONVERSATION_ID.fullmatch(conversation_id) or not re.fullmatch(r"file_[A-Za-z0-9_-]+", file_id):
        raise HTTPException(status_code=400, detail="无效的图片编号")
    descriptor = await _upstream(
        request,
        f"backend-api/conversation/{conversation_id}/attachment/{file_id}/download",
        params={},
    )
    download_url = descriptor.get("download_url") if isinstance(descriptor, dict) else None
    if not isinstance(download_url, str):
        raise HTTPException(status_code=502, detail="图片下载地址无效")
    parsed = urlparse(download_url)
    if parsed.scheme != "https" or parsed.hostname != "chatgpt.com" or parsed.path != "/backend-api/estuary/content":
        raise HTTPException(status_code=502, detail="图片下载地址不受支持")
    params = {key: values[-1] for key, values in parse_qs(parsed.query).items()}
    if params.get("id") != file_id:
        raise HTTPException(status_code=502, detail="图片编号不匹配")
    content, content_type = await _upstream(request, "backend-api/estuary/content", media=True, params=params)
    return Response(content=content, media_type=content_type,
                    headers={"Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff"})


@app.post("/ui-api/chat")
async def ui_chat(request: Request):
    token = _session(request, mutate=True)
    _rate_limit(token, "chat", count=20, seconds=60)
    _images_cache.clear()
    body = await _json_object(request)
    message = body.get("message")
    attachments = body.get("attachments", [])
    if not isinstance(attachments, list) or len(attachments) > 5:
        raise HTTPException(status_code=400, detail="一次最多上传 5 个附件")
    if not isinstance(message, str) or len(message) > 20000 or (not message.strip() and not attachments):
        raise HTTPException(status_code=400, detail="请输入消息或添加附件")
    for attachment in attachments:
        if not isinstance(attachment, dict):
            raise HTTPException(status_code=400, detail="附件格式无效")
        data_url = attachment.get("data_url", "")
        name = attachment.get("name", "")
        if not isinstance(name, str) or len(name) > 255 or any(ord(char) < 32 for char in name):
            raise HTTPException(status_code=400, detail="附件名称无效")
        if not isinstance(data_url, str) or not re.match(r"^data:[a-zA-Z0-9.+/-]+;base64,", data_url) or len(data_url) > 12_000_000:
            raise HTTPException(status_code=400, detail="附件格式无效或超过 8 MB")
    conversation_id = body.get("conversation_id")
    if conversation_id and not CONVERSATION_ID.fullmatch(str(conversation_id)):
        raise HTTPException(status_code=400, detail="无效的会话编号")
    parent_message_id = body.get("parent_message_id")
    if parent_message_id and not CONVERSATION_ID.fullmatch(str(parent_message_id)):
        raise HTTPException(status_code=400, detail="无效的消息编号")
    project_id = body.get("project_id")
    if project_id and not re.fullmatch(r"g-p-[A-Za-z0-9_-]+", str(project_id)):
        raise HTTPException(status_code=400, detail="无效的项目编号")
    plugin_id = body.get("plugin_id")
    if plugin_id and not re.fullmatch(r"g-[A-Za-z0-9_-]+", str(plugin_id)):
        raise HTTPException(status_code=400, detail="无效的 GPT 编号")
    content = message.strip()
    if body.get("image_mode") and content:
        content = f"请根据以下描述生成一张图像：{content}"
    elif body.get("web_search") is True and content:
        content = f"请使用网页搜索查证以下问题，并在回答中附上来源链接。如果当前账号无法联网，请明确说明。\n\n{content}"
    if attachments:
        content = [{"type": "text", "text": content}]
        for attachment in attachments:
            content.append({"type": "image_url", "image_url": {"url": attachment["data_url"], "name": attachment.get("name", "")}})
    request_data = {
        "model": project_id or plugin_id or ("o3" if body.get("thinking") else "auto"),
        "stream": True,
        "history_disabled": False,
        "messages": [{"role": "user", "content": content}],
    }
    if conversation_id:
        request_data["conversation_id"] = conversation_id
    if parent_message_id:
        request_data["parent_message_id"] = parent_message_id
    service, stream = await async_retry(process, request_data, token)
    return StreamingResponse(stream, media_type="text/event-stream",
                             background=BackgroundTask(service.close_client))


@app.post("/ui-api/localhost-handoff")
async def ui_localhost_handoff(request: Request):
    token = _session(request, mutate=True)
    now = time.time()
    for key, (_, expires_at) in list(_handoffs.items()):
        if expires_at < now:
            del _handoffs[key]
    code = secrets.token_urlsafe(32)
    _handoffs[code] = (token, now + 30)
    return {"code": code}


@app.get("/preview/claim/{code}")
async def ui_claim_localhost(request: Request, code: str, return_to: str = "/preview/"):
    if request.headers.get("host", "").split(":")[0] not in {"localhost", "127.0.0.1"}:
        raise HTTPException(status_code=403, detail="仅本机可使用此入口")
    pair = _handoffs.pop(code, None)
    if not pair or pair[1] < time.time():
        raise HTTPException(status_code=410, detail="本机登录链接已失效，请从局域网页面重试")
    if not return_to.startswith("/preview/") or return_to.startswith("//") or "\\" in return_to:
        return_to = "/preview/"
    response = RedirectResponse(return_to, status_code=303)
    set_login_cookie(response, request, pair[0])
    return response


@app.get("/preview")
@app.get("/preview/{page_path:path}")
async def modern_preview(request: Request, page_path: str = ""):
    if not valid_login_token(request.cookies.get("token", "")):
        return await login_html(request)
    if page_path.startswith("assets/"):
        asset = (DIST / page_path).resolve()
        if not asset.is_relative_to(DIST) or not asset.is_file():
            raise HTTPException(status_code=404, detail="资源不存在")
        media_type, _ = mimetypes.guess_type(asset)
        return FileResponse(asset, media_type=media_type, headers=PREVIEW_HEADERS)
    index = DIST / "index.html"
    if not index.is_file():
        raise HTTPException(status_code=503, detail="预览界面尚未构建")
    return FileResponse(index, media_type="text/html", headers={**PREVIEW_HEADERS, "Cache-Control": "no-store"})
