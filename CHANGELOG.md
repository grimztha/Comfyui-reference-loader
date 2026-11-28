# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.1] - 2026-11-28

### Fixed
- **Strict Ruff Lint Compliance (`BLE001`, `S110`, `RUF`, `UP`, `SIM`, `PERF`)**: Narrowed all broad `except Exception` blocks across `nodes/` to explicit failure types (adding PyAV `<14`/`>=14` error helper `get_pyav_error_types()`), logged previously silent seek fallbacks via `_safe_container_seek()`, modernized annotations to `X | None`, removed redundant `int(round(...))` casts, and cleaned up imports and line lengths.
- **CI & Local Lint Parity**: Enabled strict `[tool.ruff.lint]` rules in `pyproject.toml` and pinned `ruff==0.17.6` in `.github/workflows/ci.yml`.

---

## [1.2.0] - 2026-11-28

### Security
- **Server-Side Path Containment**: Added `resolve_safe_filepath()` and `exists_safe_filepath()` in `nodes/common.py` using `os.path.realpath` and `os.path.commonpath` to restrict file access to ComfyUI's `input`/`output`/`temp` directories and block path traversal, drive-letter escapes, null bytes, unknown directory annotations, and escaping symlinks.
- **Zero `innerHTML` & Escaped Selectors**: Rebuilt Nodes 2.0 (Vue) help popups using `document.createElement` and `textContent` only, and escaped `node.id` selectors via `CSS.escape`.
- **Memory & Fetch Caps**: Added configurable video decode byte budget (`COMFYUI_REF_LOADER_MAX_VIDEO_BYTES`, default 8 GiB), cumulative 500 MP / 4,096-frame multi-frame image limits, and a 250 MB fetch byte cap (header + body length) across both `LoadAudioCrop` and `LoadVideoCrop`.
- **CI Supply-Chain Hardening**: Pinned GitHub Actions in `.github/workflows/publish.yml` to immutable commit SHAs with `permissions: contents: read`.

### Added
- **Shared Backend & Frontend Modules**: Extracted `nodes/common.py`, `nodes/video_io.py`, and six pure ES modules under `web/lib/` (`view_url.js`, `canvas_ui.js`, `crop_controller.js`, `audio_utils.js`, `help_overlay.js`, `vue_compat.js`).
- **Portable Test Suite & CI**: Tracked `tests/` in Git with isolated temporary directories and ComfyUI fallback shims (`tests/_comfy_env.py`), added Node.js frontend/dual-mode tests (`tests/test_frontend_modules.mjs`), and added `.github/workflows/ci.yml`.
- **Crop-During-Decode**: `LoadVideoCrop` now applies spatial cropping on decoded `uint8` frames before `float32` tensor allocation, reducing peak RAM usage on cropped high-resolution videos.

### Fixed
- **Audio Fallback Window Slicing & 32-Bit PCM WAV**: Fixed `soundfile`, `torchaudio`, and `wave` fallback loaders to slice `[start_time, end_time]` accurately, fixed 32-bit int PCM WAV decoding, and returned `float` for `LoadAudioCrop` `duration`.
- **`LoadImageCrop` Backend `aspect_ratio` & File Handles**: Enforced `aspect_ratio` center-cropping on the Python backend, wrapped `Image.open` in a `with` context manager, and fixed `IS_CHANGED` hashing for `dict` `crop` inputs.
- **Video Quantization, PTS & UI Stability**: Fixed `MiniMax H3 (17n+5)` auto-quantization when `frame_count == 0`, non-zero initial stream PTS handling, `LoadVideoCrop` 8-handle aspect-locked crop resize bounds/anchoring, stacked `requestAnimationFrame` loop leaks, `audioBuffer` cleanup, and 60 FPS Vue DOM layout thrashing.

---

## [1.1.7] - 2026-11-12

### Fixed
- **Nodes 2.0 (Vue Mode) Canvas Centering & Dynamic Row Sizing**: Adjusted `syncVueNodeLayout` across `load_audio_crop.js`, `load_image_crop.js`, and `load_video_crop.js` to dynamically distribute `gridTemplateRows` (`1fr` for the custom canvas widget row and `min-content` for remaining rows), expanding the widget container to full available height without vertical clipping or displacement.
- **Live Resize Synchronization & Cleanup**: Added a dedicated `ResizeObserver` on the node body in Vue mode to maintain canvas centering and layout positioning dynamically during interactive user resizing, and ensured observer cleanup on `node.onRemoved`.

---

## [1.1.6] - 2026-11-12

### Fixed
- **Dictionary Input Normalization**: Added dictionary argument normalization (`_normalize_image_arg` and `_normalize_video_arg`) to `LoadImageCrop` and `LoadVideoCrop` across `load()`, `IS_CHANGED()`, and `VALIDATE_INPUTS()`, preventing `AttributeError: 'dict' object has no attribute 'endswith'` when executed via API or standard upload widgets.
- **Dictionary Crop Box Deserialization**: Handled pre-parsed `dict` objects in `_parse_crop()` across `image_nodes.py` and `video_nodes.py` to support programmatic API executions.
- **Directory Listing Resilience**: Added `_list_image_files()` with standard image extension fallbacks, automatic directory creation (`os.makedirs`), and `try...except` handling to prevent startup crashes when the ComfyUI input directory does not yet exist.
- **Video & Audio Decoder Robustness**: Guarded against `ZeroDivisionError` when parsing stream frame rates, safely wrapped container seek fallbacks, and prevented downstream crashes caused by 0-sample audio tensors.
- **Audio Decoding Window Trimming**: Fixed window slice math in `_load_audio_file` to ensure cropped audio returns the exact requested duration, and enabled early break when only `end_sec` is specified.
- **Dimension & Megapixel Clamping**: Prevented complex number crashes on negative megapixel inputs in `DownscaleImageToMegapixels`, and guarded against negative/zero dimension tensor allocations in `fit_frames()`.
- **Sticky Drag State in Image Crop**: Added global `window` pointerup and mouseup listeners to release drag states when releasing the mouse button outside the canvas or node.
- **Short Audio Waveform & Thumbnail Watchdog**: Clamped waveform bucket steps to prevent division underflow on short audio tracks, and added a seek timeout watchdog in video thumbnail generation.

---

## [1.1.5] - 2026-10-10

### Fixed
- **Initial Node Sizing & Layout Fit**: Resolved an issue where `LoadVideoCrop`, `LoadAudioCrop`, and `LoadImageCrop` loaded onto the canvas undersized, causing bottom transport toolbars, waveform tracks, or image previews to overflow until the user manually clicked or resized the nodes.
- **Custom Widget `computeSize`**: Implemented `computeSize(width)` across all custom canvas widgets (`video_timeline_ui`, `audio_seeker_player`, `crop_editor`) to calculate required component heights for LiteGraph rather than defaulting to nominal widget heights.
- **Node-Level Dimension Clamping**: Wrapped `node.computeSize`, configured `node.min_size`, implemented `node.onResize`, and added `nodeCreated` extension hooks and `onConfigure` size validation to enforce minimum bounds across node creation, workflow restoration, and resizing.
- **Image Preview Auto-Fit Tuning**: Adjusted default height and eliminated duplicate preview offset calculations in `LoadImageCrop` to prevent oversized cards and excessive blank spacing below image previews on initial load.

---

## [1.1.4] - 2026-10-05

### Changed
- **Click-to-Open Context Windows**: The `?` helper icon on all nodes (`LoadImageCrop`, `LoadVideoCrop`, `LoadAudioCrop`) now requires an explicit click to toggle the guide popup instead of popping open on mouse hover. Hovering over `?` displays an accent highlight and pointer cursor without opening the floating context window.
- **Context Window Dismissal**: Floating guide context windows can now be closed by clicking the `?` icon again, clicking the new close `✕` button in the popup header, clicking anywhere outside the popup, or pressing `Escape`.

### Fixed
- **Nodes 2.0 (Vue Mode) Support**: Implemented a responsive DOM mirror for the `?` helper badge and context window popup in ComfyUI Nodes 2.0 (Vue nodes mode), resolving an issue where the canvas-drawn title bar badge was omitted by ComfyUI's Vue renderer.

---

## [1.1.3] - 2026-09-04

### Fixed
- **Audio Waveform Loading on Workflow Reload**: Fixed a critical race condition in `LoadAudioCrop` where consecutive load calls during graph initialization and workflow configuration caused in-flight audio decoding to be aborted and permanently frozen in `"Loading audio waveform..."`.
- **Audio State Machine & Lifecycle**: Decoupled in-flight loading URL from active loaded buffer, added `onGraphConfigured` lifecycle hook, draw-loop self-healing, Web Audio context closed-state recovery, and click-to-retry on error.
- **Crop Times Clamping During Load**: Prevented collapsing start and end crop times to 0 when duration is initially 0 while audio is loading.
- **Backend Argument Normalization**: Added defensive handling in `LoadAudioCrop` (`load`, `IS_CHANGED`, `VALIDATE_INPUTS`) for audio arguments passed as dictionary objects.

---

## [1.1.1] - 2026-09-04

### Fixed
- **Double Image Preview**: Suppressed duplicate preview rendering in `LoadImageCrop` by intercepting preview widget injections, preventing `node.imgs` assignment races, and purging stock preview widgets across all lifecycle events.
- **ReferenceError TDZ Bug**: Pre-declared `editorWidget` in `LoadImageCrop` to prevent `ReferenceError: Cannot access 'editorWidget' before initialization` during graph loading and configure.
- **Non-Configurable Widget Values**: Prevented `TypeError: Cannot redefine property: value` across `LoadImageCrop`, `LoadVideoCrop`, and `LoadAudioCrop` when running in modern ComfyUI frontends (Node 2.0 Vue mode).
- **Dual-Mode Value Sync**: Added render-loop value synchronization across both Classic LiteGraph canvas and Node 2.0 Vue views for direct external widget value modifications.
- **Context Menu Actions**: Added "Open Image", "Copy Image", "Save Image", and "Open in MaskEditor | Image Canvas" options to `LoadImageCrop`.

---

## [1.1.0] - 2026-09-02

### Added
- **Descriptive Aspect Ratio Presets**: User-friendly named presets for `LoadImageCrop` and `LoadVideoCrop`:
  - `None` (freeform / unconstrained)
  - `1:1 (Square)`
  - `2:3 (35mm Portrait)`
  - `3:2 (35mm Standard)`
  - `3:4 (Standard Portrait)`
  - `4:3 (Standard)`
  - `4:5 (Instagram Portrait)`
  - `5:4 (Photography)`
  - `9:16 (Widescreen Portrait)`
  - `16:9 (Widescreen)`
  - `16:10 (Display)`
  - `21:9 (Ultrawide)`
- **Dynamic Ratio Parsing**: Backend `parse_aspect_ratio()` and frontend `parseAspectRatio()` supporting labeled strings, custom ratios (e.g. `18:9 (Mobile)`), and legacy strings.
- **Packaging & Versioning**: Added `pyproject.toml` and package `__version__ = "1.1.0"`.

### Changed
- Default `aspect_ratio` set to `"None"`.
- Video preview monitor header cleanly suppresses aspect tag when set to `None`.

---

## [1.0.0] - 2026-08-30

### Added
- **Load Image & Crop**: Interactive canvas-drawn crop box with aspect ratio locking, megapixel downscaling, and VAE dimension alignment.
- **Load Video & Crop / Timeline**: Video loading with interactive crop monitor, filmstrip thumbnails, audio waveform visualizer, and playback trimming.
- **Load Audio & Crop**: Audio loading with waveform playback, draggable range pins, and timecode trimming.
- **Downscale Image to Megapixels**: Lightweight utility node for megapixel budget scaling.
- **Diffusion Model Quantization**: Frame rounding for Wan, Hunyuan, LTX, Cosmos, Mochi, and MiniMax H3 models.
- **Nodes 2.0 Compatibility**: Support for ComfyUI's Vue-based node interface.
