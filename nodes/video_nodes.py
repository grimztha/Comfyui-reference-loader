"""Video processing nodes: LoadVideoCrop with visual frame timeline, audio extraction, model quantization, and crop controls."""

import os
import re
from typing import Optional

import folder_paths  # type: ignore[import-not-found]
import torch

from .common import (
    ASPECT_RATIO_VALUES,
    ASPECT_RATIOS,
    DIVISIBLE_BY,
    MAX_DECODE_FRAMES,
    _f32_pcm,
    _parse_crop,
    compute_scaled_dims,
    exists_safe_filepath,
    hash_file_and_params,
    list_media_files,
    logger,
    normalize_media_arg,
    parse_aspect_ratio,
    resolve_safe_filepath,
)
from .video_io import _load_video_and_audio

# Model quantization presets
QUANTIZE_FREE = "free"
QUANTIZE_CUSTOM = "custom (multiple of N)"

QUANTIZE_PRESETS: dict[str, tuple[int, int]] = {
    "Wan (4n+1)": (4, 1),
    "Hunyuan (4n+1)": (4, 1),
    "LTX (8n+1)": (8, 1),
    "Cosmos (8n+1)": (8, 1),
    "Mochi (6n+1)": (6, 1),
    "MiniMax H3 (17n+5)": (17, 5),
}

QUANTIZE_MODES = [QUANTIZE_FREE, *QUANTIZE_PRESETS.keys(), QUANTIZE_CUSTOM]
QUANTIZE_ROUND_UP = {"MiniMax H3 (17n+5)"}

FIT_MODES = [
    "contain",
    "cover",
    "stretch",
]

VIDEO_EXTS = (".mp4", ".mov", ".mkv", ".webm", ".avi", ".gif", ".webp", ".m4v")


def quantize_grid(mode: str, k: int = 8) -> Optional[tuple[int, int]]:
    """Return (step, offset) for a quantization mode, or None for free."""
    if mode == QUANTIZE_CUSTOM:
        try:
            return (max(1, int(k)), 0)
        except (TypeError, ValueError):
            return (1, 0)
    return QUANTIZE_PRESETS.get(mode)


def first_stop(step: int, offset: int) -> int:
    """Smallest valid count for model quantization."""
    return offset if offset > 1 else offset + step


def quantize_count(n: int, mode: str, k: int = 8, allow_round_up: bool = True) -> int:
    """Round a frame count to a valid count for the chosen model.

    When `allow_round_up=False` (used when auto-trimming a decoded video batch),
    the result never exceeds `n` unless `n < first_stop`.
    """
    try:
        n = max(0, int(n))
    except (TypeError, ValueError):
        n = 0
    grid = quantize_grid(mode, k)
    if grid is None or n == 0:
        return n
    step, offset = grid
    low = first_stop(step, offset)
    if n <= low:
        return low
    if allow_round_up and mode in QUANTIZE_ROUND_UP:
        return offset + ((n - offset + step - 1) // step) * step
    return offset + ((n - offset) // step) * step


def _resize(chw: torch.Tensor, width: int, height: int) -> torch.Tensor:
    """Resize [N, C, H, W] tensor using antialiased interpolation."""
    import comfy.utils  # type: ignore[import-not-found]

    src_h, src_w = chw.shape[-2], chw.shape[-1]
    if width * 2 <= src_w and height * 2 <= src_h:
        return torch.nn.functional.interpolate(chw, size=(height, width), mode="area")
    if width * height < src_w * src_h:
        return torch.nn.functional.interpolate(
            chw,
            size=(height, width),
            mode="bicubic",
            antialias=True,
            align_corners=False,
        )
    return comfy.utils.common_upscale(chw, width, height, "lanczos", "disabled")


def fit_frames(
    t: torch.Tensor, width: int, height: int, mode: str
) -> tuple[torch.Tensor, torch.Tensor]:
    """Fit [N, H, W, C] frames to target width and height using contain, cover, or stretch."""
    n, src_h, src_w, c = t.shape
    if width <= 0 or height <= 0:
        return t, torch.zeros((n, src_h, src_w), dtype=torch.float32, device=t.device)
    if src_h == height and src_w == width:
        return t, torch.zeros((n, height, width), dtype=torch.float32, device=t.device)

    chw = t.movedim(-1, 1)  # [N, C, H, W]
    mask = torch.zeros((n, height, width), dtype=torch.float32, device=t.device)

    if mode == "cover":
        try:
            keep_w = max(1, min(src_w, int(round(src_h * width / height))))
            keep_h = max(1, min(src_h, int(round(src_w * height / width))))
        except (TypeError, ValueError, ZeroDivisionError):
            keep_w, keep_h = width, height
        x, y = max(0, (src_w - keep_w) // 2), max(0, (src_h - keep_h) // 2)
        out = _resize(chw[:, :, y : y + keep_h, x : x + keep_w], width, height)
    elif mode == "stretch":
        out = _resize(chw, width, height)
    else:  # contain
        scale = min(width / max(1, src_w), height / max(1, src_h))
        try:
            inner_w = max(1, min(width, int(round(src_w * scale))))
            inner_h = max(1, min(height, int(round(src_h * scale))))
        except (TypeError, ValueError, ZeroDivisionError):
            inner_w, inner_h = width, height
        inner = _resize(chw, inner_w, inner_h)
        out = torch.zeros((n, c, height, width), dtype=chw.dtype, device=chw.device)
        y = max(0, (height - inner_h) // 2)
        x = max(0, (width - inner_w) // 2)
        out[:, :, y : y + inner_h, x : x + inner_w] = inner
        if inner_w < width or inner_h < height:
            mask = torch.ones((n, height, width), dtype=torch.float32, device=t.device)
            mask[:, y : y + inner_h, x : x + inner_w] = 0.0

    return out.movedim(1, -1).clamp(0.0, 1.0), mask.clamp(0.0, 1.0)


class LoadVideoCrop:
    CATEGORY = "reference_loader/video"
    FUNCTION = "load"
    RETURN_TYPES = (
        "IMAGE",
        "AUDIO",
        "MASK",
        "INT",
        "INT",
        "FLOAT",
        "INT",
        "FLOAT",
        "INT",
        "IMAGE",
        "STRING",
    )
    RETURN_NAMES = (
        "images",
        "audio",
        "mask",
        "width",
        "height",
        "fps",
        "frame_count",
        "duration",
        "current_frame",
        "current_image",
        "markers",
    )
    DESCRIPTION = (
        "Loads a video and audio with a visual filmstrip timeline, live preview monitor, "
        "crop controls, trim handles, diffusion model frame quantization, and markers."
    )

    OUTPUT_TOOLTIPS = (
        "Video frame batch [N, H, W, 3], cropped and quantized.",
        "Synchronized audio track trimmed to match the video range.",
        "Mask (1.0 for letterbox padding, 0.0 for video content).",
        "Output width in pixels.",
        "Output height in pixels.",
        "Effective frame rate (FPS).",
        "Number of output frames.",
        "Total duration in seconds.",
        "Current playhead frame index.",
        "Single frame [1, H, W, 3] under the playhead.",
        "Comma-separated marker frame indices relative to output batch.",
    )

    _normalize_video_arg = staticmethod(normalize_media_arg)

    @classmethod
    def _list_video_files(cls, input_dir: str) -> list[str]:
        """List video files in input directory."""
        return list_media_files(input_dir, ["video", "image"], VIDEO_EXTS)

    @classmethod
    def INPUT_TYPES(cls):
        try:
            input_dir = folder_paths.get_input_directory()
            os.makedirs(input_dir, exist_ok=True)
            files = sorted(cls._list_video_files(input_dir))
        except Exception as exc:
            logger.warning("LoadVideoCrop.INPUT_TYPES failed to list input files: %s", exc)
            files = []

        return {
            "required": {
                "video": (
                    files,
                    {
                        "video_upload": True,
                        "tooltip": "The video file to load. Upload, drag & drop, or pick an existing file.",
                    },
                ),
                "start_frame": (
                    "INT",
                    {
                        "default": 0,
                        "min": 0,
                        "max": 1000000,
                        "step": 1,
                        "tooltip": "Trim start frame (0 = start of video).",
                    },
                ),
                "frame_count": (
                    "INT",
                    {
                        "default": 0,
                        "min": 0,
                        "max": 1000000,
                        "step": 1,
                        "tooltip": "Number of frames to load (0 = load to end).",
                    },
                ),
                "fps": (
                    "FLOAT",
                    {
                        "default": 0.0,
                        "min": 0.0,
                        "max": 240.0,
                        "step": 0.01,
                        "tooltip": "Target frame rate (0 = keep native FPS).",
                    },
                ),
                "model_quantize": (
                    QUANTIZE_MODES,
                    {
                        "default": QUANTIZE_FREE,
                        "tooltip": "Snap frame count to diffusion model requirements (Wan, Hunyuan, LTX, Cosmos, Mochi, MiniMax H3).",
                    },
                ),
                "quantize_n": (
                    "INT",
                    {
                        "default": 8,
                        "min": 1,
                        "max": 256,
                        "step": 1,
                        "tooltip": "Custom multiple when 'custom (multiple of N)' is selected.",
                    },
                ),
                "aspect_ratio": (
                    ASPECT_RATIOS,
                    {
                        "default": "None",
                        "tooltip": "Lock crop selection or output to standard aspect ratios (16:9, 9:16, 1:1, etc.).",
                    },
                ),
                "max_megapixels": (
                    "FLOAT",
                    {
                        "default": 0.0,
                        "min": 0.0,
                        "max": 128.0,
                        "step": 0.01,
                        "tooltip": "Downscale frames if total pixels exceed this megapixel limit (0 = disable).",
                    },
                ),
                "divisible_by": (
                    DIVISIBLE_BY,
                    {
                        "default": "disabled",
                        "tooltip": "Snap output dimensions to multiples of 8, 16, 32, or 64 for model compatibility.",
                    },
                ),
                "fit": (
                    FIT_MODES,
                    {
                        "default": "contain",
                        "tooltip": "Fitting mode when aspect ratio changes: contain (pad), cover (crop), stretch.",
                    },
                ),
                "crop": (
                    "STRING",
                    {
                        "default": "",
                        "tooltip": "Crop box JSON managed interactively by the preview monitor.",
                    },
                ),
                "markers": (
                    "STRING",
                    {
                        "default": "",
                        "tooltip": "Marker frame indices managed interactively on the timeline (press M to mark).",
                    },
                ),
                "playhead": (
                    "INT",
                    {
                        "default": 0,
                        "min": 0,
                        "max": 1000000,
                        "step": 1,
                        "tooltip": "Current playhead frame position.",
                    },
                ),
            },
        }

    def load(
        self,
        video: str,
        start_frame: int = 0,
        frame_count: int = 0,
        fps: float = 0.0,
        model_quantize: str = QUANTIZE_FREE,
        quantize_n: int = 8,
        aspect_ratio: str = "None",
        max_megapixels: float = 0.0,
        divisible_by: str = "disabled",
        fit: str = "contain",
        crop: str = "",
        markers: str = "",
        playhead: int = 0,
        **kwargs,
    ):
        video_path = resolve_safe_filepath(video, node_name="LoadVideoCrop")
        try:
            start_f = max(0, int(start_frame))
            req_count = max(0, int(frame_count))
        except (TypeError, ValueError):
            start_f, req_count = 0, 0

        if req_count > 0:
            req_count = quantize_count(req_count, model_quantize, quantize_n)

        # Decode video frames (with spatial crop applied during uint8 decode) and audio
        try:
            target_fps = float(fps)
        except (TypeError, ValueError):
            target_fps = 0.0

        frames, audio, effective_fps, _total_src = _load_video_and_audio(
            video_path,
            start_frame=start_f,
            frame_count=req_count,
            target_fps=target_fps,
            crop=crop,
        )

        # Quantize decoded frames when frame_count was 0 (auto)
        try:
            count = int(frames.shape[0])
        except (TypeError, ValueError):
            count = 0
        if req_count <= 0 and model_quantize != QUANTIZE_FREE:
            quantized_total = quantize_count(
                count, model_quantize, quantize_n, allow_round_up=False
            )
            if 0 < quantized_total < count:
                frames = frames[:quantized_total]
                count = quantized_total
                if audio is not None and "waveform" in audio:
                    sr = audio["sample_rate"]
                    try:
                        max_s = int(round((count / effective_fps) * sr))
                    except (TypeError, ValueError, ZeroDivisionError):
                        max_s = audio["waveform"].shape[-1]
                    audio["waveform"] = audio["waveform"][:, :, :max_s].contiguous()

        if count <= 0:
            raise ValueError("LoadVideoCrop: No frames could be extracted.")

        # Aspect ratio and resolution sizing
        height, width = frames.shape[1], frames.shape[2]
        new_width, new_height = width, height

        ar_tuple = parse_aspect_ratio(aspect_ratio)
        if ar_tuple is not None:
            w_part, h_part = ar_tuple
            target_aspect = w_part / h_part
            current_aspect = width / max(1, height)
            if abs(current_aspect - target_aspect) > 0.005:
                try:
                    if fit == "cover":
                        if current_aspect > target_aspect:
                            crop_w = max(1, min(width, int(round(height * target_aspect))))
                            cx = max(0, (width - crop_w) // 2)
                            frames = frames[:, :, cx : cx + crop_w, :]
                        else:
                            crop_h = max(1, min(height, int(round(width / target_aspect))))
                            cy = max(0, (height - crop_h) // 2)
                            frames = frames[:, cy : cy + crop_h, :, :]
                        height, width = frames.shape[1], frames.shape[2]
                        new_width, new_height = width, height
                    elif fit == "contain":
                        if current_aspect > target_aspect:
                            new_height = max(1, int(round(width / target_aspect)))
                        else:
                            new_width = max(1, int(round(height * target_aspect)))
                    elif fit == "stretch":
                        if current_aspect > target_aspect:
                            new_width = max(1, int(round(height * target_aspect)))
                        else:
                            new_height = max(1, int(round(width / target_aspect)))
                except (TypeError, ValueError, ZeroDivisionError):
                    pass

        # Megapixel cap & divisible_by alignment (minimum multiple of 2 for video codecs)
        new_width, new_height = compute_scaled_dims(
            new_width,
            new_height,
            max_megapixels=max_megapixels,
            divisible_by=divisible_by,
            min_div=2,
        )

        if new_width != frames.shape[2] or new_height != frames.shape[1]:
            frames, mask = fit_frames(frames, new_width, new_height, fit)
        else:
            mask = torch.zeros(
                (frames.shape[0], frames.shape[1], frames.shape[2]), dtype=torch.float32
            )

        try:
            out_w = int(frames.shape[2])
            out_h = int(frames.shape[1])
            out_count = int(frames.shape[0])
            duration = float(out_count / effective_fps) if effective_fps > 0 else 0.0
            cur_idx = max(0, min(out_count - 1, int(playhead)))
        except (TypeError, ValueError, ZeroDivisionError):
            out_w, out_h, out_count, duration, cur_idx = (
                int(frames.shape[2]),
                int(frames.shape[1]),
                int(frames.shape[0]),
                0.0,
                0,
            )
        current_image = frames[cur_idx : cur_idx + 1].clone()

        # Parse freeze markers
        parsed_markers = []
        if markers:
            for m in re.findall(r"-?\d+", str(markers)):
                try:
                    idx = int(m)
                    if idx < 0:
                        idx = out_count + idx
                    if 0 <= idx < out_count and idx not in parsed_markers:
                        parsed_markers.append(idx)
                except ValueError:
                    pass
        parsed_markers.sort()
        markers_str = ", ".join(str(m) for m in parsed_markers)

        # Silent audio fallback if source video had no audio track
        if audio is None or audio.get("waveform") is None or audio["waveform"].shape[-1] == 0:
            try:
                silent_samples = max(1, int(round(duration * 44100)))
            except (TypeError, ValueError, OverflowError):
                silent_samples = 44100
            audio = {
                "waveform": torch.zeros((1, 2, silent_samples), dtype=torch.float32),
                "sample_rate": 44100,
            }

        try:
            out_fps = float(effective_fps)
        except (TypeError, ValueError):
            out_fps = 0.0

        return (
            frames,
            audio,
            mask,
            out_w,
            out_h,
            out_fps,
            out_count,
            duration,
            cur_idx,
            current_image,
            markers_str,
        )

    @classmethod
    def IS_CHANGED(
        cls,
        video: str,
        start_frame: int = 0,
        frame_count: int = 0,
        fps: float = 0.0,
        model_quantize: str = QUANTIZE_FREE,
        quantize_n: int = 8,
        aspect_ratio: str = "None",
        max_megapixels: float = 0.0,
        divisible_by: str = "disabled",
        fit: str = "contain",
        crop: str = "",
        markers: str = "",
        playhead: int = 0,
        **kwargs,
    ) -> str:
        try:
            video_path = resolve_safe_filepath(video, node_name="LoadVideoCrop")
            if not os.path.isfile(video_path):
                return ""
            try:
                fps_val = round(float(fps), 3)
            except (TypeError, ValueError):
                fps_val = 0.0
            return hash_file_and_params(
                video_path,
                start_frame,
                frame_count,
                fps_val,
                model_quantize,
                quantize_n,
                aspect_ratio,
                max_megapixels,
                divisible_by,
                fit,
                crop,
                markers,
                playhead,
            )
        except Exception:
            return (
                f"{video}:{start_frame}:{frame_count}:{fps}:{model_quantize}:{quantize_n}:"
                f"{aspect_ratio}:{max_megapixels}:{divisible_by}:{fit}:{crop}:{markers}:{playhead}"
            )

    @classmethod
    def VALIDATE_INPUTS(
        cls,
        video: str,
        start_frame: int = 0,
        frame_count: int = 0,
        fps: float = 0.0,
        model_quantize: str = QUANTIZE_FREE,
        quantize_n: int = 8,
        aspect_ratio: str = "None",
        max_megapixels: float = 0.0,
        divisible_by: str = "disabled",
        fit: str = "contain",
        crop: str = "",
        markers: str = "",
        playhead: int = 0,
        **kwargs,
    ):
        normalized = cls._normalize_video_arg(video)
        if not normalized:
            return "No video file selected"
        if not isinstance(normalized, str) or not exists_safe_filepath(normalized):
            return f"Invalid video file: {normalized}"
        return True


__all__ = [
    "ASPECT_RATIOS",
    "ASPECT_RATIO_VALUES",
    "DIVISIBLE_BY",
    "FIT_MODES",
    "MAX_DECODE_FRAMES",
    "QUANTIZE_CUSTOM",
    "QUANTIZE_FREE",
    "QUANTIZE_MODES",
    "QUANTIZE_PRESETS",
    "QUANTIZE_ROUND_UP",
    "LoadVideoCrop",
    "_f32_pcm",
    "_load_video_and_audio",
    "_parse_crop",
    "first_stop",
    "fit_frames",
    "parse_aspect_ratio",
    "quantize_count",
    "quantize_grid",
]
