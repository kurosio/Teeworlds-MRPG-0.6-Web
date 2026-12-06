# main.py
from __future__ import annotations

import io
import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

import httpx
from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import JSONResponse, Response
from urllib.parse import quote
from PIL import Image


# ------------------------------
# config
# ------------------------------

_SHEET_W, _SHEET_H = 256, 128
_OUT_SIZE = 96

_ROOT = Path(__file__).resolve().parent
_CACHE_DIR = _ROOT / "skins"
_CACHE_DIR.mkdir(parents=True, exist_ok=True)
# The fallback sheet: next to main.py (older layouts) or in the cache directory,
# which is where the repository and the Docker image keep it.
_DEFAULT_SHEETS: tuple[Path, ...] = (_ROOT / "default.png", _CACHE_DIR / "default.png")

_REMOTE_CANDIDATES: tuple[str, ...] = (
    "https://ddnet.org/skins/skin/community/{name}.png",
    "https://ddnet.org/skins/skin/{name}.png",
)

_TIMEOUT = httpx.Timeout(6.0, connect=3.0)
_LIMITS = httpx.Limits(max_keepalive_connections=10, max_connections=20)

# heuristic: feet region is in the right-most quarter, center half of height
# (matches the classic ddnet sheet layout)
_LEG_Y0_FRAC = 1 / 4
_LEG_Y1_FRAC = 3 / 4
_LEG_X0_FRAC = 6 / 8

_NAME_RX = re.compile(r"^[A-Za-z0-9._\- ]{1,64}$")


# ------------------------------
# sprite layout
# ------------------------------

@dataclass(frozen=True)
class _Piece:
    # crop rectangle on sheet, in pixels (x, y, w, h)
    crop: tuple[int, int, int, int]
    # paste anchors on output, in pixels
    anchors: tuple[tuple[int, int], ...]
    # scale of the cropped element relative to output size
    scale: tuple[float, float]
    # flip the second (and later) instance horizontally
    flip_after_first: bool = False


_PIECES: tuple[_Piece, ...] = (
    _Piece(crop=(96, 0, 96, 96), anchors=((0, 0),), scale=(1.0, 1.0)),                      # body_outline
    _Piece(crop=(192, 64, 64, 32), anchors=((-10, 45), (10, 45)), scale=(1.0, 0.5)),       # foot_outline (l/r)
    _Piece(crop=(192, 32, 64, 32), anchors=((-10, 45),), scale=(1.0, 0.5)),                # foot (l)
    _Piece(crop=(0, 0, 96, 96), anchors=((0, 0),), scale=(1.0, 1.0)),                       # body
    _Piece(crop=(192, 32, 64, 32), anchors=((10, 45),), scale=(1.0, 0.5)),                  # foot (r)
    _Piece(crop=(64, 96, 32, 32), anchors=((35, 23), (46, 23)), scale=(0.4, 0.4), flip_after_first=True),  # eye (l/r)
)


# ------------------------------
# helpers
# ------------------------------

# Python 3.11 rounds halves to even, the old numpy path rounded them up:
# one helper keeps both halves of the arithmetic identical to it.
def _byte(value: float) -> int:
    """0..255 of a rounded float, as numpy.clip(numpy.floor(v + 0.5), 0, 255)."""
    return max(0, min(255, int(value + 0.5)))


def _twcode_channel(value: float) -> int:
    """0..255 of a hue channel: the same np.clip(np.floor(v * 255 + 0.5)) as before."""
    scaled = value * 255.0 + 0.5
    return max(0, min(255, int(scaled)))


def _bad_request(msg: str) -> HTTPException:
    return HTTPException(status_code=400, detail=msg)


def _server_error(msg: str) -> HTTPException:
    return HTTPException(status_code=500, detail=msg)


# sanitize inputs
def _skin_stem(raw: str) -> str:
    stem = os.path.splitext(os.path.basename(raw.strip()))[0]
    if not _NAME_RX.fullmatch(stem):
        raise _bad_request("некорректное имя.")
    return stem


# parse tw code
def _parse_twcode(raw: Optional[str]) -> Optional[int]:
    if raw is None or not raw.strip():
        return None

    s = raw.strip()
    try:
        if s.lower().startswith("0x"):
            return int(s, 16) & 0xFFFFFF
        if re.fullmatch(r"[0-9A-Fa-f]{6}", s):
            return int(s, 16) & 0xFFFFFF
        return int(s) & 0xFFFFFF
    except ValueError as e:
        raise _bad_request("неверный twcode.") from e


# tw code -> rgba (hsl-ish; ddnet style)
def _twcode_rgba(code: int) -> tuple[int, int, int, int]:
    h = ((code >> 16) & 255) / 255.0
    s = ((code >> 8) & 255) / 255.0
    l = (((code & 255) / 2) + 128) / 255.0

    if s == 0.0:
        v = _twcode_channel(l)
        return (v, v, v, 255)

    t2 = l * (1 + s) if l < 0.5 else l + s - l * s
    t1 = 2 * l - t2

    def hue_to_rgb(t: float) -> int:
        t %= 1.0
        if t < 1 / 6:
            v = t1 + (t2 - t1) * 6 * t
        elif t < 1 / 2:
            v = t2
        elif t < 2 / 3:
            v = t1 + (t2 - t1) * (2 / 3 - t) * 6
        else:
            v = t1
        return _twcode_channel(v)

    return (hue_to_rgb(h + 1 / 3), hue_to_rgb(h), hue_to_rgb(h - 1 / 3), 255)


# recolor sheet
def _scale_table(channel: int) -> list[int]:
    """Table for the sum of the three channels (0..765) of one output channel.

    The grey level of a pixel is (r + g + b) / 3, so indexing a precomputed
    table by the integer sum avoids any float work in the pixel loop while
    keeping the rounding of the previous numpy implementation.
    """
    scale = channel / 255.0
    return [_byte((total / 3.0) * scale) for total in range(766)]


def _alpha_table(alpha: int) -> list[int]:
    scale = alpha / 255.0
    return [_byte(value * scale) for value in range(256)]


def _recolor_sheet(sheet: Image.Image, body: Optional[int], foot: Optional[int]) -> Image.Image:
    """Recolours the sheet with pure Python: no numpy, a 256x128 loop.

    Every pixel keeps its shading (the grey level scales the chosen colour) and
    its alpha, exactly as the previous numpy implementation produced it; the
    tables move the arithmetic out of the loop.
    """
    if body is None and foot is None:
        return sheet

    # default codes: keep old behavior
    body_code = 0 if body is None else body
    foot_code = 0 if foot is None else foot

    br, bg, bb, ba = _twcode_rgba(body_code)
    fr, fg, fb, fa = _twcode_rgba(foot_code)
    body_rgb = (_scale_table(br), _scale_table(bg), _scale_table(bb))
    foot_rgb = (_scale_table(fr), _scale_table(fg), _scale_table(fb))
    body_alpha = _alpha_table(ba)
    foot_alpha = _alpha_table(fa)

    rgba = sheet.convert("RGBA")
    w, h = rgba.size
    src = rgba.tobytes()
    # legs: the right-most quarter, the centre half of the height
    y0, y1 = int(h * _LEG_Y0_FRAC), int(h * _LEG_Y1_FRAC)
    x0 = int(w * _LEG_X0_FRAC)
    legs_row = bytes(1 if (x >= x0) else 0 for x in range(w))

    out = bytearray(len(src))
    pos = 0
    for y in range(h):
        legs = legs_row if y0 <= y < y1 else None
        for x in range(w):
            r, g, b, a = src[pos], src[pos + 1], src[pos + 2], src[pos + 3]
            total = r + g + b
            if legs is not None and legs[x]:
                out[pos] = foot_rgb[0][total]
                out[pos + 1] = foot_rgb[1][total]
                out[pos + 2] = foot_rgb[2][total]
                out[pos + 3] = foot_alpha[a]
            else:
                out[pos] = body_rgb[0][total]
                out[pos + 1] = body_rgb[1][total]
                out[pos + 2] = body_rgb[2][total]
                out[pos + 3] = body_alpha[a]
            pos += 4

    return Image.frombytes("RGBA", (w, h), bytes(out))


# crop utility
def _crop_rgba(sheet: Image.Image, crop: tuple[int, int, int, int]) -> Image.Image:
    x, y, w, h = crop
    return sheet.crop((x, y, x + w, y + h)).convert("RGBA")


# assemble final tee
def _compose(sheet: Image.Image) -> Image.Image:
    try:
        resample = Image.Resampling.BILINEAR  # pillow >= 9
    except Exception:
        resample = Image.BILINEAR

    out = Image.new("RGBA", (_OUT_SIZE, _OUT_SIZE), (0, 0, 0, 0))

    for piece in _PIECES:
        part = _crop_rgba(sheet, piece.crop)
        target = (int(_OUT_SIZE * piece.scale[0]), int(_OUT_SIZE * piece.scale[1]))
        part = part.resize(target, resample)

        for idx, pos in enumerate(piece.anchors):
            drawn = part
            if piece.flip_after_first and idx > 0:
                drawn = part.transpose(Image.FLIP_LEFT_RIGHT)
            out.paste(drawn, pos, drawn)

    return out


# ------------------------------
# i/o and http
# ------------------------------

def _load_default_sheet() -> Image.Image:
    last_error: Optional[Exception] = None
    for path in _DEFAULT_SHEETS:
        try:
            img = Image.open(path).convert("RGBA")
        except Exception as e:
            last_error = e
            continue
        if img.size != (_SHEET_W, _SHEET_H):
            last_error = ValueError(f"{path.name} должен быть {_SHEET_W}x{_SHEET_H}.")
            continue
        return img

    raise _server_error("default.png отсутствует или повреждён.") from last_error


def _open_cached_sheet(path: Path) -> Optional[Image.Image]:
    try:
        img = Image.open(path).convert("RGBA")
        if img.size == (_SHEET_W, _SHEET_H):
            return img
    except Exception:
        pass

    # drop broken cache entry
    try:
        path.unlink(missing_ok=True)
    except Exception:
        pass
    return None


async def _download_sheet(client: httpx.AsyncClient, stem: str) -> Optional[bytes]:
    encoded = quote(stem, safe="._-")

    for tpl in _REMOTE_CANDIDATES:
        url = tpl.format(name=encoded)

        # small retry
        for _ in range(2):
            try:
                r = await client.get(url)
            except httpx.HTTPError:
                continue

            if r.status_code == 404:
                break
            if r.status_code != 200:
                continue

            data = r.content
            try:
                img = Image.open(io.BytesIO(data))
                if img.size == (_SHEET_W, _SHEET_H):
                    return data
            except Exception:
                # remote returned junk; try next candidate
                break

    return None


async def _get_sheet(client: httpx.AsyncClient, stem: str) -> Image.Image:
    cache_key = quote(stem, safe="._-")
    cache_path = _CACHE_DIR / f"{cache_key}.png"

    # try cache first
    cached = _open_cached_sheet(cache_path)
    if cached is not None:
        return cached

    # then remote
    data = await _download_sheet(client, stem)
    if data:
        try:
            cache_path.write_bytes(data)
            img = Image.open(io.BytesIO(data)).convert("RGBA")
            if img.size == (_SHEET_W, _SHEET_H):
                return img
        except Exception:
            # ignore disk/image errors and fallback
            pass

    return _load_default_sheet()


# ------------------------------
# app
# ------------------------------

from contextlib import asynccontextmanager


@asynccontextmanager
async def _lifespan(app: FastAPI):
    # shared http client
    app.state.http = httpx.AsyncClient(
        timeout=_TIMEOUT,
        limits=_LIMITS,
        follow_redirects=True,
        headers={"User-Agent": "skins-api/1.0"},
    )
    try:
        yield
    finally:
        await app.state.http.aclose()


app = FastAPI(lifespan=_lifespan)


@app.get("/health")
async def health() -> Response:
    """Probe of the container: the fallback sheet must be present and valid."""
    try:
        _load_default_sheet()
    except HTTPException as e:
        return JSONResponse({"status": "error", "detail": e.detail}, status_code=503)
    return JSONResponse({"status": "ok"})


@app.get("/render")
async def render(
    name: str = Query(..., description="skin name, without extension"),
    body: Optional[str] = Query(None, description="body twcode (dec / 0xHEX / RRGGBB)"),
    foot: Optional[str] = Query(None, description="foot twcode (dec / 0xHEX / RRGGBB)"),
) -> Response:
    # parse and validate
    stem = _skin_stem(name)
    body_code = _parse_twcode(body)
    foot_code = _parse_twcode(foot)

    # load sheet
    client: httpx.AsyncClient = app.state.http
    sheet = await _get_sheet(client, stem)

    # build output
    colored = _recolor_sheet(sheet, body_code, foot_code)
    image = _compose(colored)

    buf = io.BytesIO()
    image.save(buf, "PNG")
    return Response(
        content=buf.getvalue(),
        media_type="image/png",
        headers={"Cache-Control": "public, max-age=3600"},
    )
