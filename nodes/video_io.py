"""PyAV video and synchronized audio decoding utilities for LoadVideoCrop."""

import math
import os
from typing import Any

import torch

from .common import (
    MAX_DECODE_FRAMES,
    _f32_pcm,
    _parse_crop,
    get_max_video_decode_bytes,
    get_pyav_error_types,
    logger,
)


def _stream_start_sec(stream) -> float:
    """Return stream initial timestamp in seconds, or 0.0 when unavailable."""
    try:
        if stream.start_time is not None and stream.time_base:
            val = float(stream.start_time * stream.time_base)
            if math.isfinite(val):
                return val
    except (TypeError, ValueError):
        logger.debug("Unable to parse stream start_time for %r", stream)
    return 0.0


def _decode_audio_frame_tensor(aframe, n_channels: int) -> torch.Tensor:
    """Convert a PyAV AudioFrame into a 2D [channels, samples] tensor."""
    buf = torch.from_numpy(aframe.to_ndarray())
    if getattr(aframe.format, "is_planar", False):
        if buf.dim() == 1:
            buf = buf.unsqueeze(0)
    else:
        if n_channels > 1:
            buf = buf.reshape(-1, n_channels).t()
        elif buf.dim() == 1:
            buf = buf.unsqueeze(0)
    return buf


def _safe_container_seek(
    container,
    pts: int,
    *,
    av_errors: tuple[type[BaseException], ...],
    stream=None,
    label: str = "video",
) -> bool:
    """Seek a PyAV container and log at debug level on failure."""
    try:
        if stream is not None:
            container.seek(pts, stream=stream)
        else:
            container.seek(pts)
        return True
    except av_errors as exc:
        logger.debug("Container %s seek(%s) failed: %s", label, pts, exc)
        return False


def _load_video_and_audio(
    filepath: str,
    start_frame: int = 0,
    frame_count: int = 0,
    target_fps: float = 0.0,
    crop: Any = "",
) -> tuple[torch.Tensor, dict | None, float, int]:
    """Decode video frames (with optional spatial crop-during-decode) and audio track.

    When `crop` is provided, each decoded uint8 RGB frame is cropped immediately
    before tensor allocation, dramatically reducing peak RAM usage on high-res videos.
    """
    import av  # type: ignore[import-not-found]

    if not filepath or not os.path.isfile(filepath):
        raise FileNotFoundError(f"Video file not found: {filepath}")

    av_errors = get_pyav_error_types(av)
    max_bytes = get_max_video_decode_bytes()

    with av.open(filepath) as container:
        if not container.streams.video:
            raise ValueError(f"No video stream found in file: {filepath}")

        vstream = container.streams.video[0]
        try:
            src_fps = float(vstream.average_rate or vstream.r_frame_rate or 24.0)
        except (TypeError, ValueError, ZeroDivisionError):
            src_fps = 24.0
        if src_fps <= 0 or not math.isfinite(src_fps):
            src_fps = 24.0

        effective_fps = target_fps if target_fps > 0.0 else src_fps
        vstream.thread_type = "AUTO"

        v_start_sec = _stream_start_sec(vstream)
        base_pts_sec: float | None = v_start_sec if v_start_sec != 0.0 else None

        # Seek close to start frame if needed
        seek_offset_sec = max(0.0, (start_frame / src_fps) - 0.5)
        if seek_offset_sec > 0.5 and vstream.time_base:
            seek_sec = v_start_sec + seek_offset_sec
            try:
                seek_pts = int(seek_sec / float(vstream.time_base))
            except (TypeError, ValueError, ZeroDivisionError):
                seek_pts = 0
            if not _safe_container_seek(
                container, seek_pts, av_errors=av_errors, stream=vstream, label="video"
            ):
                _safe_container_seek(container, 0, av_errors=av_errors, label="video")

        raw_frames = []
        crop_box: tuple[int, int, int, int] | None = None
        crop_computed = False
        frame_idx = 0
        total_decoded = 0
        approx_float_bytes = 0

        def _maybe_crop_and_append(frame_obj, frames_out: list) -> None:
            nonlocal crop_box, crop_computed, approx_float_bytes
            arr = frame_obj.to_ndarray(format="rgb24")
            if not crop_computed:
                crop_box = _parse_crop(crop, arr.shape[1], arr.shape[0])
                crop_computed = True
            if crop_box is not None:
                x0, y0, x1, y1 = crop_box
                arr = arr[y0:y1, x0:x1, :].copy()
            frames_out.append(arr)
            approx_float_bytes += arr.size * 4  # float32 output size
            if len(frames_out) > MAX_DECODE_FRAMES:
                raise ValueError(
                    f"Video too long: more than {MAX_DECODE_FRAMES} frames decoded. "
                    "Set frame_count to bound the load."
                )
            if approx_float_bytes > max_bytes:
                raise ValueError(
                    f"Decoded video exceeds memory limit ({max_bytes // (1024 * 1024)} MB). "
                    "Set frame_count or crop to bound memory usage."
                )

        for frame in container.decode(vstream):
            try:
                if frame.pts is not None and vstream.time_base:
                    raw_pts_sec = float(frame.pts * vstream.time_base)
                    if base_pts_sec is None:
                        base_pts_sec = raw_pts_sec if start_frame == 0 else 0.0
                    pts_sec = max(0.0, raw_pts_sec - base_pts_sec)
                else:
                    pts_sec = total_decoded / src_fps
                approx_src_idx = round(pts_sec * src_fps)
            except (TypeError, ValueError, ZeroDivisionError):
                pts_sec = total_decoded / src_fps
                approx_src_idx = total_decoded

            if approx_src_idx < start_frame and frame_idx < start_frame:
                frame_idx = max(frame_idx + 1, approx_src_idx)
                continue

            _maybe_crop_and_append(frame, raw_frames)
            frame_idx += 1
            total_decoded += 1

            if (
                frame_count > 0
                and len(raw_frames)
                >= frame_count * max(1.0, src_fps / effective_fps) + 10
            ):
                break

        if not raw_frames:
            _safe_container_seek(container, 0, av_errors=av_errors, label="video")
            crop_computed = False
            approx_float_bytes = 0
            for frame in container.decode(vstream):
                _maybe_crop_and_append(frame, raw_frames)
                if frame_count > 0 and len(raw_frames) >= start_frame + frame_count:
                    break
            raw_frames = raw_frames[start_frame:]

        if not raw_frames:
            raise ValueError(f"No frames could be decoded from video: {filepath}")

        # Resample frame rate if target FPS differs from source
        total_src = len(raw_frames)
        if target_fps > 0.0 and abs(target_fps - src_fps) > 0.01:
            try:
                req_count = (
                    frame_count
                    if frame_count > 0
                    else max(1, round(total_src * (target_fps / src_fps)))
                )
                req_count = max(1, req_count)
                picks = [
                    min(total_src - 1, max(0, round(i * (src_fps / target_fps))))
                    for i in range(req_count)
                ]
            except (TypeError, ValueError, ZeroDivisionError):
                fallback = frame_count if frame_count > 0 else total_src
                picks = list(range(min(fallback, total_src)))
            selected = [raw_frames[i] for i in picks]
        else:
            selected = raw_frames[:frame_count] if frame_count > 0 else raw_frames

        if not selected:
            selected = [raw_frames[0]]

        # Convert selected frames to torch float32 tensor efficiently
        num_frames = len(selected)
        fh, fw, fc = selected[0].shape
        required_bytes = num_frames * fh * fw * fc * 4
        if required_bytes > max_bytes:
            raise ValueError(
                f"Video tensor size ({required_bytes // (1024 * 1024)} MB) exceeds "
                f"memory limit ({max_bytes // (1024 * 1024)} MB)."
            )

        frames_tensor = torch.empty((num_frames, fh, fw, fc), dtype=torch.float32)
        for idx in range(num_frames):
            frames_tensor[idx] = (
                torch.from_numpy(selected[idx]).to(dtype=torch.float32).div_(255.0)
            )
            selected[idx] = None
        del raw_frames
        del selected

        # Extract and slice synchronized audio track
        audio_dict = None
        if container.streams.audio:
            try:
                astream = container.streams.audio[0]
                sr = astream.codec_context.sample_rate or 44100
                n_channels = astream.channels or 1
                a_start_sec = _stream_start_sec(astream)

                start_sec = a_start_sec + (start_frame / src_fps)
                duration_sec = num_frames / effective_fps
                seek_audio_sec = max(0.0, start_sec - 1.0)

                if astream.time_base and seek_audio_sec > 0.5:
                    pts = int(seek_audio_sec / float(astream.time_base))
                    if not _safe_container_seek(
                        container, pts, av_errors=av_errors, stream=astream, label="audio"
                    ):
                        _safe_container_seek(container, 0, av_errors=av_errors, label="audio")
                else:
                    _safe_container_seek(container, 0, av_errors=av_errors, label="audio")

                aframes = []
                decoded_audio_sec = seek_audio_sec
                end_needed_sec = start_sec + duration_sec + 1.0

                for aframe in container.decode(astream):
                    cur_sec = (
                        float(aframe.pts * astream.time_base)
                        if aframe.pts is not None and astream.time_base
                        else decoded_audio_sec
                    )
                    buf = _decode_audio_frame_tensor(aframe, n_channels)
                    aframes.append((cur_sec, buf))
                    decoded_audio_sec = cur_sec + (buf.shape[-1] / sr)

                    if cur_sec > end_needed_sec:
                        break

                if not aframes:
                    _safe_container_seek(container, 0, av_errors=av_errors, label="audio")
                    accumulated_sec = 0.0
                    for aframe in container.decode(astream):
                        buf = _decode_audio_frame_tensor(aframe, n_channels)
                        aframes.append((a_start_sec + accumulated_sec, buf))
                        accumulated_sec += buf.shape[-1] / sr
                        if a_start_sec + accumulated_sec > end_needed_sec + 2.0:
                            break

                if aframes:
                    aframes.sort(key=lambda x: x[0])
                    first_pts_sec = aframes[0][0]
                    cat_wav = torch.cat([x[1] for x in aframes], dim=1)
                    cat_wav = _f32_pcm(cat_wav)
                    if cat_wav.dim() == 1:
                        cat_wav = cat_wav.unsqueeze(0).unsqueeze(0)
                    elif cat_wav.dim() == 2:
                        cat_wav = cat_wav.unsqueeze(0)

                    rel_start_sec = max(0.0, start_sec - first_pts_sec)
                    start_samp = round(rel_start_sec * sr)
                    end_samp = min(
                        cat_wav.shape[-1],
                        round((rel_start_sec + duration_sec) * sr),
                    )

                    if start_samp < cat_wav.shape[-1] and end_samp > start_samp:
                        trimmed_wav = cat_wav[:, :, start_samp:end_samp].contiguous()
                    else:
                        expected_len = max(1, round(duration_sec * sr))
                        trimmed_wav = torch.zeros(
                            (1, cat_wav.shape[1], expected_len), dtype=torch.float32
                        )

                    audio_dict = {
                        "waveform": trimmed_wav,
                        "sample_rate": int(sr),
                    }
            except (*av_errors, TypeError, ZeroDivisionError) as exc:
                logger.warning("Failed to decode audio from video %r: %s", filepath, exc)

        return frames_tensor, audio_dict, effective_fps, total_src
