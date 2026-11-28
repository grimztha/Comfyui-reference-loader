"""Portable unit & integration tests for comfyui-reference-loader backend nodes."""

import os
import sys
import unittest
import wave
from fractions import Fraction
from unittest import mock

import av
import numpy as np
import torch
from PIL import Image

sys.path.insert(0, os.path.dirname(__file__))
from _comfy_env import ensure_comfy_test_env

TEMP_ROOT, INPUT_DIR, OUTPUT_DIR, TEMP_DIR = ensure_comfy_test_env()

import folder_paths

from nodes.audio_nodes import (
    LoadAudioCrop,
    _load_audio_file,
    _load_audio_wave,
)
from nodes.common import (
    MAX_IMAGE_PIXELS_TOTAL,
    exists_safe_filepath,
    resolve_safe_filepath,
)
from nodes.image_nodes import (
    ASPECT_RATIOS as IMAGE_ASPECT_RATIOS,
)
from nodes.image_nodes import (
    DownscaleImageToMegapixels,
    LoadImageCrop,
)
from nodes.video_nodes import (
    ASPECT_RATIOS as VIDEO_ASPECT_RATIOS,
)
from nodes.video_nodes import (
    LoadVideoCrop,
    _parse_crop,
    fit_frames,
    parse_aspect_ratio,
    quantize_count,
)


def _create_dummy_video_file(
    path: str,
    num_frames: int = 30,
    width: int = 320,
    height: int = 240,
    fps: float = 24.0,
    sample_rate: int = 44100,
    include_audio: bool = True,
    quadrant_colors: bool = False,
):
    """Create a valid MP4 test video with optional stereo audio using PyAV."""
    container = av.open(path, mode="w", options={"movflags": "faststart"})

    vstream = container.add_stream("libx264", rate=Fraction(round(fps * 1000), 1000))
    vstream.width = width
    vstream.height = height
    vstream.pix_fmt = "yuv420p"

    astream = None
    if include_audio:
        astream = container.add_stream("aac", rate=sample_rate)
        astream.layout = "stereo"

    for i in range(num_frames):
        arr = np.zeros((height, width, 3), dtype=np.uint8)
        if quadrant_colors:
            # Top-left red, top-right green, bottom-left blue, bottom-right white
            hh, hw = height // 2, width // 2
            arr[:hh, :hw] = [240, 20, 20]
            arr[:hh, hw:] = [20, 240, 20]
            arr[hh:, :hw] = [20, 20, 240]
            arr[hh:, hw:] = [240, 240, 240]
        else:
            arr[:, :, 0] = int((i / max(1, num_frames)) * 255)
            arr[:, :, 1] = 128
            arr[:, :, 2] = 200
        frame = av.VideoFrame.from_ndarray(arr, format="rgb24")
        for packet in vstream.encode(frame):
            container.mux(packet)
    for packet in vstream.encode(None):
        container.mux(packet)

    if include_audio and astream is not None:
        total_audio_samples = round((num_frames / fps) * sample_rate)
        t = np.linspace(0, num_frames / fps, total_audio_samples, endpoint=False)
        sine = (0.5 * np.sin(2 * np.pi * 440.0 * t)).astype(np.float32)
        stereo_sine = np.stack([sine, sine], axis=0)

        aframe = av.AudioFrame.from_ndarray(stereo_sine, format="fltp", layout="stereo")
        aframe.sample_rate = sample_rate
        aframe.pts = 0
        aframe.time_base = Fraction(1, sample_rate)

        resampler = av.audio.resampler.AudioResampler(
            format=astream.format, layout=astream.layout, rate=astream.rate
        )
        for res_frame in resampler.resample(aframe):
            for packet in astream.encode(res_frame):
                container.mux(packet)
        for packet in astream.encode(None):
            container.mux(packet)

    container.close()


class ReferenceLoaderBackendTests(unittest.TestCase):
    def test_quantization_presets(self):
        """Verify quantization rounding for all video diffusion model families."""
        # Wan (4n+1)
        self.assertEqual(quantize_count(1, "Wan (4n+1)"), 5)
        self.assertEqual(quantize_count(4, "Wan (4n+1)"), 5)
        self.assertEqual(quantize_count(5, "Wan (4n+1)"), 5)
        self.assertEqual(quantize_count(7, "Wan (4n+1)"), 5)
        self.assertEqual(quantize_count(8, "Wan (4n+1)"), 5)
        self.assertEqual(quantize_count(9, "Wan (4n+1)"), 9)
        self.assertEqual(quantize_count(13, "Wan (4n+1)"), 13)
        self.assertEqual(quantize_count(81, "Wan (4n+1)"), 81)

        # LTX (8n+1)
        self.assertEqual(quantize_count(1, "LTX (8n+1)"), 9)
        self.assertEqual(quantize_count(8, "LTX (8n+1)"), 9)
        self.assertEqual(quantize_count(9, "LTX (8n+1)"), 9)
        self.assertEqual(quantize_count(17, "LTX (8n+1)"), 17)
        self.assertEqual(quantize_count(25, "LTX (8n+1)"), 25)

        # Mochi (6n+1)
        self.assertEqual(quantize_count(1, "Mochi (6n+1)"), 7)
        self.assertEqual(quantize_count(7, "Mochi (6n+1)"), 7)
        self.assertEqual(quantize_count(13, "Mochi (6n+1)"), 13)

        # MiniMax H3 (17n+5) — explicit rounds up, auto-trim (allow_round_up=False) snaps down
        self.assertEqual(quantize_count(1, "MiniMax H3 (17n+5)"), 5)
        self.assertEqual(quantize_count(5, "MiniMax H3 (17n+5)"), 5)
        self.assertEqual(quantize_count(6, "MiniMax H3 (17n+5)"), 22)
        self.assertEqual(
            quantize_count(30, "MiniMax H3 (17n+5)", allow_round_up=False), 22
        )

        # Custom multiple of 16
        self.assertEqual(quantize_count(10, "custom (multiple of N)", k=16), 16)
        self.assertEqual(quantize_count(35, "custom (multiple of N)", k=16), 32)

        # Free
        self.assertEqual(quantize_count(27, "free"), 27)

    def test_aspect_ratio_presets(self):
        """Verify descriptive aspect ratio presets and backwards compatibility."""
        expected_presets = [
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

        self.assertEqual(IMAGE_ASPECT_RATIOS, expected_presets)
        self.assertEqual(VIDEO_ASPECT_RATIOS, expected_presets)
        self.assertEqual(
            LoadImageCrop.INPUT_TYPES()["required"]["aspect_ratio"][1]["default"],
            "None",
        )
        self.assertEqual(
            LoadVideoCrop.INPUT_TYPES()["required"]["aspect_ratio"][1]["default"],
            "None",
        )

        self.assertIsNone(parse_aspect_ratio("None"))
        self.assertIsNone(parse_aspect_ratio("none"))
        self.assertIsNone(parse_aspect_ratio(""))
        self.assertIsNone(parse_aspect_ratio(None))
        self.assertEqual(parse_aspect_ratio("1:1 (Square)"), (1, 1))
        self.assertEqual(parse_aspect_ratio("2:3 (35mm Portrait)"), (2, 3))
        self.assertEqual(parse_aspect_ratio("16:9 (Widescreen)"), (16, 9))
        self.assertEqual(parse_aspect_ratio("21:9 (Ultrawide)"), (21, 9))
        # Legacy strings
        self.assertEqual(parse_aspect_ratio("16:9"), (16, 9))
        self.assertEqual(parse_aspect_ratio("9:21"), (9, 21))
        self.assertEqual(parse_aspect_ratio("2:1"), (2, 1))
        # Custom ratio parsing
        self.assertEqual(parse_aspect_ratio("18:9 (Mobile)"), (18, 9))
        self.assertEqual(parse_aspect_ratio("2.39:1"), (2390, 1000))

    def test_parse_crop(self):
        """Verify crop box JSON and dict parsing."""
        self.assertIsNone(_parse_crop("", 100, 100))
        self.assertIsNone(_parse_crop('{"x": 0, "y": 0, "w": 1, "h": 1}', 100, 100))
        self.assertIsNone(_parse_crop('{"x": 0, "y": 0, "w": -0.2, "h": 0.5}', 100, 100))
        self.assertIsNone(_parse_crop('{"x": "NaN", "y": 0, "w": 0.5, "h": 0.5}', 100, 100))
        self.assertIsNone(_parse_crop("not-json", 100, 100))

        self.assertEqual(
            _parse_crop('{"x": 0.1, "y": 0.2, "w": 0.5, "h": 0.6}', 1000, 1000),
            (100, 200, 600, 800),
        )
        self.assertEqual(
            _parse_crop({"x": 0.1, "y": 0.2, "w": 0.5, "h": 0.6}, 1000, 1000),
            (100, 200, 600, 800),
        )

    def test_path_traversal_and_containment(self):
        """Verify server-side path traversal, drive-letter, annotation, and symlink guards."""
        input_dir = folder_paths.get_input_directory()
        output_dir = folder_paths.get_output_directory()
        outside_file = os.path.join(TEMP_ROOT, "outside_secret.png")
        Image.new("RGB", (16, 16), (1, 2, 3)).save(outside_file)

        valid_sub_dir = os.path.join(input_dir, "nested")
        os.makedirs(valid_sub_dir, exist_ok=True)
        valid_nested = os.path.join(valid_sub_dir, "ok.png")
        Image.new("RGB", (16, 16), (4, 5, 6)).save(valid_nested)

        valid_output = os.path.join(output_dir, "out.png")
        Image.new("RGB", (16, 16), (7, 8, 9)).save(valid_output)

        # Valid relative, nested, and annotated output paths resolve safely
        self.assertEqual(
            os.path.realpath(resolve_safe_filepath("nested/ok.png")),
            os.path.realpath(valid_nested),
        )
        self.assertEqual(
            os.path.realpath(resolve_safe_filepath("out.png [output]")),
            os.path.realpath(valid_output),
        )
        self.assertTrue(exists_safe_filepath({"filename": "ok.png", "subfolder": "nested", "type": "input"}))

        # Traversal, absolute, drive-letter, null-byte, and unknown-type attacks must fail
        unsafe_inputs = [
            "../outside_secret.png",
            "nested/../../outside_secret.png",
            outside_file,
            "/etc/passwd",
            r"C:\Windows\win.ini",
            "ok.png\x00.txt",
            "out.png [secrets]",
            {"filename": "../outside_secret.png", "subfolder": "", "type": "input"},
            {"filename": "ok.png", "subfolder": "..", "type": "input"},
            {"filename": "ok.png", "subfolder": "", "type": "custom_dir"},
        ]
        for bad in unsafe_inputs:
            with self.assertRaises(ValueError, msg=f"Expected rejection for {bad!r}"):
                resolve_safe_filepath(bad)
            self.assertFalse(exists_safe_filepath(bad))
            self.assertNotEqual(LoadImageCrop.VALIDATE_INPUTS(image=bad), True)
            self.assertNotEqual(LoadVideoCrop.VALIDATE_INPUTS(video=bad), True)
            self.assertNotEqual(LoadAudioCrop.VALIDATE_INPUTS(audio=bad), True)

        # Symlink pointing outside input/ must be blocked if OS permits creating symlinks
        symlink_path = os.path.join(input_dir, "escape_link.png")
        try:
            if os.path.lexists(symlink_path):
                os.remove(symlink_path)
            os.symlink(outside_file, symlink_path)
        except (OSError, NotImplementedError):
            symlink_path = None

        if symlink_path is not None:
            try:
                with self.assertRaises(ValueError):
                    resolve_safe_filepath("escape_link.png")
                self.assertFalse(exists_safe_filepath("escape_link.png"))
            finally:
                os.remove(symlink_path)

    def test_fit_frames(self):
        """Verify contain, cover, and stretch frame fitting."""
        dummy = torch.ones((2, 100, 200, 3), dtype=torch.float32)

        stretched, s_mask = fit_frames(dummy, 150, 150, "stretch")
        self.assertEqual(stretched.shape, (2, 150, 150, 3))
        self.assertEqual(s_mask.shape, (2, 150, 150))

        contained, c_mask = fit_frames(dummy, 200, 200, "contain")
        self.assertEqual(contained.shape, (2, 200, 200, 3))
        self.assertEqual(c_mask.shape, (2, 200, 200))
        self.assertEqual(float(c_mask.max()), 1.0)

        covered, cov_mask = fit_frames(dummy, 200, 200, "cover")
        self.assertEqual(covered.shape, (2, 200, 200, 3))
        self.assertEqual(cov_mask.shape, (2, 200, 200))

        z_fit, z_mask = fit_frames(dummy, 0, 100, "contain")
        self.assertEqual(z_fit.shape, dummy.shape)
        self.assertEqual(z_mask.shape, (2, 100, 200))

    def test_load_video_crop_execution(self):
        """Test LoadVideoCrop execution, crop-during-decode, quantization, and edge cases."""
        input_dir = folder_paths.get_input_directory()
        video_name = "test_synthetic_timeline_video.mp4"
        video_path = os.path.join(input_dir, video_name)
        quad_name = "test_quadrant_video.mp4"
        quad_path = os.path.join(input_dir, quad_name)
        silent_name = "test_no_audio_video.mp4"
        silent_path = os.path.join(input_dir, silent_name)

        _create_dummy_video_file(video_path, num_frames=48, width=320, height=240, fps=24.0)
        _create_dummy_video_file(
            quad_path, num_frames=12, width=160, height=120, fps=24.0, quadrant_colors=True
        )
        _create_dummy_video_file(
            silent_path, num_frames=10, width=160, height=120, fps=24.0, include_audio=False
        )

        node = LoadVideoCrop()

        # 1. Full load with Wan quantization (48 -> 45)
        out = node.load(
            video=video_name,
            start_frame=0,
            frame_count=0,
            fps=24.0,
            model_quantize="Wan (4n+1)",
            markers="5, 15, 30",
            playhead=10,
        )
        (
            images,
            audio,
            mask,
            out_w,
            out_h,
            effective_fps,
            out_count,
            duration,
            cur_idx,
            current_image,
            markers_str,
        ) = out
        self.assertEqual(images.shape, (45, 240, 320, 3))
        self.assertGreaterEqual(float(images.min()), 0.0)
        self.assertLessEqual(float(images.max()), 1.0)
        self.assertEqual(audio["waveform"].shape[:2], (1, 2))
        self.assertEqual(mask.shape, (45, 240, 320))
        self.assertEqual((out_w, out_h, out_count, cur_idx), (320, 240, 45, 10))
        self.assertEqual(effective_fps, 24.0)
        self.assertAlmostEqual(duration, 45 / 24.0, delta=0.01)
        self.assertEqual(current_image.shape, (1, 240, 320, 3))
        self.assertEqual(markers_str, "5, 15, 30")

        # 2. MiniMax H3 auto-quantize with frame_count=0 (48 frames -> 39 = 17*2 + 5)
        out_mm = node.load(
            video=video_name,
            start_frame=0,
            frame_count=0,
            model_quantize="MiniMax H3 (17n+5)",
        )
        self.assertEqual(out_mm[0].shape[0], 39)
        self.assertEqual((out_mm[6] - 5) % 17, 0)

        # 3. Crop-during-decode accuracy on quadrant-colored video (top-right green quadrant)
        out_quad = node.load(
            video=quad_name,
            start_frame=0,
            frame_count=4,
            crop='{"x": 0.5, "y": 0.0, "w": 0.5, "h": 0.5}',
        )
        q_imgs = out_quad[0]
        self.assertEqual(q_imgs.shape, (4, 60, 80, 3))
        mean_rgb = q_imgs.mean(dim=(0, 1, 2))
        # Green channel should dominate strongly over Red and Blue
        self.assertGreater(float(mean_rgb[1]), 0.7)
        self.assertLess(float(mean_rgb[0]), 0.3)
        self.assertLess(float(mean_rgb[2]), 0.3)

        # 4. Trim in-point with 1:1 cover & divisible_by 16 (labeled + legacy)
        out_trimmed = node.load(
            video=video_name,
            start_frame=10,
            frame_count=20,
            fps=24.0,
            aspect_ratio="1:1 (Square)",
            divisible_by="16",
            fit="cover",
        )
        self.assertEqual(out_trimmed[0].shape[0], 20)
        self.assertEqual(out_trimmed[3], out_trimmed[4])
        self.assertEqual(out_trimmed[3] % 16, 0)

        out_legacy = node.load(
            video=video_name,
            start_frame=10,
            frame_count=20,
            fps=24.0,
            aspect_ratio="1:1",
            divisible_by="16",
            fit="cover",
        )
        self.assertEqual((out_legacy[3], out_legacy[4]), (out_trimmed[3], out_trimmed[4]))

        # 5. Spatial crop + max_megapixels + contain + mask
        out_crop = node.load(
            video=video_name,
            start_frame=0,
            frame_count=10,
            aspect_ratio="16:9 (Widescreen)",
            max_megapixels=0.04,
            divisible_by="32",
            fit="contain",
            crop='{"x": 0.1, "y": 0.1, "w": 0.8, "h": 0.8}',
        )
        self.assertEqual(out_crop[3] % 32, 0)
        self.assertEqual(out_crop[4] % 32, 0)
        self.assertLess(out_crop[3] * out_crop[4], 50000)

        # 6. Odd-dimension crop guarantees even output dimensions
        out_odd = node.load(
            video=video_name,
            start_frame=0,
            frame_count=5,
            divisible_by="disabled",
            crop='{"x": 0.2776, "y": 0.0, "w": 0.343, "h": 0.9146}',
        )
        self.assertEqual(out_odd[3] % 2, 0)
        self.assertEqual(out_odd[4] % 2, 0)

        # 7. Silent audio fallback when video has no audio track
        out_silent = node.load(video=silent_name, start_frame=0, frame_count=5)
        self.assertEqual(out_silent[1]["sample_rate"], 44100)
        self.assertGreater(out_silent[1]["waveform"].shape[-1], 0)
        self.assertEqual(float(out_silent[1]["waveform"].abs().max()), 0.0)

        # 8. Invalid fps falls back to native fps (24.0) and low FPS works
        out_low_fps = node.load(video=video_name, start_frame=0, frame_count=0, fps=0.5)
        self.assertEqual(out_low_fps[5], 0.5)
        out_bad_fps = node.load(video=video_name, start_frame=0, frame_count=4, fps="invalid")
        self.assertAlmostEqual(out_bad_fps[5], 24.0, delta=0.1)

        # 9. Byte-budget memory cap enforcement
        with (
            mock.patch.dict(os.environ, {"COMFYUI_REF_LOADER_MAX_VIDEO_BYTES": "1024"}),
            self.assertRaises(ValueError),
        ):
            node.load(video=video_name, start_frame=0, frame_count=5)

        # 10. Dict input + IS_CHANGED with dict crop
        dict_video = {"filename": video_name, "subfolder": "", "type": "input"}
        sig1 = LoadVideoCrop.IS_CHANGED(
            video=dict_video, crop={"x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5}
        )
        sig2 = LoadVideoCrop.IS_CHANGED(
            video=dict_video, crop={"x": 0.2, "y": 0.1, "w": 0.5, "h": 0.5}
        )
        self.assertEqual(len(sig1), 64)
        self.assertNotEqual(sig1, sig2)
        self.assertIs(LoadVideoCrop.VALIDATE_INPUTS(video=dict_video), True)

    def test_downscale_image_to_megapixels(self):
        """Verify DownscaleImageToMegapixels with 4D, 3D, and bypass inputs."""
        scaler = DownscaleImageToMegapixels()
        self.assertEqual(scaler.downscale(1.0, "lanczos", None), (None,))

        large_img = torch.ones((2, 2048, 2048, 3), dtype=torch.float32)
        (scaled,) = scaler.downscale(1.0, "lanczos", large_img)
        self.assertEqual(scaled.shape[0], 2)
        self.assertLessEqual(scaled.shape[1], 1024)
        self.assertLessEqual(scaled.shape[2], 1024)

        img_3d = torch.ones((1000, 1000, 3), dtype=torch.float32)
        (scaled_3d,) = scaler.downscale(0.5, "bicubic", img_3d)
        self.assertEqual(scaled_3d.dim(), 4)
        self.assertEqual(scaled_3d.shape[0], 1)

        self.assertEqual(scaler.downscale(-1.0, "lanczos", large_img)[0].shape, large_img.shape)
        self.assertEqual(scaler.downscale(0.0, "lanczos", large_img)[0].shape, large_img.shape)
        self.assertEqual(scaler.downscale(float("nan"), "lanczos", large_img)[0].shape, large_img.shape)

    def test_load_audio_crop_and_fallback_slicing(self):
        """Verify LoadAudioCrop, float duration, fallback window slicing, and 32-bit PCM WAV."""
        input_dir = folder_paths.get_input_directory()
        wav_name = "test_segmented_audio.wav"
        wav_path = os.path.join(input_dir, wav_name)

        sr = 8000
        # 3 seconds: [0..1s]=0.1, [1..2s]=0.5, [2..3s]=0.9
        seg1 = np.full(sr, int(0.1 * 32767), dtype=np.int16)
        seg2 = np.full(sr, int(0.5 * 32767), dtype=np.int16)
        seg3 = np.full(sr, int(0.9 * 32767), dtype=np.int16)
        mono = np.concatenate([seg1, seg2, seg3])
        stereo = np.column_stack([mono, mono])

        with wave.open(wav_path, "wb") as wf:
            wf.setnchannels(2)
            wf.setsampwidth(2)
            wf.setframerate(sr)
            wf.writeframes(stereo.tobytes())

        audio_node = LoadAudioCrop()

        # Full load returns float duration
        audio_dict, dur = audio_node.load(audio=wav_name, start_time=0.0, end_time=0.0)
        self.assertIsInstance(dur, float)
        self.assertEqual(dur, 3.0)
        self.assertEqual(audio_dict["waveform"].shape, (1, 2, 3 * sr))

        # Trimmed [1.0, 2.0] via default (PyAV) path must contain ~0.5 amplitude
        trimmed, trim_dur = audio_node.load(audio=wav_name, start_time=1.0, end_time=2.0)
        self.assertIsInstance(trim_dur, float)
        self.assertEqual(trim_dur, 1.0)
        self.assertAlmostEqual(float(trimmed["waveform"].mean()), 0.5, delta=0.05)

        # Force fallback to stdlib `wave` (PyAV, soundfile, torchaudio fail) -> MUST still slice [1.0, 2.0]!
        with (
            mock.patch("nodes.audio_nodes._load_audio_pyav", side_effect=RuntimeError("no pyav")),
            mock.patch("nodes.audio_nodes._load_audio_soundfile", side_effect=RuntimeError("no sf")),
            mock.patch("nodes.audio_nodes._load_audio_torchaudio", side_effect=RuntimeError("no ta")),
        ):
            fb_audio, fb_dur = audio_node.load(audio=wav_name, start_time=1.0, end_time=2.0)
            self.assertEqual(fb_dur, 1.0)
            self.assertAlmostEqual(float(fb_audio["waveform"].mean()), 0.5, delta=0.02)

            fb_end_wav, fb_sr = _load_audio_file(wav_path, start_sec=2.0, end_sec=3.0)
            self.assertEqual(fb_sr, sr)
            self.assertAlmostEqual(float(fb_end_wav.mean()), 0.9, delta=0.02)

        # Verify 32-bit signed int PCM WAV decoding via `_load_audio_wave` (no float32 reinterpretation bug)
        wav32_path = os.path.join(input_dir, "test_pcm32.wav")
        pcm32 = np.full((sr // 2, 1), int(0.25 * 2147483647), dtype=np.int32)
        with wave.open(wav32_path, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(4)
            wf.setframerate(sr)
            wf.writeframes(pcm32.tobytes())

        wav32_t, sr32 = _load_audio_wave(wav32_path, 0.0, 0.0)
        self.assertEqual(sr32, sr)
        self.assertTrue(bool(torch.isfinite(wav32_t).all()))
        self.assertAlmostEqual(float(wav32_t.mean()), 0.25, delta=0.01)

        # Dict input + IS_CHANGED
        dict_input = {"filename": wav_name, "subfolder": "", "type": "input"}
        sig1 = LoadAudioCrop.IS_CHANGED(audio=dict_input, start_time=0.0, end_time=2.0)
        sig2 = LoadAudioCrop.IS_CHANGED(audio=dict_input, start_time=1.0, end_time=2.0)
        self.assertEqual(len(sig1), 64)
        self.assertNotEqual(sig1, sig2)
        self.assertIs(LoadAudioCrop.VALIDATE_INPUTS(audio=dict_input), True)

    def test_load_image_crop_execution(self):
        """Verify LoadImageCrop alpha mask, backend aspect_ratio, handle closure, and dict IS_CHANGED."""
        input_dir = folder_paths.get_input_directory()
        img_name = "test_synthetic_img.png"
        img_path = os.path.join(input_dir, img_name)

        Image.new("RGBA", (200, 100), (255, 0, 0, 128)).save(img_path)

        node = LoadImageCrop()
        images, masks, w, h = node.load(
            image=img_name,
            crop="",
            aspect_ratio="None",
            max_megapixels=0.0,
            divisible_by="disabled",
        )
        self.assertEqual(images.shape, (1, 100, 200, 3))
        self.assertEqual(masks.shape, (1, 100, 200))
        self.assertEqual((w, h), (200, 100))
        self.assertAlmostEqual(float(masks[0, 50, 50]), 1.0 - 128 / 255.0, delta=0.05)

        # Verify Pillow file handle was closed immediately (overwrite/delete works on Windows)
        Image.new("RGBA", (200, 100), (0, 255, 0, 128)).save(img_path)

        # Verify backend aspect_ratio enforcement with empty crop (200x100 -> 100x100 square!)
        sq_imgs, sq_masks, sq_w, sq_h = node.load(
            image=img_name,
            crop="",
            aspect_ratio="1:1 (Square)",
            max_megapixels=0.0,
            divisible_by="disabled",
        )
        self.assertEqual((sq_w, sq_h), (100, 100))
        self.assertEqual(sq_imgs.shape, (1, 100, 100, 3))
        self.assertEqual(sq_masks.shape, (1, 100, 100))

        # Verify crop + aspect_ratio="1:1 (Square)" + divisible_by="8"
        crop_json = '{"x": 0.25, "y": 0.25, "w": 0.5, "h": 0.5}'
        c_images, c_masks, cw, ch = node.load(
            image=img_name,
            crop=crop_json,
            aspect_ratio="1:1 (Square)",
            max_megapixels=0.0,
            divisible_by="8",
        )
        self.assertEqual(cw, ch)
        self.assertEqual(cw % 8, 0)
        self.assertEqual(c_images.shape, (1, ch, cw, 3))
        self.assertEqual(c_masks.shape, (1, ch, cw))

        # Verify IS_CHANGED works with dict crop and returns real SHA-256 hex digest
        dict_img = {"filename": img_name, "subfolder": "", "type": "input"}
        sig_a = LoadImageCrop.IS_CHANGED(
            image=dict_img, crop={"x": 0.1, "y": 0.1, "w": 0.5, "h": 0.5}
        )
        sig_b = LoadImageCrop.IS_CHANGED(
            image=dict_img, crop={"x": 0.2, "y": 0.1, "w": 0.5, "h": 0.5}
        )
        self.assertEqual(len(sig_a), 64)
        self.assertNotEqual(sig_a, sig_b)
        self.assertIs(LoadImageCrop.VALIDATE_INPUTS(image=dict_img), True)

        # Verify cumulative pixel cap across animated frames
        gif_name = "test_anim.gif"
        gif_path = os.path.join(input_dir, gif_name)
        f1 = Image.new("RGB", (64, 64), (255, 0, 0))
        f2 = Image.new("RGB", (64, 64), (0, 255, 0))
        f1.save(gif_path, save_all=True, append_images=[f2])
        with (
            mock.patch("nodes.image_nodes.MAX_IMAGE_PIXELS_TOTAL", 64 * 64 + 10),
            self.assertRaises(ValueError),
        ):
            node.load(image=gif_name)
        self.assertGreater(MAX_IMAGE_PIXELS_TOTAL, 0)

    def test_input_validation(self):
        """Verify error handling on empty or placeholder inputs across all nodes."""
        for bad in ("", "none", None):
            with self.assertRaises(ValueError):
                LoadVideoCrop().load(video=bad)
            with self.assertRaises(ValueError):
                LoadImageCrop().load(image=bad)
            with self.assertRaises(ValueError):
                LoadAudioCrop().load(audio=bad)


if __name__ == "__main__":
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(ReferenceLoaderBackendTests)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    sys.exit(0 if result.wasSuccessful() else 1)
