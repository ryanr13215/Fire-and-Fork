"""Fire & Fork video reader.

Takes a TikTok / Instagram / YouTube / Facebook / Pinterest video link and returns
the raw material a recipe can be built from: caption and description, the
platform's own subtitles, a speech transcript, and a handful of video frames.
The recipe itself is written by the app's Supabase function, which sends the
frames to a vision model.

The pipeline (yt-dlp download -> transcript -> frames, with the creator's own
written recipe preferred when the description links one) follows the approach
of Pick-a-Recipe (https://github.com/pickeld/pick-a-recipe, MIT License).
"""

from __future__ import annotations

import base64
import glob
import ipaddress
import os
import re
import socket
import subprocess
import shutil
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutTimeout
from urllib.parse import urlparse

import requests
import yt_dlp
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel

SECRET = os.environ.get("READER_SECRET", "")
TX_URL = os.environ.get("TRANSCRIBE_URL", "https://api.groq.com/openai/v1/audio/transcriptions")
TX_KEY = os.environ.get("TRANSCRIBE_API_KEY", "")
TX_MODEL = os.environ.get("TRANSCRIBE_MODEL", "whisper-large-v3-turbo")
MAX_SECONDS = int(os.environ.get("MAX_VIDEO_SECONDS", "900"))
FRAME_COUNT = int(os.environ.get("FRAME_COUNT", "6"))
COOKIES = os.environ.get("YTDLP_COOKIES", "")
INFO_TIMEOUT = int(os.environ.get("INFO_TIMEOUT", "25"))
DOWNLOAD_TIMEOUT = int(os.environ.get("DOWNLOAD_TIMEOUT", "40"))
POOL = ThreadPoolExecutor(max_workers=8)


def log(*a):
    print("[reader]", *a, file=sys.stderr, flush=True)  # optional Netscape cookies text, helps with Instagram

app = FastAPI(title="Fire & Fork video reader")


class ReadRequest(BaseModel):
    url: str
    info_only: bool = False


@app.get("/health")
def health():
    return {"ok": True, "yt_dlp": yt_dlp.version.__version__, "transcribe": bool(TX_KEY)}


def _check_url(url: str) -> None:
    p = urlparse(url)
    if p.scheme not in ("http", "https") or not p.hostname:
        raise HTTPException(400, "Only http(s) links are supported")
    try:
        for info in socket.getaddrinfo(p.hostname, None):
            ip = ipaddress.ip_address(info[4][0])
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
                raise HTTPException(400, "That link points to a private address")
    except socket.gaierror:
        raise HTTPException(400, "That link's site could not be found")


def _vtt_to_text(path: str) -> str:
    lines, last = [], ""
    with open(path, encoding="utf-8", errors="ignore") as f:
        for raw in f:
            line = re.sub(r"<[^>]+>", "", raw).strip()
            if not line or "-->" in line or line.startswith(("WEBVTT", "Kind:", "Language:", "NOTE")) or line.isdigit():
                continue
            if line != last:
                lines.append(line)
                last = line
    return " ".join(lines)


def _transcribe(audio_path: str) -> str:
    if not TX_KEY:
        return ""
    with open(audio_path, "rb") as f:
        r = requests.post(
            TX_URL,
            headers={"Authorization": f"Bearer {TX_KEY}"},
            files={"file": ("audio.mp3", f, "audio/mpeg")},
            data={"model": TX_MODEL, "response_format": "json"},
            timeout=40,
        )
    if r.status_code != 200:
        return ""
    return (r.json() or {}).get("text", "").strip()


def _frames(video: str, duration: float, out_dir: str, budget: float = 25.0) -> list[str]:
    """Grab FRAME_COUNT stills, jumping to the nearest keyframe so nothing is decoded in between.
    Stops early if the time budget runs out (free servers have very little CPU)."""
    if not duration:
        return []
    shots, t0 = [], time.time()
    for i in range(FRAME_COUNT):
        if time.time() - t0 > budget:
            log("frame budget hit after", len(shots), "frames")
            break
        t = duration * (0.06 + 0.9 * i / max(1, FRAME_COUNT - 1))
        out = os.path.join(out_dir, f"frame_{i:02d}.jpg")
        subprocess.run(
            ["ffmpeg", "-loglevel", "error", "-y", "-threads", "1", "-skip_frame", "nokey", "-ss", f"{t:.2f}",
             "-i", video, "-frames:v", "1", "-vf", "scale=512:-2", "-q:v", "6", out],
            check=False, timeout=15,
        )
        if os.path.exists(out) and os.path.getsize(out) > 0:
            with open(out, "rb") as f:
                shots.append(base64.b64encode(f.read()).decode())
    return shots


def _ydl_opts(url: str, out_dir: str, cookie_file: str | None) -> dict:
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "noplaylist": True,
        "outtmpl": os.path.join(out_dir, "video.%(ext)s"),
        "format": "best[height<=540][ext=mp4]/best[height<=540]/worst[ext=mp4]/worst",
        "writesubtitles": True,
        "writeautomaticsub": True,
        "subtitleslangs": ["en.*", "en"],
        "subtitlesformat": "vtt",
        "socket_timeout": 12,
        "retries": 1,
        "extractor_retries": 1,
        "fragment_retries": 1,
        "remote_components": ["ejs:github"],
    }
    if cookie_file:
        opts["cookiefile"] = cookie_file
    if any(h in url for h in ("instagram.com", "facebook.com", "tiktok.com")):
        try:
            from yt_dlp.networking.impersonate import ImpersonateTarget
            opts["impersonate"] = ImpersonateTarget.from_str("chrome")
        except Exception:
            pass
    return opts


@app.post("/read")
def read(req: ReadRequest, x_reader_secret: str = Header(default="")):
    if not SECRET or x_reader_secret != SECRET:
        raise HTTPException(401, "Not allowed")
    url = req.url.strip()
    _check_url(url)

    tmp = tempfile.mkdtemp(prefix="ff-")
    started = time.time()
    log("read start", url)
    try:
        return _read(url, tmp, started, req.info_only)
    finally:
        # a timed-out download thread may still be writing; clean up a bit later
        t = threading.Timer(120, shutil.rmtree, args=(tmp,), kwargs={"ignore_errors": True})
        t.daemon = True
        t.start()


def _read(url: str, tmp: str, started: float, info_only: bool = False):
    cookie_file = None
    if COOKIES:
        cookie_file = os.path.join(tmp, "cookies.txt")
        with open(cookie_file, "w") as f:
            f.write(COOKIES)
    opts = _ydl_opts(url, tmp, cookie_file)

    def get_info():
        with yt_dlp.YoutubeDL({**opts, "skip_download": True, "writesubtitles": False, "writeautomaticsub": False}) as ydl:
            return ydl.extract_info(url, download=False)

    try:
        info = POOL.submit(get_info).result(timeout=INFO_TIMEOUT)
    except FutTimeout:
        log("info timeout", url)
        raise HTTPException(504, "The site was too slow to answer. Used the caption instead.")
    except Exception as e:  # noqa: BLE001
        msg = str(e)
        log("info error", msg[:300])
        if "login" in msg.lower() or "cookies" in msg.lower():
            msg = "The site wants a login to show this post. Paste the caption text instead."
        raise HTTPException(422, f"Couldn't open that video: {msg[:300]}")
    log("info ok", round(time.time() - started, 1), "s")

    if info.get("_type") == "playlist" and info.get("entries"):
        info = next((e for e in info["entries"] if e), info)

    duration = float(info.get("duration") or 0)
    result = {
        "title": info.get("title") or "",
        "description": info.get("description") or "",
        "uploader": info.get("uploader") or info.get("channel") or "",
        "webpage_url": info.get("webpage_url") or url,
        "platform": info.get("extractor_key") or "",
        "thumbnail": info.get("thumbnail") or "",
        "duration": duration,
        "subtitles": "",
        "transcript": "",
        "frames": [],
        "note": "",
    }

    if info_only:
        return result

    if duration and duration > MAX_SECONDS:
        result["note"] = "Video too long to read; used the caption only."
        return result

    def download():
        with yt_dlp.YoutubeDL(opts) as ydl:
            ydl.download([url])

    try:
        POOL.submit(download).result(timeout=DOWNLOAD_TIMEOUT)
    except FutTimeout:
        log("download timeout")
        result["note"] = "Video download was too slow; used the caption only."
        return result
    except Exception as e:  # noqa: BLE001
        log("download error", str(e)[:300])
        result["note"] = f"Video download failed; used the caption only. ({str(e)[:160]})"
        return result
    log("download ok", round(time.time() - started, 1), "s")

    subs = sorted(glob.glob(os.path.join(tmp, "*.vtt")))
    if subs:
        result["subtitles"] = _vtt_to_text(subs[0])[:20000]

    videos = [p for p in glob.glob(os.path.join(tmp, "video.*")) if not p.endswith((".vtt", ".part"))]
    if videos:
        video = videos[0]
        if not duration:
            try:
                out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                                      "-of", "default=nw=1:nk=1", video], capture_output=True, text=True, timeout=20)
                duration = float(out.stdout.strip() or 0)
                result["duration"] = duration
            except Exception:  # noqa: BLE001
                pass
        if TX_KEY:
            audio = os.path.join(tmp, "audio.mp3")
            subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", video, "-vn", "-ac", "1", "-ar", "16000",
                            "-b:a", "32k", audio], check=False, timeout=60)
            if os.path.exists(audio) and os.path.getsize(audio) > 0:
                result["transcript"] = _transcribe(audio)[:20000]
        result["frames"] = _frames(video, duration, tmp)
    log("read done", round(time.time() - started, 1), "s", len(result["frames"]), "frames")
    return result
