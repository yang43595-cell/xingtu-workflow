"""Resolve an exact RedMagic finished video, precheck header fast, or stream its original to disk."""
import json
import os
import re
import shutil
import signal
import sys
import tempfile
import urllib.parse
import urllib.request
from pathlib import Path

from adapters.redmagic import RedMagicOpenAPIClient, resolve_redmagic_mp4_urls


def _category_prefix_regex():
    raw = os.environ.get("XINGTU_CATEGORY_PREFIXES", "抛光,软膜,眼膜,泥膜")
    parts = [re.escape(item.strip()) for item in raw.split(",") if item.strip()]
    if not parts:
        return None
    return re.compile(rf"^(?:{'|'.join(parts)})[-‐‑–—]\s*")


_PREFIX_RE = _category_prefix_regex()


def normalized_name(name):
    text = name.strip()
    if _PREFIX_RE is not None:
        text = _PREFIX_RE.sub("", text)
    return " ".join(text.split())


def resolve_video_metadata(video_id, expected_name, allow_eye_correction):
    client = RedMagicOpenAPIClient()
    page = client.get_video_page(videoIds=[int(video_id)], pageNum=1, pageSize=5)
    matches = [row for row in page.get("list", []) if str(row.get("videoId")) == video_id]
    if len(matches) == 0:
        raise ValueError(f"红魔方按成片 ID 未返回唯一匹配：查无成片ID {video_id}")
    if len(matches) != 1:
        raise ValueError(f"红魔方按成片 ID 未返回唯一匹配：成片ID {video_id} 返回 {len(matches)} 条")
    name = matches[0].get("videoName")
    if not isinstance(name, str) or not name.strip():
        raise ValueError("红魔方未返回完整成片名称")
    if not allow_eye_correction and normalized_name(name) != normalized_name(expected_name):
        raise ValueError(f"红魔方成片名称与飞书登记不一致：ID {video_id} 对应「{name.strip()}」")

    media_path = client.get_video_interaction(int(video_id)).get("videoUrl", "")
    if not isinstance(media_path, str) or not re.fullmatch(
        r"/(?:data[12]?|vdata)/[^?#]+\.mp4", media_path, re.IGNORECASE
    ) or any(part in (".", "..") for part in media_path.split("/")):
        raise ValueError("红魔方未返回可识别的成片媒体路径")
    original_path = re.sub(r"_compress_\d+_\d+(?=\.mp4$)", "", media_path, flags=re.IGNORECASE)
    if "_compress" in original_path.lower():
        raise ValueError("无法确认红魔方未压缩原片路径")
    return name, original_path[:-4]


def valid_header(status, total, head, extension):
    if status != 200 or total < 16 or head[4:8] != b"ftyp":
        return False
    if extension == ".mov" and head[8:12] != b"qt  ":
        return False
    return True


def verify_original(video_id, expected_name, allow_eye_correction):
    name, stem = resolve_video_metadata(video_id, expected_name, allow_eye_correction)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    candidates = ((url, extension) for extension in (".mp4", ".mov")
                  for url in resolve_redmagic_mp4_urls(stem + extension))
    for url, extension in candidates:
        try:
            encoded = urllib.parse.quote(url, safe=":/%")
            request = urllib.request.Request(encoded, headers={"User-Agent": "Mozilla/5.0"})
            with opener.open(request, timeout=15) as response:
                total = int(response.headers.get("Content-Length") or 0)
                head = response.read(16)
                if not valid_header(response.status, total, head, extension):
                    continue
                return {
                    "videoId": video_id,
                    "redMagicName": name,
                    "url": encoded,
                    "extension": extension,
                    "bytes": total,
                }
        except (OSError, ValueError):
            continue
    raise ValueError("红魔方原片预检未通过，请核对媒体源或稍后续办")


def stream_to_directory(opener, encoded_url, extension, expected_bytes, video_id, directory):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if directory.is_symlink():
        raise ValueError("红魔方 API 桌面暂存目录不能指向其他目录")
    request = urllib.request.Request(encoded_url, headers={"User-Agent": "Mozilla/5.0"})
    with opener.open(request, timeout=30) as response:
        total = int(response.headers.get("Content-Length") or 0)
        head = response.read(16)
        if not valid_header(response.status, total, head, extension):
            raise ValueError("原片响应头未通过校验")
        if expected_bytes and total != expected_bytes:
            raise ValueError("原片文件大小已变化")
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(dir=directory, prefix=f"{video_id}-", suffix=".part", delete=False) as output:
                temporary = Path(output.name)
                output.write(head)
                shutil.copyfileobj(response, output, length=1024 * 1024)
                output.flush()
                if output.tell() != total:
                    raise OSError("原片下载字节数不完整")
            finished = temporary.with_suffix(extension)
            temporary.replace(finished)
            return {"videoId": video_id, "path": str(finished), "bytes": total}
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)


def fetch_original(video_id, expected_name, allow_eye_correction, directory):
    name, stem = resolve_video_metadata(video_id, expected_name, allow_eye_correction)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    candidates = ((url, extension) for extension in (".mp4", ".mov")
                  for url in resolve_redmagic_mp4_urls(stem + extension))
    for url, extension in candidates:
        try:
            encoded = urllib.parse.quote(url, safe=":/%")
            downloaded = stream_to_directory(opener, encoded, extension, 0, video_id, directory)
            return {**downloaded, "redMagicName": name}
        except (OSError, ValueError):
            continue
    raise ValueError("红魔方原片未下载成功，请核对媒体源或稍后续办")


def download_verified_url(video_id, encoded_url, extension, expected_bytes, directory):
    if extension not in (".mp4", ".mov") or not encoded_url.startswith(("http://", "https://")):
        raise ValueError("红魔方预检媒体地址无效")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    return stream_to_directory(opener, encoded_url, extension, int(expected_bytes), video_id, directory)


def resolve_video_by_name(expected_name, max_pages=15):
    target = normalized_name(expected_name)
    if not target:
        raise ValueError("红魔方按名称查询缺少成片名称")
    client = RedMagicOpenAPIClient()
    found = {}
    for page_num in range(1, max_pages + 1):
        page = client.get_video_page(pageNum=page_num, pageSize=100)
        items = page.get("list", [])
        if not items:
            break
        for row in items:
            vid = row.get("videoId")
            name = row.get("videoName")
            if vid is not None and isinstance(name, str) and normalized_name(name) == target:
                found[str(vid)] = name.strip()
        if len(items) < 100:
            break
    if len(found) != 1:
        raise ValueError(f"红魔方按名称未找到唯一成片（命中 {len(found)} 条）")
    vid, name = next(iter(found.items()))
    return {"videoId": vid, "redMagicName": name}


if __name__ == "__main__":
    for _stream in (sys.stdout, sys.stderr):
        if hasattr(_stream, "reconfigure"):
            _stream.reconfigure(encoding="utf-8")
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    signal.signal(signal.SIGINT, lambda *_: sys.exit(130))
    try:
        if len(sys.argv) >= 2 and sys.argv[1] == "--verify-only":
            video_id, expected_name, allow_eye_correction = sys.argv[2:]
            result = verify_original(video_id, expected_name, allow_eye_correction == "1")
        elif len(sys.argv) >= 2 and sys.argv[1] == "--resolve-by-name":
            expected_name = sys.argv[2]
            max_pages = int(sys.argv[3]) if len(sys.argv) >= 4 else 15
            result = resolve_video_by_name(expected_name, max_pages)
        elif len(sys.argv) >= 2 and sys.argv[1] == "--download-url":
            video_id, encoded_url, extension, expected_bytes, destination = sys.argv[2:]
            result = download_verified_url(video_id, encoded_url, extension, expected_bytes, Path(destination))
        else:
            video_id, expected_name, allow_eye_correction, destination = sys.argv[1:]
            result = fetch_original(video_id, expected_name, allow_eye_correction == "1", Path(destination))
    except ValueError as error:
        sys.exit(str(error))
    except (RuntimeError, OSError):
        sys.exit("红魔方 API 查询失败，请核对本机配置或网络后续办")
    print(json.dumps(result, ensure_ascii=False))
