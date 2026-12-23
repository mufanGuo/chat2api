import re

from fastapi import Request, HTTPException
from fastapi.responses import HTMLResponse, Response

from app import app, templates
import utils.globals as globals
from utils.configs import auto_seed


def valid_login_token(token: str) -> bool:
    if not token or len(token) > 4096:
        return False
    if len(token) == 45:
        return True
    if token.startswith("eyJhbGciOi") and re.fullmatch(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", token):
        return True
    return "." not in token and (token in globals.seed_map or (auto_seed and bool(globals.token_list)))


def set_login_cookie(response: Response, request: Request, token: str) -> None:
    response.set_cookie("token", token, max_age=60 * 60 * 24 * 30, httponly=True,
                        secure=request.url.is_secure, samesite="lax", path="/")


@app.post("/login/token", status_code=204)
async def login_token(request: Request):
    token = (await request.body()).decode("utf-8", errors="replace").strip()
    if not valid_login_token(token):
        raise HTTPException(status_code=400, detail="凭证格式不完整，请输入完整的 AccessToken 或 RefreshToken")
    response = Response(status_code=204)
    set_login_cookie(response, request, token)
    return response


@app.get("/login", response_class=HTMLResponse)
async def login_html(request: Request, error: str = ""):
    response = templates.TemplateResponse("login.html", {"request": request, "error": error})
    return response
