"""Shared backend utilities for comfyui-reference-loader nodes.

Centralizes path normalization and containment checks, file hashing, media
directory listing, aspect ratio / crop parsing, sizing math, and audio PCM
conversion so all nodes share one consistent security and correctness boundary.
"""

import hashlib
import json
import logging
import math
import os
import re
from typing import Any

import folder_paths  # type: ignore[import-not-found]
import torch

logger = logging.getLogger("comfyui_reference_loader")

VALID_DIR_TYPES = frozenset(("input", "output", "temp"))
_ANNOTATION_RE = re.compile(r"^(.*)\s+\[([^\[\]]+)\]$")
_DRIVE_LETTER_RE = re.compile(r"^[A-Za-z]:")

# Memory / DoS safety limits
MAX_IMAGE_PIXELS_TOTAL = 500 * 1024 * 1024  # 500 MP cumulative across frames
MAX_IMAGE_FRAMES = 4096
MAX_DECODE_FRAMES = 1_000_000
DEFAULT_MAX_VIDEO_DECODE_BYTES = 8 * 1024 * 1024 * 1024  # 8 GiB float32 tensor cap


def get_pyav_error_types(av_module: Any) -> tuple[type[BaseException], ...]:
    """Return PyAV error classes across PyAV <14 (AVError) and >=14 (FFmpegError)."""
    types: list[type[BaseException]] = [OSError, ValueError, RuntimeError]
    for attr in ("FFmpegError", "AVError"):
        cls = getattr(av_module, attr, None)
        if isinstance(cls, type) and issubclass(cls, BaseException):
            types.append(cls)
    return tuple(types)


def get_max_video_decode_bytes() -> int:
    """Return the maximum decoded float32 video tensor size in bytes."""
    env_val = os.environ.get("COMFYUI_REF_LOADER_MAX_VIDEO_BYTES")
    if env_val:
        try:
            parsed = int(env_val)
            if parsed > 0:
                return parsed
        except ValueError:
            logger.warning(
                "Invalid COMFYUI_REF_LOADER_MAX_VIDEO_BYTES=%r; using default %d",
                env_val,
                DEFAULT_MAX_VIDEO_DECODE_BYTES,
            )
    return DEFAULT_MAX_VIDEO_DECODE_BYTES


ASPECT_RATIOS = [
    "None",
    "1:1 (Square)",
    "2:3 (35mm Portrait)",
    "3:2 (35mm Standard)",
    "3:4 (Standard Portrait)",
    "4:3 (Standard)",
    "4:5 (Instagram Portrait)",
    "5:4 (Photography)",
    "9:16 (Widescreen Portrait)",
    "16:9 (Widescreen)",
    "16:10 (Display)",
    "21:9 (Ultrawide)",
]

ASPECT_RATIO_VALUES: dict[str, tuple[int, int] | None] = {
    "None": None,
    "none": None,
    "1:1 (Square)": (1, 1),
    "1:1": (1, 1),
    "2:3 (35mm Portrait)": (2, 3),
    "2:3": (2, 3),
    "3:2 (35mm Standard)": (3, 2),
    "3:2": (3, 2),
    "3:4 (Standard Portrait)": (3, 4),
    "3:4": (3, 4),
    "4:3 (Standard)": (4, 3),
    "4:3": (4, 3),
    "4:5 (Instagram Portrait)": (4, 5),
    "4:5": (4, 5),
    "5:4 (Photography)": (5, 4),
    "5:4": (5, 4),
    "9:16 (Widescreen Portrait)": (9, 16),
    "9:16": (9, 16),
    "16:9 (Widescreen)": (16, 9),
    "16:9": (16, 9),
    "16:10 (Display)": (16, 10),
    "16:10": (16, 10),
    "21:9 (Ultrawide)": (21, 9),
    "21:9": (21, 9),
    # Legacy presets
    "9:21": (9, 21),
    "10:16": (10, 16),
    "2:1": (2, 1),
    "1:2": (1, 2),
}

DIVISIBLE_BY = [
    "disabled",
    "8",
    "16",
    "32",
    "64",
]


def parse_aspect_ratio(val: str | None) -> tuple[int, int] | None:
    """Parse aspect ratio string into (w, h) tuple, or None for free/disabled."""
    if not val:
        return None
    val_str = str(val).strip()
    if val_str.lower() in ("none", "free", "disabled", "custom"):
        return None
    if val_str in ASPECT_RATIO_VALUES:
        return ASPECT_RATIO_VALUES[val_str]
    match = re.match(r"^(\d+(?:\.\d+)?)\s*[:/x]\s*(\d+(?:\.\d+)?)", val_str)
    if match:
        try:
            w = float(match.group(1))
            h = float(match.group(2))
            if w > 0 and h > 0 and math.isfinite(w) and math.isfinite(h):
                if w.is_integer() and h.is_integer():
                    return (int(w), int(h))
                return (round(w * 1000), round(h * 1000))
        except (ValueError, TypeError):
            return None
    return None


def _parse_crop(
    crop: Any, width: int, height: int
) -> tuple[int, int, int, int] | None:
    """Return (x0, y0, x1, y1) pixel box, or None for full image."""
    if not crop or width <= 0 or height <= 0:
        return None
    try:
        data = crop if isinstance(crop, dict) else json.loads(str(crop))
        if not isinstance(data, dict):
            return None
        x = float(data.get("x", 0))
        y = float(data.get("y", 0))
        w = float(data.get("w", data.get("width", 1)))
        h = float(data.get("h", data.get("height", 1)))
        if not all(math.isfinite(v) for v in (x, y, w, h)):
            return None
        if w <= 0 or h <= 0:
            return None
    except (ValueError, KeyError, TypeError):
        return None
    x0 = max(0, min(width - 1, round(x * width)))
    y0 = max(0, min(height - 1, round(y * height)))
    x1 = max(x0 + 1, min(width, round((x + w) * width)))
    y1 = max(y0 + 1, min(height, round((y + h) * height)))
    if x0 == 0 and y0 == 0 and x1 == width and y1 == height:
        return None
    return (x0, y0, x1, y1)


def compute_scaled_dims(
    width: int,
    height: int,
    max_megapixels: float = 0.0,
    divisible_by: str = "disabled",
    min_div: int = 1,
) -> tuple[int, int]:
    """Compute output (width, height) after megapixel capping and grid alignment."""
    new_width, new_height = max(1, int(width)), max(1, int(height))

    try:
        max_mp = float(max_megapixels)
        if not math.isfinite(max_mp) or max_mp <= 0:
            max_mp = 0.0
    except (TypeError, ValueError):
        max_mp = 0.0

    if max_mp > 0.0:
        target = max_mp * 1024 * 1024
        current = new_width * new_height
        if current > target:
            scale = (target / current) ** 0.5
            new_width = max(1, round(new_width * scale))
            new_height = max(1, round(new_height * scale))

    div = max(1, int(min_div))
    if divisible_by != "disabled":
        try:
            user_div = int(divisible_by)
            if user_div > 1:
                div = user_div
        except (ValueError, TypeError):
            logger.debug("Invalid divisible_by=%r; using %d", divisible_by, div)

    if div > 1:
        new_width = max(div, round(new_width / div) * div)
        new_height = max(div, round(new_height / div) * div)

    return new_width, new_height


def _f32_pcm(wav: torch.Tensor) -> torch.Tensor:
    """Convert audio tensor to float 32-bit PCM format (-1.0 to 1.0)."""
    if wav.dtype.is_floating_point:
        return wav.to(torch.float32)
    if wav.dtype == torch.int16:
        return wav.float() / 32768.0
    if wav.dtype == torch.int32:
        return wav.float() / 2147483648.0
    if wav.dtype == torch.int8:
        return wav.float() / 128.0
    if wav.dtype == torch.uint8:
        return (wav.float() - 128.0) / 128.0
    return wav.to(torch.float32)


def normalize_media_arg(value: Any) -> Any:
    """Extract an annotated filepath string if media input was passed as a dict."""
    if isinstance(value, dict):
        fn = value.get("filename") or value.get("name") or ""
        sub = value.get("subfolder") or ""
        t = value.get("type") or "input"
        if not isinstance(fn, str) or not isinstance(sub, str) or not isinstance(t, str):
            return ""
        if sub:
            fn = f"{sub}/{fn}"
        if t and t != "input":
            fn = f"{fn} [{t}]"
        return fn
    return value


def is_within_directory(directory: str, target: str) -> bool:
    """Return True if `target` resolves via realpath inside `directory`."""
    try:
        real_dir = os.path.realpath(directory)
        real_target = os.path.realpath(target)
        return os.path.commonpath((real_dir, real_target)) == real_dir
    except ValueError:
        return False


def _get_base_dir_for_type(dir_type: str) -> str | None:
    """Resolve ComfyUI base directory for an allowed folder type."""
    if dir_type not in VALID_DIR_TYPES:
        return None
    getter = getattr(folder_paths, "get_directory_by_type", None)
    if callable(getter):
        result = getter(dir_type)
        if result:
            return result
    if dir_type == "input":
        return folder_paths.get_input_directory()
    if dir_type == "output":
        return folder_paths.get_output_directory()
    if dir_type == "temp":
        return folder_paths.get_temp_directory()
    return None


def _is_safe_relative_subpath(rel_path: str) -> bool:
    """Reject empty paths, null bytes, leading slashes, drive letters, and traversal."""
    if not rel_path or "\x00" in rel_path:
        return False
    if rel_path.startswith(("/", "\\")):
        return False
    if _DRIVE_LETTER_RE.match(rel_path):
        return False
    parts = rel_path.replace("\\", "/").split("/")
    return all(part not in ("", "..", ".") for part in parts)


def resolve_safe_filepath(media_arg: Any, node_name: str = "ReferenceLoader") -> str:
    """Resolve an annotated ComfyUI media path with strict directory containment.

    Protects against path traversal (`..`), absolute paths, Windows drive-letter
    escapes, unknown `[type]` annotations, null bytes, and symlinks pointing
    outside ComfyUI's configured `input`/`output`/`temp` directories — even on
    older ComfyUI cores whose `folder_paths.get_annotated_filepath` lacks guards.
    """
    normalized = normalize_media_arg(media_arg)
    if not isinstance(normalized, str) or not normalized.strip() or normalized.strip().lower() == "none":
        raise ValueError(f"{node_name}: No file selected.")
    if "\x00" in normalized:
        raise ValueError(f"{node_name}: Invalid file path: {normalized!r}")

    dir_type = "input"
    rel_name = normalized
    match = _ANNOTATION_RE.match(normalized)
    if match:
        rel_name = match.group(1)
        dir_type = match.group(2)
        if dir_type not in VALID_DIR_TYPES:
            raise ValueError(f"{node_name}: Unsupported directory type: {dir_type!r}")

    if not _is_safe_relative_subpath(rel_name):
        raise ValueError(f"{node_name}: Unsafe file path: {normalized!r}")

    base_dir = _get_base_dir_for_type(dir_type)
    if not base_dir:
        raise ValueError(f"{node_name}: Unable to resolve directory for type {dir_type!r}")

    # Delegate to ComfyUI's annotated resolver when available, then verify containment.
    try:
        candidate = folder_paths.get_annotated_filepath(normalized)
    except (ValueError, TypeError, OSError, AttributeError) as exc:
        logger.debug("folder_paths.get_annotated_filepath fallback for %r: %s", normalized, exc)
        candidate = os.path.abspath(os.path.join(base_dir, rel_name))

    candidate = os.path.abspath(candidate)
    if not is_within_directory(base_dir, candidate):
        raise ValueError(f"{node_name}: Path escapes {dir_type} directory: {normalized!r}")

    return candidate


def exists_safe_filepath(media_arg: Any) -> bool:
    """Return True iff `media_arg` resolves safely inside an allowed ComfyUI dir and exists."""
    try:
        filepath = resolve_safe_filepath(media_arg)
    except ValueError:
        return False
    return os.path.isfile(filepath)


def hash_file_and_params(filepath: str, *params: Any) -> str:
    """Fast partial SHA-256 fingerprint combining file metadata, head/tail bytes, and params."""
    stat = os.stat(filepath)
    m = hashlib.sha256()
    m.update(f"{stat.st_size}:{stat.st_mtime_ns}".encode())
    with open(filepath, "rb") as f:
        m.update(f.read(65536))
        if stat.st_size > 65536:
            f.seek(max(0, stat.st_size - 65536))
            m.update(f.read(65536))
    m.update(json.dumps(params, sort_keys=True, default=str).encode())
    return m.digest().hex()


def list_media_files(
    input_dir: str,
    content_types: list[str],
    fallback_exts: tuple[str, ...],
) -> list[str]:
    """List files in `input_dir` filtered by ComfyUI MIME types with extension fallback."""
    if not input_dir or not os.path.exists(input_dir):
        return []
    try:
        files = [
            f
            for f in os.listdir(input_dir)
            if os.path.isfile(os.path.join(input_dir, f))
        ]
    except OSError as exc:
        logger.warning("Failed to list directory %r: %s", input_dir, exc)
        return []

    filter_fn = getattr(folder_paths, "filter_files_content_types", None)
    if filter_fn is not None:
        try:
            return filter_fn(files, content_types)
        except (TypeError, ValueError, OSError, AttributeError, KeyError) as exc:
            logger.debug(
                "filter_files_content_types failed for %s, falling back to extensions: %s",
                content_types,
                exc,
            )

    return [f for f in files if f.lower().endswith(fallback_exts)]
