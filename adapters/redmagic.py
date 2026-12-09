"""RedMagic OpenAPI transport used by the Xingtu source adapter."""
from __future__ import annotations

import json
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

DEFAULT_BASE_URL = "https://apipro.xmpaohong.com:9879"
DEFAULT_KEY_FILE = Path.home() / ".config" / "redmagic" / "api_key"


def load_api_key(explicit_key: str | None = None) -> str:
    """按显式参数 -> 环境变量 -> 本地私有密钥文件顺序安全读取 API Key。"""
    if explicit_key and explicit_key.strip():
        return explicit_key.strip()
    env_key = os.environ.get("REDMAGIC_API_KEY", "").strip()
    if env_key:
        return env_key
    if DEFAULT_KEY_FILE.is_file():
        file_key = DEFAULT_KEY_FILE.read_text(encoding="utf-8").strip()
        if file_key:
            return file_key
    raise RuntimeError(
        "未找到红魔方 API Key。请设置环境变量 REDMAGIC_API_KEY 或写入 ~/.config/redmagic/api_key（权限 0600）。"
    )


def _is_direct_paohong_host(url: str) -> bool:
    host = (urllib.parse.urlparse(url).hostname or "").lower()
    return host == "xmpaohong.com" or host.endswith(".xmpaohong.com") or host in ("localhost", "127.0.0.1")


class RedMagicOpenAPIClient:
    """红魔方开放接口客户端（含内网/国内域名直连、QPS 节流与 429/503 自动重试）。"""

    def __init__(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        timeout: int = 20,
        min_interval_sec: float = 0.26,
        max_retries: int = 3,
    ) -> None:
        self.api_key = load_api_key(api_key)
        self.base_url = (base_url or os.environ.get("REDMAGIC_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")
        self.timeout = timeout
        self.min_interval_sec = max(0.0, min_interval_sec)
        self.max_retries = max(1, max_retries)
        self._lock = threading.Lock()
        self._last_call_ts = 0.0
        self._direct_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        self._default_opener = urllib.request.build_opener()

    def _throttle(self) -> None:
        if self.min_interval_sec <= 0:
            return
        with self._lock:
            now = time.monotonic()
            wait = self.min_interval_sec - (now - self._last_call_ts)
            if wait > 0:
                time.sleep(wait)
            self._last_call_ts = time.monotonic()

    def post(self, path: str, payload: dict[str, Any] | None = None) -> Any:
        """发起 POST JSON 请求，校验 HTTP 200 与业务码 code == PH001000。"""
        url = f"{self.base_url}/{path.lstrip('/')}"
        body = json.dumps(payload if payload is not None else {}, ensure_ascii=False).encode("utf-8")
        opener = self._direct_opener if _is_direct_paohong_host(url) else self._default_opener

        last_err: Exception | None = None
        for attempt in range(1, self.max_retries + 1):
            self._throttle()
            req = urllib.request.Request(
                url,
                data=body,
                method="POST",
                headers={
                    "Authorization": f"Bearer {self.api_key}",
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                },
            )
            try:
                with opener.open(req, timeout=self.timeout) as resp:
                    raw = resp.read().decode("utf-8")
                parsed = json.loads(raw)
                code = parsed.get("code")
                if code != "PH001000":
                    raise RuntimeError(f"接口 {path} 返回异常 code={code}, msg={parsed.get('msg')}")
                return parsed.get("data")
            except urllib.error.HTTPError as exc:
                err_body = exc.read().decode("utf-8", errors="replace")
                if exc.code in (429, 502, 503, 504) and attempt < self.max_retries:
                    time.sleep(0.6 * (2 ** (attempt - 1)))
                    last_err = RuntimeError(f"HTTP {exc.code} 调用 {path} 失败: {err_body}")
                    continue
                raise RuntimeError(f"HTTP {exc.code} 调用 {path} 失败: {err_body}") from None
            except urllib.error.URLError as exc:
                if attempt < self.max_retries:
                    time.sleep(0.6 * (2 ** (attempt - 1)))
                    last_err = RuntimeError(f"网络请求 {path} 失败: {exc.reason}")
                    continue
                raise RuntimeError(f"网络请求 {path} 失败: {exc.reason}") from None
        if last_err:
            raise last_err
        raise RuntimeError(f"调用 {path} 失败")

    def get_video_page(self, **filters: Any) -> dict[str, Any]:
        """查询成片数据分页（/openapi/video/page）。"""
        filters.setdefault("pageNum", 1)
        filters.setdefault("pageSize", 20)
        return self.post("/openapi/video/page", filters) or {}

    def get_video_interaction(self, video_id: int) -> dict[str, Any]:
        """查询成片按秒互动分析数据（/openapi/video/interactionAnalyse）。"""
        return self.post("/openapi/video/interactionAnalyse", {"videoId": int(video_id)}) or {}


def resolve_redmagic_mp4_urls(rel_or_url: str) -> list[str]:
    """将红魔方 interactionAnalyse 返回的 /data2/... 或 /vdata/... 相对路径映射为直连媒体地址列表。"""
    u = (rel_or_url or "").strip()
    if not u:
        return []
    if u.startswith(("http://", "https://")):
        return [u]
    if u.startswith("/vdata/"):
        stripped = "/" + u[len("/vdata/"):]
        return [
            f"https://rssfilepro-webdav3.xmpaohong.com:9881{stripped}",
            f"https://rssfilepro-webdav1.xmpaohong.com:9880{stripped}",
            f"https://rssfilepro.xmpaohong.com:9877{stripped}",
        ]
    stripped = u
    for pfx in ("/data2/", "/data1/", "/data/"):
        if stripped.startswith(pfx):
            stripped = "/" + stripped[len(pfx):]
            break
    return [
        f"https://rssfilepro.xmpaohong.com:9877{stripped}",
        f"https://rssfilepro-webdav1.xmpaohong.com:9880{stripped}",
        f"https://rssfilepro-webdav3.xmpaohong.com:9881{stripped}",
    ]
