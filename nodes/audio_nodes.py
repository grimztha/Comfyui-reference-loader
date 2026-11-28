"""Audio processing nodes: LoadAudioCrop with interactive waveform seeker, player, and timeline cropping."""

import math
import os
import wave

import folder_paths  # type: ignore[import-not-found]
import numpy as np
import torch

from .common import (
    _f32_pcm,
    exists_safe_filepath,
    get_pyav_error_types,
    hash_file_and_params,
    list_media_files,
    logger,
    normalize_media_arg,
    resolve_safe_filepath,
)

AUDIO_VIDEO_EXTS = (
    ".wav",
    ".mp3",
    ".flac",
    ".ogg",
    ".m4a",
    ".aac",
    ".opus",
    ".wma",
    ".mp4",
    ".mov",
    ".mkv",
    ".webm",
    ".avi",
)


def _slice_waveform_window(
    waveform: torch.Tensor,
    sample_rate: int,
    start_sec: float = 0.0,
    end_sec: float = 0.0,
) -> torch.Tensor:
    """Slice a full-track [1, C, S] waveform to [start_sec, end_sec]."""
    if sample_rate <= 0 or (start_sec <= 0.0 and end_sec <= 0.0):
        return waveform
    total = waveform.shape[-1]
    start_idx = max(0, min(total, round(max(0.0, start_sec) * sample_rate)))
    end_idx = (
        max(start_idx, min(total, round(end_sec * sample_rate)))
        if end_sec > 0.0
        else total
    )
    return waveform[:, :, start_idx:end_idx].contiguous()


def _load_audio_pyav(filepath: str, start_sec: float, end_sec: float):
    import av  # type: ignore[import-not-found]

    av_errors = get_pyav_error_types(av)

    try:
        with av.open(filepath) as container:
            if not container.streams.audio:
                raise ValueError("No audio stream found in container")
            stream = container.streams.audio[0]
            sr = stream.codec_context.sample_rate or 44100
            n_channels = stream.channels or 1
            has_crop = (start_sec > 0.0) or (end_sec > 0.0)

            # Seek slightly before the window start (keyframes land early).
            if start_sec > 0.5:
                try:
                    container.seek(int(max(0.0, start_sec - 0.5) * 1_000_000))
                except av_errors as seek_exc:
                    logger.debug("Audio seek failed for %r: %s", filepath, seek_exc)
                    try:
                        container.seek(0)
                    except av_errors as reset_exc:
                        logger.debug("Audio seek(0) fallback failed for %r: %s", filepath, reset_exc)

            frames = []
            first_pts_sec = None
            for frame in container.decode(stream):
                pts_sec = (
                    float(frame.pts * stream.time_base)
                    if frame.pts is not None and stream.time_base
                    else None
                )
                if has_crop:
                    if pts_sec is None:
                        # No timestamps: fall back to a backend that slices by sample index.
                        frames.clear()
                        break
                    if start_sec > 0.0 and pts_sec < start_sec - 0.1:
                        continue
                    if end_sec > 0.0 and pts_sec > end_sec + 0.1:
                        break
                if first_pts_sec is None:
                    first_pts_sec = pts_sec
                buf = torch.from_numpy(frame.to_ndarray())
                if getattr(frame.format, "is_planar", False):
                    if buf.dim() == 1:
                        buf = buf.unsqueeze(0)
                else:
                    if n_channels > 1:
                        buf = buf.reshape(-1, n_channels).t()
                    elif buf.dim() == 1:
                        buf = buf.unsqueeze(0)
                frames.append(buf)

            if not frames:
                raise RuntimeError("PyAV decoded 0 audio frames for requested window")

            wav = torch.cat(frames, dim=1)
            wav = _f32_pcm(wav)
            if wav.dim() == 1:
                wav = wav.unsqueeze(0).unsqueeze(0)
            elif wav.dim() == 2:
                wav = wav.unsqueeze(0)

            # Trim to the exact window using the first frame's PTS.
            if has_crop and first_pts_sec is not None:
                lead = max(0.0, start_sec - first_pts_sec) if start_sec > 0.0 else 0.0
                drop = round(lead * sr)
                if end_sec > 0.0:
                    keep = max(drop, round((end_sec - first_pts_sec) * sr))
                    wav = wav[:, :, drop:keep].contiguous()
                elif drop > 0:
                    wav = wav[:, :, drop:].contiguous()
            return wav, int(sr)
    except av_errors as exc:
        raise RuntimeError(f"PyAV audio decode error: {exc}") from exc


def _load_audio_soundfile(filepath: str, start_sec: float, end_sec: float):
    import soundfile as sf  # type: ignore[import-not-found]

    sf_errors: tuple[type[BaseException], ...] = (OSError, ValueError, RuntimeError)
    sf_err_cls = getattr(sf, "SoundFileError", None)
    if isinstance(sf_err_cls, type) and issubclass(sf_err_cls, BaseException):
        sf_errors = (*sf_errors, sf_err_cls)

    try:
        with sf.SoundFile(filepath) as sf_file:
            sample_rate = int(sf_file.samplerate)
            total_frames = len(sf_file)
            has_crop = (start_sec > 0.0) or (end_sec > 0.0)
            if has_crop and sample_rate > 0:
                start_frame = max(0, min(total_frames, round(max(0.0, start_sec) * sample_rate)))
                end_frame = (
                    max(start_frame, min(total_frames, round(end_sec * sample_rate)))
                    if end_sec > 0.0
                    else total_frames
                )
                sf_file.seek(start_frame)
                data = sf_file.read(
                    frames=max(0, end_frame - start_frame),
                    dtype="float32",
                    always_2d=True,
                )
            else:
                data = sf_file.read(dtype="float32", always_2d=True)
            waveform = (
                torch.from_numpy(np.ascontiguousarray(data.T))
                .unsqueeze(0)
                .to(torch.float32)
            )
            return waveform, sample_rate
    except sf_errors as exc:
        raise RuntimeError(f"soundfile decode error: {exc}") from exc


def _load_audio_torchaudio(filepath: str, start_sec: float, end_sec: float):
    import torchaudio  # type: ignore[import-not-found]

    waveform, sample_rate = torchaudio.load(filepath)
    if waveform.dim() == 1:
        waveform = waveform.unsqueeze(0).unsqueeze(0)
    elif waveform.dim() == 2:
        waveform = waveform.unsqueeze(0)
    waveform = waveform.to(torch.float32)
    sample_rate = int(sample_rate)
    waveform = _slice_waveform_window(waveform, sample_rate, start_sec, end_sec)
    return waveform, sample_rate


def _load_audio_wave(filepath: str, start_sec: float, end_sec: float):
    try:
        with wave.open(filepath, "rb") as wf:
            channels = wf.getnchannels()
            sample_width = wf.getsampwidth()
            sample_rate = int(wf.getframerate())
            num_frames = wf.getnframes()

            has_crop = (start_sec > 0.0) or (end_sec > 0.0)
            if has_crop and sample_rate > 0:
                start_frame = max(0, min(num_frames, round(max(0.0, start_sec) * sample_rate)))
                end_frame = (
                    max(start_frame, min(num_frames, round(end_sec * sample_rate)))
                    if end_sec > 0.0
                    else num_frames
                )
                wf.setpos(start_frame)
                frames_to_read = max(0, end_frame - start_frame)
            else:
                frames_to_read = num_frames

            raw_data = wf.readframes(frames_to_read)

            if len(raw_data) == 0:
                return torch.zeros((1, max(1, channels), 0), dtype=torch.float32), sample_rate

            if sample_width == 1:
                arr = (
                    np.frombuffer(raw_data, dtype=np.uint8).astype(np.float32) - 128.0
                ) / 128.0
            elif sample_width == 2:
                arr = (
                    np.frombuffer(raw_data, dtype=np.int16).astype(np.float32) / 32768.0
                )
            elif sample_width == 3:
                raw_bytes = np.frombuffer(raw_data, dtype=np.uint8)
                n_samples = len(raw_bytes) // 3
                raw_24 = raw_bytes[: n_samples * 3].reshape(-1, 3)
                int_32 = (
                    raw_24[:, 0].astype(np.int32)
                    | (raw_24[:, 1].astype(np.int32) << 8)
                    | (raw_24[:, 2].astype(np.int32) << 16)
                )
                negative = (int_32 & 0x800000) != 0
                int_32[negative] |= ~0xFFFFFF
                arr = int_32.astype(np.float32) / 8388608.0
            elif sample_width == 4:
                # Python's stdlib `wave` module only reads integer PCM (format tag 1).
                arr = (
                    np.frombuffer(raw_data, dtype=np.int32).astype(np.float32)
                    / 2147483648.0
                )
            else:
                raise ValueError(f"Unsupported sample width: {sample_width} bytes")

            arr = np.ascontiguousarray(arr.reshape(-1, channels).T)
            waveform = torch.from_numpy(arr).unsqueeze(0).to(torch.float32)
            return waveform, sample_rate
    except (wave.Error, OSError, ValueError) as exc:
        raise RuntimeError(f"wave decode error: {exc}") from exc


def _try_audio_backend(name, loader, filepath: str, start_sec: float, end_sec: float):
    """Run a single audio decoder backend, returning (result, error)."""
    try:
        return loader(filepath, start_sec, end_sec), None
    except (ImportError, OSError, RuntimeError, ValueError, TypeError) as exc:
        logger.debug("Audio backend %s failed for %r: %s", name, filepath, exc)
        return None, exc


def _load_audio_file(filepath, start_sec: float = 0.0, end_sec: float = 0.0):
    """Load an audio file (or a [start_sec, end_sec] window) into a torch tensor
    [1, channels, samples] and sample_rate.

    Every backend (PyAV, soundfile, torchaudio, wave) returns the requested
    `[start_sec, end_sec]` window so callers can rely on exact window alignment.
    """
    if not filepath or not os.path.isfile(filepath):
        raise FileNotFoundError(f"Audio file not found: {filepath}")

    last_error = None
    for name, loader in (
        ("pyav", _load_audio_pyav),
        ("soundfile", _load_audio_soundfile),
        ("torchaudio", _load_audio_torchaudio),
        ("wave", _load_audio_wave),
    ):
        result, exc = _try_audio_backend(name, loader, filepath, start_sec, end_sec)
        if result is not None:
            return result
        last_error = exc

    raise RuntimeError(
        f"Failed to load audio file '{os.path.basename(filepath)}'. Error: {last_error}"
    ) from last_error


class LoadAudioCrop:
    CATEGORY = "reference_loader/audio"
    FUNCTION = "load"
    RETURN_TYPES = ("AUDIO", "FLOAT")
    RETURN_NAMES = ("audio", "duration")
    DESCRIPTION = (
        "Loads an audio file with an interactive waveform player and timeline crop handles. "
        "Outputs the cropped audio and duration in seconds (or full track if uncropped)."
    )

    OUTPUT_TOOLTIPS = (
        "The loaded audio, cropped to the selected time range (or full audio if uncropped).",
        "Duration of the output audio rounded up to the nearest second.",
    )

    _normalize_audio_arg = staticmethod(normalize_media_arg)

    @classmethod
    def _list_audio_files(cls, input_dir):
        """List audio and video files in the input directory."""
        return list_media_files(input_dir, ["audio", "video"], AUDIO_VIDEO_EXTS)

    @classmethod
    def INPUT_TYPES(cls):
        try:
            input_dir = folder_paths.get_input_directory()
            os.makedirs(input_dir, exist_ok=True)
            files = sorted(cls._list_audio_files(input_dir))
        except (OSError, RuntimeError, ValueError, TypeError) as exc:
            logger.warning("LoadAudioCrop.INPUT_TYPES failed to list input files: %s", exc)
            files = []

        return {
            "required": {
                "audio": (
                    files,
                    {
                        "audio_upload": True,
                        "tooltip": "The audio file to load. Upload, drag & drop, or select an existing file.",
                    },
                ),
                "start_time": (
                    "FLOAT",
                    {
                        "default": 0.0,
                        "min": 0.0,
                        "max": 100000.0,
                        "step": 1.0,
                        "tooltip": "Crop start time in seconds (0 = start). Snaps to nearest second.",
                    },
                ),
                "end_time": (
                    "FLOAT",
                    {
                        "default": 0.0,
                        "min": 0.0,
                        "max": 100000.0,
                        "step": 1.0,
                        "tooltip": "Crop end time in seconds (0 = full track / end). Snaps to nearest second.",
                    },
                ),
            },
            "optional": {
                # ComfyUI AUDIOUPLOAD widget expects a companion "audioUI" widget.
                # Kept under optional since it's a non-serializing DOM element.
                "audioUI": ("AUDIO_UI", {}),
            },
        }

    @staticmethod
    def _to_seconds(value, default=0.0):
        """Coerce a widget value to a finite float (defensive)."""
        try:
            secs = float(value)
        except (TypeError, ValueError):
            return default
        if not math.isfinite(secs):
            return default
        return secs

    def load(self, audio, start_time=0.0, end_time=0.0, **kwargs):
        audio_path = resolve_safe_filepath(audio, node_name="LoadAudioCrop")

        start_req = max(0.0, self._to_seconds(start_time))
        end_req = self._to_seconds(end_time)
        is_explicit_crop = (start_req > 0.001) or (
            end_req > 0.001 and end_req > start_req
        )

        # Every backend in _load_audio_file honors [start_sec, end_sec] accurately.
        waveform, sample_rate = _load_audio_file(
            audio_path,
            start_sec=start_req if is_explicit_crop else 0.0,
            end_sec=(end_req if end_req > 0.0 else 0.0) if is_explicit_crop else 0.0,
        )

        total_samples = waveform.shape[-1]
        if total_samples > 0:
            out_waveform = waveform.contiguous()
            out_duration = (total_samples / sample_rate) if sample_rate > 0 else 0.0
        else:
            channels = (
                waveform.shape[1]
                if waveform.dim() >= 2 and waveform.shape[1] > 0
                else 2
            )
            out_waveform = torch.zeros((1, channels, 1), dtype=torch.float32)
            out_duration = 0.0

        audio_dict = {
            "waveform": out_waveform,
            "sample_rate": sample_rate,
        }

        # Round output duration up to the nearest whole second as FLOAT (matching RETURN_TYPES)
        duration_ceil = float(math.ceil(round(out_duration, 4)))

        return (audio_dict, duration_ceil)

    @classmethod
    def IS_CHANGED(cls, audio, start_time=0.0, end_time=0.0, **kwargs):
        try:
            audio_path = resolve_safe_filepath(audio, node_name="LoadAudioCrop")
            if not os.path.isfile(audio_path):
                return ""
            s_val = cls._to_seconds(start_time)
            e_val = cls._to_seconds(end_time)
            return hash_file_and_params(audio_path, round(s_val, 4), round(e_val, 4))
        except (OSError, ValueError, TypeError):
            return f"{audio}:{start_time}:{end_time}"

    @classmethod
    def VALIDATE_INPUTS(cls, audio, start_time=0.0, end_time=0.0, **kwargs):
        normalized = cls._normalize_audio_arg(audio)
        if not normalized:
            return "No audio file selected"
        if not isinstance(normalized, str) or not exists_safe_filepath(normalized):
            return f"Invalid audio file: {normalized}"
        return True
