import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { buildSafeViewUrl } from "./lib/view_url.js";
import {
    THEME as C,
    calcTransportLayout,
    drawRoundRect,
    drawTransportBar,
    hitTestButtons,
    isNodeCorner,
} from "./lib/canvas_ui.js";
import {
    applyCropDrag,
    computeCappedDims,
    computeCropDims,
    constrainRectToAspect,
    hitTestCropRect,
    parseAspectRatio,
    parseSavedCropRect,
    serializeCropRect,
} from "./lib/crop_controller.js";
import {
    WAVEFORM_MAX_FILE_BYTES,
    computePeaks,
    decodeAudioDataSafe,
    fetchBoundedArrayBuffer,
    getAudioContext,
} from "./lib/audio_utils.js";
import { createHelpController } from "./lib/help_overlay.js";
import {
    applyInitialNodeSize,
    createTimerTracker,
    createVueLayoutSynchronizer,
    enforceNodeMinSize,
    installVueDirtyBridge,
    installWidgetDescriptors,
    isNodeKeyboardActive,
    isVueMode,
} from "./lib/vue_compat.js";

const MARGIN = 10;
const RULER_H = 22;
const FILMSTRIP_H = 44;
const WAVEFORM_H = 36;
const HANDLE_RADIUS = 8;
const CROP_HANDLE_SIZE = 6;
const MIN_SEL_PX = 10;
const RESIZE_CORNER_SIZE = 20;
const MIN_NODE_WIDTH = 480;
const MIN_NODE_HEIGHT = 720;
const CUSTOM_WIDGET_MIN_H = 360;

const QUANTIZE_PRESETS = {
    "Wan (4n+1)": { step: 4, offset: 1 },
    "Hunyuan (4n+1)": { step: 4, offset: 1 },
    "LTX (8n+1)": { step: 8, offset: 1 },
    "Cosmos (8n+1)": { step: 8, offset: 1 },
    "Mochi (6n+1)": { step: 6, offset: 1 },
    "MiniMax H3 (17n+5)": { step: 17, offset: 5 },
};

const VIDEO_HELP_CONFIG = {
    title: "VIDEO LOADER & TIMELINE SHORTCUTS",
    buttonTitle: "View Video Loader & Timeline Guide",
    width: 360,
    height: 304,
    shortcuts: [
        { key: "Space", desc: "Play / Pause video playback" },
        { key: "← / →  or  [ / ]", desc: "Step backward / forward 1 frame" },
        { key: "I", desc: "Set In-point trim start" },
        { key: "O", desc: "Set Out-point trim end" },
        { key: "M", desc: "Toggle marker on current frame" },
        { key: "Shift + M", desc: "Clear all markers" },
        { key: "U", desc: "Toggle Mute / Unmute audio" },
        { key: "C", desc: "Clear spatial crop back to full frame" },
    ],
    mouseControls: [
        "Monitor: Drag to crop • Move inside • 8 handles resize",
        "Timeline: Drag In/Out handles • Click/scrub playhead",
    ],
};

function formatTimecode(seconds, fps = 24.0) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
        return "00:00.00";
    }
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    const wholeSecs = Math.floor(secs);
    const frames = Math.floor((secs - wholeSecs) * fps);
    const mm = mins < 10 ? `0${mins}` : `${mins}`;
    const ss = wholeSecs < 10 ? `0${wholeSecs}` : `${wholeSecs}`;
    const ff = frames < 10 ? `0${frames}` : `${frames}`;
    return `${mm}:${ss}.${ff}`;
}

app.registerExtension({
    name: "reference_loader.load_video_crop",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== "LoadVideoCrop") return;

        if (!isVueMode()) {
            nodeType.prototype.previewMediaType = "custom";
        }
        nodeType.prototype.onDrawBackground = function (_ctx) {};

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const result = onNodeCreated?.apply(this, arguments);
            const node = this;
            node.resizable = true;

            const timers = createTimerTracker();

            if (!isVueMode()) {
                node.previewMediaType = "custom";
            }

            node.imageIndex = 0;
            node.hideOutputImages = true;
            node.hideOutputVideos = true;
            node.animatedImages = false;

            const origAddDOMWidget = node.addDOMWidget;
            node.addDOMWidget = function (name, type, element) {
                const n = String(name || "").toLowerCase();
                const isVideoPreview =
                    n === "video-preview" ||
                    n === "videoui" ||
                    n.includes("preview") ||
                    type === "video" ||
                    (element &&
                        (element.tagName === "VIDEO" ||
                            element.querySelector?.("video")));
                if (isVideoPreview) {
                    element?.remove?.();
                    return null;
                }
                return origAddDOMWidget?.apply(this, arguments);
            };

            const videoWidget = node.widgets?.find((w) => w.name === "video");
            const startFrameWidget = node.widgets?.find((w) => w.name === "start_frame");
            const frameCountWidget = node.widgets?.find((w) => w.name === "frame_count");
            const fpsWidget = node.widgets?.find((w) => w.name === "fps");
            const quantizeWidget = node.widgets?.find((w) => w.name === "model_quantize");
            const aspectWidget = node.widgets?.find((w) => w.name === "aspect_ratio");
            const cropWidget = node.widgets?.find((w) => w.name === "crop");
            const markersWidget = node.widgets?.find((w) => w.name === "markers");
            const playheadWidget = node.widgets?.find((w) => w.name === "playhead");

            function isStockVideoPreviewWidget(w) {
                if (!w) return false;
                const name = (w.name || "").toLowerCase();
                if (
                    name === "video" ||
                    name === "start_frame" ||
                    name === "frame_count" ||
                    name === "fps" ||
                    name === "model_quantize" ||
                    name === "quantize_n" ||
                    name === "aspect_ratio" ||
                    name === "max_megapixels" ||
                    name === "divisible_by" ||
                    name === "fit" ||
                    name === "crop" ||
                    name === "markers" ||
                    name === "playhead" ||
                    name === "video_timeline_ui" ||
                    name.includes("upload") ||
                    w.type === "button"
                ) {
                    return false;
                }
                return (
                    name === "video-preview" ||
                    name.includes("preview") ||
                    name === "videoui" ||
                    name === "audioui" ||
                    name === "$$canvas-video-preview" ||
                    name === "$$canvas-image-preview" ||
                    name === "$$comfy_animation_preview" ||
                    w.type === "video" ||
                    w.element?.tagName === "VIDEO" ||
                    w.element?.querySelector?.("video")
                );
            }

            function cleanStockPreviewWidgets() {
                if (node.videoContainer) {
                    node.videoContainer.remove?.();
                    node.videoContainer = null;
                }
                if (node.widgets) {
                    for (let i = node.widgets.length - 1; i >= 0; i--) {
                        const w = node.widgets[i];
                        if (isStockVideoPreviewWidget(w)) {
                            w.element?.remove?.();
                            w.onRemove?.();
                            node.widgets.splice(i, 1);
                        }
                    }
                }
                node.imgs = null;
                node.video = null;
                node.images = null;
                node.preview = null;
            }

            [cropWidget, markersWidget, playheadWidget].forEach((w) => {
                if (w) {
                    w.hidden = true;
                    w.options = w.options || {};
                    w.options.hidden = true;
                    w.computeSize = () => [0, -4];
                }
            });

            cleanStockPreviewWidgets();

            const state = {
                videoEl: document.createElement("video"),
                videoLoaded: false,
                duration: 0.0,
                fps: 24.0,
                totalFrames: 0,
                videoWidth: 0,
                videoHeight: 0,
                currentFrame: 0,
                playheadTime: 0.0,
                isPlaying: false,
                isLooping: true,
                playbackRate: 1.0,
                animId: null,

                thumbnails: [],
                isGeneratingThumbs: false,
                thumbSeq: 0,
                loadSeq: 0,
                lastLoadedUrl: null,
                lastDrawW: null,

                audioBuffer: null,
                waveformPeaks: null,

                cropRect: parseSavedCropRect(cropWidget?.value),
                monitorBox: null,
                timelineBounds: null,

                isMuted: false,
                volume: 1.0,

                dragTarget: null,
                cropDrag: null,
                hoverBtn: null,
                transportBtns: [],
                helpHovered: false,
                helpBadgeHovered: false,
                helpOpen: false,
                closeHovered: false,
            };

            state.videoEl.preload = "auto";
            state.videoEl.crossOrigin = "anonymous";
            state.videoEl.playsInline = true;
            state.videoEl.muted = false;
            state.videoEl.volume = 1.0;

            function syncCrop() {
                if (!cropWidget) return;
                const value = serializeCropRect(state.cropRect);
                if (cropWidget.value !== value) {
                    cropWidget.value = value;
                    node.setDirtyCanvas(true, true);
                }
            }

            function getTargetAspectRatio() {
                const w = node.widgets?.find((x) => x.name === "aspect_ratio");
                return parseAspectRatio(w ? w.value : null);
            }

            function getCappedDims(w, h) {
                const mpWidget = node.widgets?.find((x) => x.name === "max_megapixels");
                const divWidget = node.widgets?.find((x) => x.name === "divisible_by");
                return computeCappedDims(w, h, {
                    maxMegapixels: mpWidget ? Number(mpWidget.value) || 0 : 0,
                    divisibleBy: divWidget ? divWidget.value : "disabled",
                    minDiv: 2,
                });
            }

            function applyAspectRatioConstraint() {
                const targetRatio = getTargetAspectRatio();
                if (!targetRatio || !state.cropRect || !state.videoLoaded) return;
                state.cropRect = constrainRectToAspect(
                    state.cropRect,
                    state.videoWidth || 1,
                    state.videoHeight || 1,
                    targetRatio,
                );
                syncCrop();
            }

            if (aspectWidget) {
                const origAspectCb = aspectWidget.callback;
                aspectWidget.callback = function () {
                    applyAspectRatioConstraint();
                    origAspectCb?.apply(this, arguments);
                };
            }

            function cancelAnimLoop() {
                if (state.animId != null) {
                    cancelAnimationFrame(state.animId);
                    state.animId = null;
                }
            }

            function onVideoMetadataReady() {
                if (!state.videoEl.duration || !Number.isFinite(state.videoEl.duration)) {
                    return;
                }
                state.duration = state.videoEl.duration || 1.0;
                state.videoWidth = state.videoEl.videoWidth || 512;
                state.videoHeight = state.videoEl.videoHeight || 512;

                const wFps = Number(fpsWidget?.value);
                state.fps = wFps > 0 ? wFps : 24.0;
                state.totalFrames = Math.max(1, Math.round(state.duration * state.fps));
                state.videoLoaded = true;

                if (
                    aspectWidget?.value &&
                    String(aspectWidget.value).toLowerCase() !== "none"
                ) {
                    applyAspectRatioConstraint();
                }

                generateThumbnails();
                if (!isVueMode() && !node._was_configured) {
                    const computed = node.computeSize();
                    node.setSize([
                        Math.max(node.size[0], computed[0]),
                        Math.max(node.size[1], computed[1]),
                    ]);
                }
                node.setDirtyCanvas(true, true);
            }

            state.videoEl.addEventListener("loadedmetadata", onVideoMetadataReady);
            state.videoEl.addEventListener("loadeddata", onVideoMetadataReady);
            state.videoEl.addEventListener("canplay", () => {
                if (!state.videoLoaded) onVideoMetadataReady();
            });
            state.videoEl.addEventListener("error", (e) => {
                console.error(
                    "[reference-loader] video element failed to load src:",
                    state.videoEl.src,
                    e,
                );
                state.videoLoaded = false;
                node.setDirtyCanvas(true, true);
            });

            function loadVideo(val, forceRefresh = false) {
                const built = buildSafeViewUrl(val, api, { forceRefresh });
                if (built.empty || built.unsafe) {
                    if (built.unsafe) {
                        console.error(
                            "[reference-loader] unsafe /view path, skipping:",
                            built.info?.filename,
                            built.info?.subfolder,
                        );
                    }
                    cancelAnimLoop();
                    state.isPlaying = false;
                    state.videoLoaded = false;
                    state.thumbnails = [];
                    state.audioBuffer = null;
                    state.waveformPeaks = null;
                    state.lastLoadedUrl = null;
                    state.thumbSeq++;
                    state.isGeneratingThumbs = false;
                    try {
                        state.videoEl.pause();
                        state.videoEl.removeAttribute("src");
                        state.videoEl.load();
                    } catch {}
                    node.setDirtyCanvas(true, true);
                    return;
                }

                const { baseUrl, url } = built;
                if (!forceRefresh && state.lastLoadedUrl === baseUrl) {
                    node.setDirtyCanvas(true, true);
                    return;
                }

                cancelAnimLoop();
                state.isPlaying = false;
                const seq = ++state.loadSeq;
                state.lastLoadedUrl = baseUrl;
                state.videoLoaded = false;
                state.thumbnails = [];
                state.audioBuffer = null;
                state.waveformPeaks = null;
                state.thumbSeq++;
                state.isGeneratingThumbs = false;

                try {
                    state.videoEl.pause();
                } catch {}
                state.videoEl.src = url;
                state.videoEl.load();

                if (state.videoEl.readyState >= 1) {
                    onVideoMetadataReady();
                }

                // Decode bounded audio for waveform preview
                fetchBoundedArrayBuffer(url, { maxBytes: WAVEFORM_MAX_FILE_BYTES })
                    .then((buf) => {
                        if (seq !== state.loadSeq) return null;
                        const actx = getAudioContext();
                        if (!actx) return null;
                        return decodeAudioDataSafe(actx, buf);
                    })
                    .then((audioBuf) => {
                        if (seq !== state.loadSeq || !audioBuf) return;
                        state.audioBuffer = audioBuf;
                        state.waveformPeaks = computePeaks(audioBuf, 300);
                        node.setDirtyCanvas(true, true);
                    })
                    .catch(() => {});
            }

            function generateThumbnails() {
                if (!state.videoLoaded || state.isGeneratingThumbs || !state.videoEl.src) {
                    return;
                }
                const seq = ++state.thumbSeq;
                state.isGeneratingThumbs = true;
                state.thumbnails = [];

                let isCleanedUp = false;
                let seekTimer = null;
                const offVideo = document.createElement("video");
                offVideo.preload = "auto";
                offVideo.crossOrigin = "anonymous";
                offVideo.muted = true;

                const cleanupOffVideo = () => {
                    if (isCleanedUp) return;
                    isCleanedUp = true;
                    if (seekTimer) {
                        clearTimeout(seekTimer);
                        seekTimer = null;
                    }
                    try {
                        offVideo.pause();
                        offVideo.onloadedmetadata = null;
                        offVideo.onseeked = null;
                        offVideo.onerror = null;
                        offVideo.removeAttribute("src");
                    } catch {}
                };

                offVideo.addEventListener(
                    "error",
                    () => {
                        if (seq === state.thumbSeq) state.isGeneratingThumbs = false;
                        cleanupOffVideo();
                    },
                    { once: true },
                );

                offVideo.addEventListener(
                    "loadedmetadata",
                    () => {
                        if (seq !== state.thumbSeq) {
                            cleanupOffVideo();
                            return;
                        }
                        const count = Math.min(
                            24,
                            Math.max(8, Math.floor(state.totalFrames / 5)),
                        );
                        const stepSec = (state.duration || 1) / count;
                        let currentIdx = 0;

                        function captureNext() {
                            if (seq !== state.thumbSeq) {
                                cleanupOffVideo();
                                return;
                            }
                            if (currentIdx >= count) {
                                state.isGeneratingThumbs = false;
                                cleanupOffVideo();
                                node.setDirtyCanvas(true, true);
                                return;
                            }
                            const targetTime = currentIdx * stepSec;
                            if (seekTimer) clearTimeout(seekTimer);
                            seekTimer = setTimeout(() => {
                                if (seq !== state.thumbSeq) return;
                                currentIdx++;
                                captureNext();
                            }, 1000);
                            offVideo.currentTime = targetTime;
                        }

                        offVideo.addEventListener("seeked", () => {
                            if (seekTimer) {
                                clearTimeout(seekTimer);
                                seekTimer = null;
                            }
                            if (seq !== state.thumbSeq) {
                                cleanupOffVideo();
                                return;
                            }
                            try {
                                const thumbCanvas = document.createElement("canvas");
                                const thumbH = 64;
                                const thumbW =
                                    Math.round(
                                        (offVideo.videoWidth /
                                            (offVideo.videoHeight || 1)) *
                                            thumbH,
                                    ) || 96;
                                thumbCanvas.width = thumbW;
                                thumbCanvas.height = thumbH;
                                thumbCanvas
                                    .getContext("2d")
                                    .drawImage(offVideo, 0, 0, thumbW, thumbH);

                                state.thumbnails.push({
                                    time: offVideo.currentTime,
                                    frame: Math.round(offVideo.currentTime * state.fps),
                                    canvas: thumbCanvas,
                                });
                            } catch {}

                            currentIdx++;
                            captureNext();
                        });

                        captureNext();
                    },
                    { once: true },
                );

                offVideo.src = state.videoEl.src;
            }

            function seekVideo(time) {
                if (!state.videoLoaded) return;
                state.playheadTime = Math.max(0, Math.min(state.duration, time));
                state.currentFrame = Math.round(state.playheadTime * state.fps);
                state.videoEl.currentTime = state.playheadTime;
                if (playheadWidget) playheadWidget.value = state.currentFrame;
                node.setDirtyCanvas(true, true);
            }

            function animStep() {
                state.animId = null;
                if (!state.isPlaying) return;
                if (
                    !node.graph ||
                    (typeof app !== "undefined" &&
                        app.graph &&
                        node.graph !== app.graph)
                ) {
                    state.isPlaying = false;
                    try {
                        state.videoEl.pause();
                    } catch {}
                    node.setDirtyCanvas(true, true);
                    return;
                }

                state.playheadTime = state.videoEl.currentTime;
                state.currentFrame = Math.round(state.playheadTime * state.fps);
                if (playheadWidget) playheadWidget.value = state.currentFrame;

                const startF = Number(startFrameWidget?.value) || 0;
                const countF = Number(frameCountWidget?.value) || 0;
                const endF = countF > 0 ? startF + countF : state.totalFrames;

                if (state.currentFrame >= endF || state.videoEl.ended) {
                    if (state.isLooping) {
                        seekVideo(startF / state.fps);
                        state.videoEl.play().catch(() => {});
                    } else {
                        state.isPlaying = false;
                        state.videoEl.pause();
                    }
                }
                node.setDirtyCanvas(true, true);
                if (state.isPlaying) {
                    state.animId = requestAnimationFrame(animStep);
                }
            }

            function togglePlay() {
                if (!state.videoLoaded) return;
                state.isPlaying = !state.isPlaying;
                cancelAnimLoop();
                if (state.isPlaying) {
                    const startF = Number(startFrameWidget?.value) || 0;
                    const countF = Number(frameCountWidget?.value) || 0;
                    const endF = countF > 0 ? startF + countF : state.totalFrames;
                    const endSec = endF / state.fps;

                    if (
                        state.playheadTime >= endSec - 0.05 ||
                        state.playheadTime >= state.duration - 0.05
                    ) {
                        seekVideo(startF / state.fps);
                    }
                    state.videoEl.playbackRate = state.playbackRate;
                    state.videoEl.muted = state.isMuted;
                    state.videoEl.volume = state.volume;

                    const p = state.videoEl.play();
                    if (p && typeof p.catch === "function") {
                        p.catch((err) => {
                            console.warn("[reference-loader] Playback error:", err);
                            if (!state.videoEl.muted) {
                                state.videoEl.muted = true;
                                state.videoEl.play().catch(() => {
                                    state.isPlaying = false;
                                    cancelAnimLoop();
                                    node.setDirtyCanvas(true, true);
                                });
                            } else {
                                state.isPlaying = false;
                                cancelAnimLoop();
                                node.setDirtyCanvas(true, true);
                            }
                        });
                    }
                    state.animId = requestAnimationFrame(animStep);
                } else {
                    state.videoEl.pause();
                }
                node.setDirtyCanvas(true, true);
            }

            let lastVideoVal = videoWidget?.value;

            function observeVideoChange() {
                if (node.widgets?.some(isStockVideoPreviewWidget)) {
                    cleanStockPreviewWidgets();
                }
                if (videoWidget && videoWidget.value !== lastVideoVal) {
                    lastVideoVal = videoWidget.value;
                    loadVideo(lastVideoVal);
                }
            }

            node.onDrawBackground = function (_ctx) {
                observeVideoChange();
            };

            if (videoWidget) {
                let internalVal = videoWidget.value;
                const valProp = Object.getOwnPropertyDescriptor(videoWidget, "value");
                if (!valProp || valProp.configurable !== false) {
                    try {
                        Object.defineProperty(videoWidget, "value", {
                            get() {
                                return valProp && valProp.get
                                    ? valProp.get.call(videoWidget)
                                    : internalVal;
                            },
                            set(v) {
                                if (valProp && valProp.set) {
                                    valProp.set.call(videoWidget, v);
                                } else {
                                    internalVal = v;
                                }
                                if (
                                    videoWidget.options?.values &&
                                    !videoWidget.options.values.includes(v)
                                ) {
                                    videoWidget.options.values.push(v);
                                }
                                if (v !== lastVideoVal) {
                                    lastVideoVal = v;
                                    loadVideo(v);
                                }
                            },
                            configurable: true,
                            enumerable: true,
                        });
                    } catch {}
                }

                const origCb = videoWidget.callback;
                videoWidget.callback = function (v) {
                    const cur = v !== undefined ? v : videoWidget.value;
                    if (cur !== lastVideoVal) {
                        lastVideoVal = cur;
                        loadVideo(cur);
                    }
                    cleanStockPreviewWidgets();
                    const ret = origCb?.apply(this, arguments);
                    cleanStockPreviewWidgets();
                    return ret;
                };
            }

            if (videoWidget?.value) {
                lastVideoVal = videoWidget.value;
                loadVideo(videoWidget.value);
            }

            const origOnConfigure = node.onConfigure;
            node.onConfigure = function () {
                node._was_configured = true;
                if (!isVueMode()) {
                    node.previewMediaType = "custom";
                }
                const ret = origOnConfigure?.apply(this, arguments);
                applyInitialNodeSize(node, MIN_NODE_WIDTH, MIN_NODE_HEIGHT);

                node.onDrawBackground = function (_ctx) {
                    observeVideoChange();
                };
                cleanStockPreviewWidgets();
                timers.requestAnimationFrameSafe(cleanStockPreviewWidgets);
                timers.setTimeoutSafe(cleanStockPreviewWidgets, 100);
                timers.setTimeoutSafe(cleanStockPreviewWidgets, 500);

                state.cropRect = parseSavedCropRect(cropWidget?.value);

                const savedPlayhead = Number(playheadWidget?.value);
                if (Number.isFinite(savedPlayhead) && savedPlayhead >= 0) {
                    state.currentFrame = savedPlayhead;
                    state.playheadTime = savedPlayhead / state.fps;
                    if (state.videoLoaded) {
                        state.videoEl.currentTime = state.playheadTime;
                    }
                }

                if (videoWidget?.value) {
                    lastVideoVal = videoWidget.value;
                    loadVideo(videoWidget.value, false);
                }
                return ret;
            };

            const origOnExecuted = node.onExecuted;
            node.onExecuted = function () {
                const ret = origOnExecuted?.apply(this, arguments);
                cleanStockPreviewWidgets();
                timers.requestAnimationFrameSafe(cleanStockPreviewWidgets);
                timers.setTimeoutSafe(cleanStockPreviewWidgets, 100);
                return ret;
            };

            function getVideoTransportBtns() {
                return [
                    { id: "stepBack", label: "⏮", tip: "Step -1 frame", w: 26 },
                    {
                        id: "play",
                        label: state.isPlaying ? "⏸" : "▶",
                        tip: "Play / Pause (Space)",
                        active: state.isPlaying,
                        w: 26,
                    },
                    { id: "stepFwd", label: "⏭", tip: "Step +1 frame", w: 26 },
                    { id: "setIn", label: "[ In", tip: "Set In-point (I)", w: 38 },
                    { id: "setOut", label: "Out ]", tip: "Set Out-point (O)", w: 38 },
                    { id: "mark", label: "📍 Mark", tip: "Add / Toggle Freeze Marker (M)", w: 50 },
                    {
                        id: "loop",
                        label: "🔁",
                        tip: "Loop Playback",
                        active: state.isLooping,
                        w: 26,
                    },
                    {
                        id: "mute",
                        label: state.isMuted ? "🔇" : "🔊",
                        tip: "Toggle Mute (U)",
                        active: !state.isMuted,
                        w: 28,
                    },
                    {
                        id: "clearCrop",
                        label: "✕ Crop",
                        tip: "Clear Crop (C)",
                        active: !!state.cropRect,
                        w: 48,
                    },
                ];
            }

            const vueLayout = createVueLayoutSynchronizer({ node, isVueModeFn: isVueMode });
            let customWidgetRef = null;
            const helpCtrl = createHelpController({
                node,
                state,
                config: VIDEO_HELP_CONFIG,
                isVueMode,
                getApp: () => app,
                getWidgetElement: () => customWidgetRef?.element,
            });

            function drawMonitor(ctx, x, y, w, h) {
                drawRoundRect(ctx, x, y, w, h, 6);
                ctx.fillStyle = C.bg;
                ctx.fill();
                ctx.strokeStyle = C.border;
                ctx.lineWidth = 1;
                ctx.stroke();

                if (!state.videoLoaded) {
                    ctx.fillStyle = C.textDim;
                    ctx.font = "12px sans-serif";
                    ctx.textAlign = "center";
                    ctx.textBaseline = "middle";
                    ctx.fillText(
                        state.videoEl.src
                            ? "Loading video preview..."
                            : "No video loaded. Select or upload a video file.",
                        x + w / 2,
                        y + h / 2,
                    );
                    state.monitorBox = null;
                    return;
                }

                const headerH = 22;
                ctx.fillStyle = "rgba(0, 0, 0, 0.4)";
                ctx.fillRect(x + 1, y + 1, w - 2, headerH);
                ctx.strokeStyle = "rgba(255, 255, 255, 0.06)";
                ctx.beginPath();
                ctx.moveTo(x + 1, y + headerH + 1);
                ctx.lineTo(x + w - 1, y + headerH + 1);
                ctx.stroke();

                ctx.font = "10px sans-serif";
                ctx.textAlign = "left";
                ctx.fillStyle = C.textDim;
                const aspectLabel =
                    aspectWidget?.value &&
                    String(aspectWidget.value).toLowerCase() !== "none"
                        ? ` [${aspectWidget.value}]`
                        : "";
                ctx.fillText(`PREVIEW MONITOR${aspectLabel}`, x + 8, y + 15);

                if (state.cropRect) {
                    const srcW = Math.round(state.cropRect.w * state.videoWidth);
                    const srcH = Math.round(state.cropRect.h * state.videoHeight);
                    ctx.font = "10px sans-serif";
                    ctx.textAlign = "right";
                    ctx.fillStyle = C.accent;
                    ctx.fillText(`Crop: ${srcW}x${srcH}`, x + w - 8, y + 15);
                }

                const viewPad = 4;
                const viewX = x + viewPad;
                const viewY = y + headerH + viewPad;
                const viewW = w - viewPad * 2;
                const viewH = h - headerH - viewPad * 2;
                if (viewW <= 0 || viewH <= 0) return;

                const vw = state.videoWidth || 1;
                const vh = state.videoHeight || 1;
                const scale = Math.min(viewW / vw, viewH / vh);
                const dw = vw * scale;
                const dh = vh * scale;
                const dx = viewX + (viewW - dw) / 2;
                const dy = viewY + (viewH - dh) / 2;

                state.monitorBox = { bx: dx, by: dy, bw: dw, bh: dh };

                ctx.save();
                drawRoundRect(ctx, dx, dy, dw, dh, 4);
                ctx.clip();
                ctx.drawImage(state.videoEl, dx, dy, dw, dh);
                ctx.restore();

                ctx.strokeStyle = "rgba(255, 255, 255, 0.1)";
                ctx.lineWidth = 1;
                drawRoundRect(ctx, dx, dy, dw, dh, 4);
                ctx.stroke();

                if (state.cropRect) {
                    const sx = dx + state.cropRect.x * dw;
                    const sy = dy + state.cropRect.y * dh;
                    const sw = state.cropRect.w * dw;
                    const sh = state.cropRect.h * dh;

                    ctx.save();
                    ctx.beginPath();
                    ctx.rect(dx, dy, dw, dh);
                    ctx.rect(sx, sy, sw, sh);
                    ctx.fillStyle = C.cropShade;
                    ctx.fill("evenodd");
                    ctx.restore();

                    ctx.strokeStyle = C.cropBorder;
                    ctx.lineWidth = 1.5;
                    ctx.strokeRect(sx, sy, sw, sh);

                    ctx.fillStyle = C.cropHandle;
                    ctx.strokeStyle = C.cropBorder;
                    ctx.lineWidth = 1.5;
                    const handles = [
                        [sx, sy],
                        [sx + sw, sy],
                        [sx, sy + sh],
                        [sx + sw, sy + sh],
                        [sx + sw / 2, sy],
                        [sx + sw / 2, sy + sh],
                        [sx, sy + sh / 2],
                        [sx + sw, sy + sh / 2],
                    ];
                    for (const [hx, hy] of handles) {
                        ctx.fillRect(hx - 3, hy - 3, 6, 6);
                        ctx.strokeRect(hx - 3, hy - 3, 6, 6);
                    }

                    const [pw, ph] = computeCropDims(
                        state.cropRect,
                        state.videoWidth || 1,
                        state.videoHeight || 1,
                    );
                    const pillH = 14;
                    ctx.font = "10px sans-serif";

                    const cropText = `${pw} x ${ph}`;
                    const ctw = ctx.measureText(cropText).width;
                    const ptx = Math.max(
                        dx,
                        Math.min(sx + (sw - ctw - 8) / 2, dx + dw - ctw - 8),
                    );
                    const pty = sy > dy + pillH + 4 ? sy - 4 : sy + pillH + 2;

                    drawRoundRect(ctx, ptx, pty - pillH + 2, ctw + 8, pillH, 3);
                    ctx.fillStyle = "rgba(0, 0, 0, 0.75)";
                    ctx.fill();
                    ctx.strokeStyle = C.border;
                    ctx.stroke();

                    ctx.fillStyle = "#ffffff";
                    ctx.textAlign = "left";
                    ctx.textBaseline = "alphabetic";
                    ctx.fillText(cropText, ptx + 4, pty - 1);

                    const capped = getCappedDims(pw, ph);
                    if (capped) {
                        const outText = `Output: ${capped[0]} x ${capped[1]}`;
                        const otw = ctx.measureText(outText).width;
                        const otx = Math.max(
                            dx,
                            Math.min(sx + (sw - otw - 8) / 2, dx + dw - otw - 8),
                        );
                        const belowY = sy + sh + pillH + 2;
                        const oty = belowY < dy + dh - 2 ? belowY : sy + sh - 4;

                        drawRoundRect(ctx, otx, oty - pillH + 2, otw + 8, pillH, 3);
                        ctx.fillStyle = "rgba(0, 0, 0, 0.75)";
                        ctx.fill();
                        ctx.strokeStyle = C.border;
                        ctx.stroke();

                        ctx.fillStyle = C.accent;
                        ctx.fillText(outText, otx + 4, oty - 1);
                    }
                }
            }

            function drawInfoBar(ctx, x, y, w, h, fullInfoStr) {
                if (!fullInfoStr) return;
                drawRoundRect(ctx, x, y, w, h, 3);
                ctx.fillStyle = "rgba(21, 24, 30, 0.75)";
                ctx.fill();
                ctx.strokeStyle = "rgba(255, 255, 255, 0.05)";
                ctx.lineWidth = 1;
                ctx.stroke();

                ctx.font = "10px monospace";
                ctx.textAlign = "right";
                ctx.textBaseline = "middle";
                ctx.fillStyle = C.accent;
                ctx.fillText(fullInfoStr, x + w - 8, y + h / 2);
            }

            function drawTimeline(ctx, x, y, w, h) {
                drawRoundRect(ctx, x, y, w, h, 6);
                ctx.fillStyle = C.bg;
                ctx.fill();
                ctx.strokeStyle = C.border;
                ctx.lineWidth = 1;
                ctx.stroke();

                if (!state.videoLoaded) {
                    ctx.fillStyle = C.textDim;
                    ctx.font = "11px sans-serif";
                    ctx.textAlign = "center";
                    ctx.textBaseline = "middle";
                    ctx.fillText(
                        "Timeline track will appear once video is loaded",
                        x + w / 2,
                        y + h / 2,
                    );
                    state.timelineBounds = null;
                    return;
                }

                const trackX = x + 4;
                const trackW = w - 8;
                const rulerY = y + 2;
                const filmY = rulerY + RULER_H;
                const filmH = FILMSTRIP_H;
                const waveY = filmY + filmH;
                const waveH = WAVEFORM_H;

                const totalF = state.totalFrames || 1;
                const frameToX = (f) => trackX + (f / totalF) * trackW;
                const xToFrame = (px) =>
                    Math.max(
                        0,
                        Math.min(totalF, Math.round(((px - trackX) / trackW) * totalF)),
                    );

                ctx.fillStyle = C.panelBg;
                ctx.fillRect(trackX, rulerY, trackW, RULER_H);

                ctx.font = "9px monospace";
                ctx.textBaseline = "middle";

                const minLabelPx = 54;
                const maxLabels = Math.max(2, Math.floor(trackW / minLabelPx));
                const rawStep = totalF / maxLabels;

                const niceSteps = [
                    1, 2, 5, 10, 15, 20, 24, 30, 48, 60, 75, 90, 120, 150, 180,
                    240, 300, 600, 900, 1200, 1800, 2400, 3600, 7200, 14400, 28800,
                ];
                let stepFrames = niceSteps[niceSteps.length - 1];
                for (const s of niceSteps) {
                    if (s >= rawStep) {
                        stepFrames = s;
                        break;
                    }
                }
                if (rawStep > niceSteps[niceSteps.length - 1]) {
                    const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
                    const residual = rawStep / magnitude;
                    stepFrames =
                        (residual <= 2 ? 2 : residual <= 5 ? 5 : 10) * magnitude;
                }

                const minorStep =
                    stepFrames >= 30
                        ? stepFrames % 5 === 0
                            ? stepFrames / 5
                            : stepFrames / 2
                        : stepFrames >= 10
                          ? stepFrames / 2
                          : 0;
                if (minorStep > 0) {
                    ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
                    ctx.lineWidth = 1;
                    ctx.beginPath();
                    for (let f = 0; f <= totalF; f += minorStep) {
                        if (f % stepFrames !== 0) {
                            const rx = frameToX(f);
                            ctx.moveTo(rx, rulerY + RULER_H - 3);
                            ctx.lineTo(rx, rulerY + RULER_H);
                        }
                    }
                    ctx.stroke();
                }

                for (let f = 0; f <= totalF; f += stepFrames) {
                    const rx = frameToX(f);
                    ctx.strokeStyle = C.border;
                    ctx.lineWidth = 1;
                    ctx.beginPath();
                    ctx.moveTo(rx, rulerY + RULER_H - 5);
                    ctx.lineTo(rx, rulerY + RULER_H);
                    ctx.stroke();

                    ctx.fillStyle = C.textDim;
                    if (f === 0) {
                        ctx.textAlign = "left";
                        ctx.fillText("0f", rx + 2, rulerY + 8);
                    } else if (
                        f + stepFrames > totalF &&
                        Math.abs(rx - (trackX + trackW)) < 25
                    ) {
                        ctx.textAlign = "right";
                        ctx.fillText(`${f}f`, rx - 2, rulerY + 8);
                    } else {
                        ctx.textAlign = "center";
                        ctx.fillText(`${f}f`, rx, rulerY + 8);
                    }
                }

                const qPreset = QUANTIZE_PRESETS[quantizeWidget?.value];
                if (qPreset) {
                    const { step, offset } = qPreset;
                    const startF = Number(startFrameWidget?.value) || 0;
                    ctx.strokeStyle = C.quantizeTick;
                    ctx.lineWidth = 1;
                    for (let n = 0; ; n++) {
                        const targetF = startF + (n * step + offset);
                        if (targetF > totalF) break;
                        const qx = frameToX(targetF);
                        ctx.beginPath();
                        ctx.moveTo(qx, rulerY + RULER_H - 8);
                        ctx.lineTo(qx, rulerY + RULER_H);
                        ctx.stroke();
                    }
                }

                ctx.fillStyle = "#0c0d11";
                ctx.fillRect(trackX, filmY, trackW, filmH);

                if (state.thumbnails.length > 0) {
                    const singleW = trackW / state.thumbnails.length;
                    ctx.save();
                    ctx.beginPath();
                    ctx.rect(trackX, filmY, trackW, filmH);
                    ctx.clip();
                    state.thumbnails.forEach((t, i) => {
                        const tx = trackX + i * singleW;
                        ctx.drawImage(t.canvas, tx, filmY, singleW, filmH);
                        ctx.strokeStyle = "rgba(0,0,0,0.3)";
                        ctx.strokeRect(tx, filmY, singleW, filmH);
                    });
                    ctx.restore();
                }

                ctx.fillStyle = "#090a0d";
                ctx.fillRect(trackX, waveY, trackW, waveH);

                if (state.waveformPeaks) {
                    const peaks = state.waveformPeaks;
                    const numBars = peaks.length;
                    const step = trackW / numBars;
                    const centerY = waveY + waveH / 2;

                    ctx.fillStyle = C.waveBody;
                    for (let i = 0; i < numBars; i++) {
                        const barX = trackX + i * step;
                        const bh = Math.max(1, peaks[i] * (waveH - 4));
                        ctx.fillRect(
                            barX,
                            centerY - bh / 2,
                            Math.max(1, step - 0.5),
                            bh,
                        );
                    }
                }

                const inF = Number(startFrameWidget?.value) || 0;
                const countF = Number(frameCountWidget?.value) || totalF - inF;
                const outF = inF + countF;
                const inX = frameToX(inF);
                const outX = frameToX(outF);

                ctx.fillStyle = C.inOutShade;
                if (inX > trackX) ctx.fillRect(trackX, filmY, inX - trackX, filmH + waveH);
                if (outX < trackX + trackW) {
                    ctx.fillRect(outX, filmY, trackX + trackW - outX, filmH + waveH);
                }

                ctx.strokeStyle = C.inOutHandle;
                ctx.lineWidth = 2;
                ctx.beginPath();
                ctx.moveTo(inX, rulerY);
                ctx.lineTo(inX, waveY + waveH);
                ctx.moveTo(outX, rulerY);
                ctx.lineTo(outX, waveY + waveH);
                ctx.stroke();

                drawRoundRect(ctx, inX - 5, rulerY + 2, 10, RULER_H - 4, 3);
                ctx.fillStyle = C.inOutHandle;
                ctx.fill();
                ctx.fillStyle = "#000";
                ctx.font = "bold 9px sans-serif";
                ctx.textAlign = "center";
                ctx.fillText("[", inX, rulerY + RULER_H / 2);

                drawRoundRect(ctx, outX - 5, rulerY + 2, 10, RULER_H - 4, 3);
                ctx.fillStyle = C.inOutHandle;
                ctx.fill();
                ctx.fillStyle = "#000";
                ctx.fillText("]", outX, rulerY + RULER_H / 2);

                const markStr = String(markersWidget?.value || "");
                if (markStr) {
                    const list = markStr
                        .split(",")
                        .map((s) => Number(s.trim()))
                        .filter((n) => Number.isFinite(n));
                    list.forEach((mf) => {
                        const mx = frameToX(mf);
                        ctx.fillStyle = C.marker;
                        ctx.beginPath();
                        ctx.moveTo(mx - 4, rulerY + 2);
                        ctx.lineTo(mx + 4, rulerY + 2);
                        ctx.lineTo(mx, rulerY + 8);
                        ctx.closePath();
                        ctx.fill();

                        ctx.strokeStyle = C.marker;
                        ctx.lineWidth = 1;
                        ctx.beginPath();
                        ctx.moveTo(mx, rulerY + 8);
                        ctx.lineTo(mx, waveY + waveH);
                        ctx.stroke();
                    });
                }

                const playX = frameToX(state.currentFrame);
                ctx.fillStyle = C.playhead;
                ctx.beginPath();
                ctx.moveTo(playX - 5, rulerY);
                ctx.lineTo(playX + 5, rulerY);
                ctx.lineTo(playX, rulerY + 9);
                ctx.closePath();
                ctx.fill();

                ctx.strokeStyle = C.playhead;
                ctx.lineWidth = 1.5;
                ctx.beginPath();
                ctx.moveTo(playX, rulerY + 8);
                ctx.lineTo(playX, waveY + waveH);
                ctx.stroke();

                state.timelineBounds = {
                    x: trackX,
                    y: rulerY,
                    w: trackW,
                    h: RULER_H + filmH + waveH,
                    inX,
                    outX,
                    playX,
                    frameToX,
                    xToFrame,
                };
            }

            function toggleMarkerAtCurrent(clearAll = false) {
                if (!markersWidget) return;
                if (clearAll) {
                    markersWidget.value = "";
                    node.setDirtyCanvas(true, true);
                    return;
                }
                const cur = state.currentFrame;
                const mList = String(markersWidget.value || "")
                    .split(",")
                    .map((s) => Number(s.trim()))
                    .filter((n) => Number.isFinite(n));

                const set = new Set(mList);
                if (set.has(cur)) set.delete(cur);
                else set.add(cur);

                markersWidget.value = Array.from(set)
                    .sort((a, b) => a - b)
                    .join(", ");
                node.setDirtyCanvas(true, true);
            }

            function handleMouseDown(e, [px, py]) {
                window.__referenceLoaderActiveNode = node.id;
                node.is_selected = true;
                if (typeof app !== "undefined" && app.canvas) {
                    app.canvas.selectNode?.(node);
                    app.canvas.current_node = node;
                }

                const hitBtn = hitTestButtons(px, py, state.transportBtns);
                if (hitBtn) {
                    if (hitBtn.id === "play") {
                        togglePlay();
                    } else if (hitBtn.id === "stepBack") {
                        seekVideo((state.currentFrame - 1) / state.fps);
                    } else if (hitBtn.id === "stepFwd") {
                        seekVideo((state.currentFrame + 1) / state.fps);
                    } else if (hitBtn.id === "setIn") {
                        if (startFrameWidget) startFrameWidget.value = state.currentFrame;
                    } else if (hitBtn.id === "setOut") {
                        if (startFrameWidget && frameCountWidget) {
                            const inF = Number(startFrameWidget.value) || 0;
                            const outF = Math.max(inF + 1, state.currentFrame);
                            frameCountWidget.value = outF - inF;
                        }
                    } else if (hitBtn.id === "mark") {
                        toggleMarkerAtCurrent(e.shiftKey);
                    } else if (hitBtn.id === "loop") {
                        state.isLooping = !state.isLooping;
                    } else if (hitBtn.id === "mute") {
                        state.isMuted = !state.isMuted;
                        state.videoEl.muted = state.isMuted;
                    } else if (hitBtn.id === "clearCrop") {
                        state.cropRect = null;
                        syncCrop();
                    }
                    node.setDirtyCanvas(true, true);
                    return true;
                }

                const tb = state.timelineBounds;
                if (
                    tb &&
                    px >= tb.x - 10 &&
                    px <= tb.x + tb.w + 10 &&
                    py >= tb.y &&
                    py <= tb.y + tb.h
                ) {
                    if (py <= tb.y + RULER_H + 4 && markersWidget?.value) {
                        const mList = String(markersWidget.value)
                            .split(",")
                            .map((s) => Number(s.trim()))
                            .filter((n) => Number.isFinite(n));
                        for (const mf of mList) {
                            const mx = tb.frameToX(mf);
                            if (Math.abs(px - mx) <= 6) {
                                seekVideo(mf / state.fps);
                                toggleMarkerAtCurrent(false);
                                node.setDirtyCanvas(true, true);
                                return true;
                            }
                        }
                    }

                    if (Math.abs(px - tb.inX) <= HANDLE_RADIUS) {
                        state.dragTarget = "inPoint";
                    } else if (Math.abs(px - tb.outX) <= HANDLE_RADIUS) {
                        state.dragTarget = "outPoint";
                    } else if (Math.abs(px - tb.playX) <= HANDLE_RADIUS + 4) {
                        state.dragTarget = "playhead";
                    } else {
                        const targetF = tb.xToFrame(px);
                        seekVideo(targetF / state.fps);
                        state.dragTarget = "playhead";
                    }
                    state.dragStartX = px;
                    state.dragStartY = py;
                    node.setDirtyCanvas(true, true);
                    return true;
                }

                const mb = state.monitorBox;
                if (
                    mb &&
                    px >= mb.bx &&
                    px <= mb.bx + mb.bw &&
                    py >= mb.by &&
                    py <= mb.by + mb.bh
                ) {
                    const hit = hitTestCropRect(px, py, state.cropRect, mb, {
                        handleRadius: CROP_HANDLE_SIZE + 3,
                        includeEdges: true,
                    });
                    state.dragTarget = "crop";
                    state.cropDrag = {
                        ...hit,
                        startX: px,
                        startY: py,
                        origRect: state.cropRect ? { ...state.cropRect } : null,
                        moved: false,
                    };
                    node.setDirtyCanvas(true, true);
                    return true;
                }

                return false;
            }

            function handleMouseMove(e, [px, py]) {
                const isMouseDown = e && typeof e.buttons === "number" ? e.buttons > 0 : true;
                if (state.dragTarget && !isMouseDown) {
                    if (state.dragTarget === "crop") {
                        if (state.cropDrag?.mode === "new" && !state.cropDrag.moved) {
                            state.cropRect = null;
                        }
                        syncCrop();
                        state.cropDrag = null;
                    }
                    state.dragTarget = null;
                    node.setDirtyCanvas(true, true);
                }

                const hovered = hitTestButtons(px, py, state.transportBtns)?.id || null;
                if (hovered !== state.hoverBtn) {
                    state.hoverBtn = hovered;
                    node.setDirtyCanvas(true, true);
                }

                if (
                    state.dragTarget === "playhead" ||
                    state.dragTarget === "inPoint" ||
                    state.dragTarget === "outPoint"
                ) {
                    if (state.timelineBounds) {
                        const tb = state.timelineBounds;
                        const frame = tb.xToFrame(px);

                        if (state.dragTarget === "playhead") {
                            seekVideo(frame / state.fps);
                        } else if (
                            state.dragTarget === "inPoint" &&
                            startFrameWidget &&
                            frameCountWidget
                        ) {
                            const inF = Math.max(0, Math.min(state.totalFrames - 1, frame));
                            const currentOut =
                                (Number(startFrameWidget.value) || 0) +
                                (Number(frameCountWidget.value) || state.totalFrames);
                            const newCount = Math.max(1, currentOut - inF);
                            startFrameWidget.value = inF;
                            frameCountWidget.value = newCount;
                        } else if (
                            state.dragTarget === "outPoint" &&
                            startFrameWidget &&
                            frameCountWidget
                        ) {
                            const inF = Number(startFrameWidget.value) || 0;
                            const outF = Math.max(inF + 1, Math.min(state.totalFrames, frame));
                            frameCountWidget.value = outF - inF;
                        }
                        node.setDirtyCanvas(true, true);
                        return true;
                    }
                }

                if (state.dragTarget === "crop" && state.cropDrag && state.monitorBox) {
                    const drag = state.cropDrag;
                    if (Math.abs(px - drag.startX) + Math.abs(py - drag.startY) > 2) {
                        drag.moved = true;
                    }
                    state.cropRect = applyCropDrag(drag, px, py, state.cropRect, state.monitorBox, {
                        targetRatio: getTargetAspectRatio(),
                        minSelPx: MIN_SEL_PX,
                    });
                    node.setDirtyCanvas(true, true);
                    return true;
                }

                return false;
            }

            function handleMouseUp() {
                if (state.dragTarget === "crop") {
                    if (state.cropDrag?.mode === "new" && !state.cropDrag.moved) {
                        state.cropRect = null;
                    }
                    syncCrop();
                    state.dragTarget = null;
                    state.cropDrag = null;
                    node.setDirtyCanvas(true, true);
                    return true;
                }
                if (state.dragTarget) {
                    state.dragTarget = null;
                    node.setDirtyCanvas(true, true);
                    return true;
                }
                return false;
            }

            const customWidget = {
                type: "custom_video_timeline",
                name: "video_timeline_ui",
                value: "",
                serialize: false,
                options: { serialize: false },

                computeSize: function (width) {
                    const w = width || MIN_NODE_WIDTH;
                    const availW = Math.max(100, w - MARGIN * 2);
                    const vw = state.videoWidth || 16;
                    const vh = state.videoHeight || 9;
                    const monitorH = Math.max(80, availW * (vh / vw));
                    const infoH = state.videoLoaded ? 18 : 0;
                    const transportLayout = calcTransportLayout(availW, getVideoTransportBtns());
                    const h =
                        monitorH +
                        110 +
                        (infoH > 0 ? infoH + 4 : 0) +
                        transportLayout.totalH +
                        20;
                    return [w, Math.max(CUSTOM_WIDGET_MIN_H, h)];
                },

                computeLayoutSize: function (_n) {
                    if (isVueMode()) {
                        const w = state.lastDrawW || (_n?.size?.[0] ?? MIN_NODE_WIDTH);
                        const availW = Math.max(100, w - MARGIN * 2);
                        const vw = state.videoWidth || 16;
                        const vh = state.videoHeight || 9;
                        const monitorH = Math.max(80, availW * (vh / vw));
                        const infoH = state.videoLoaded ? 18 : 0;
                        const transportLayout = calcTransportLayout(availW, getVideoTransportBtns());
                        const h =
                            monitorH +
                            110 +
                            (infoH > 0 ? infoH + 4 : 0) +
                            transportLayout.totalH +
                            20;
                        return { minHeight: h, maxHeight: h, minWidth: 0 };
                    }
                    return {
                        minHeight: CUSTOM_WIDGET_MIN_H,
                        maxHeight: 100000,
                        minWidth: MIN_NODE_WIDTH,
                    };
                },

                draw(ctx, nodeObj, widgetWidth, y, _widgetHeight) {
                    if (isVueMode()) {
                        helpCtrl.syncVue(false);
                        vueLayout.syncIfNeeded(ctx);
                    }
                    observeVideoChange();

                    const nw = nodeObj?.size?.[0] || widgetWidth || MIN_NODE_WIDTH;
                    const effWidth = !isVueMode() ? nw : widgetWidth;
                    state.lastDrawW = effWidth;
                    const nh = nodeObj?.size?.[1] || MIN_NODE_HEIGHT;
                    const availW = Math.max(100, effWidth - MARGIN * 2);

                    const actualH = isVueMode()
                        ? (this.computedHeight ?? _widgetHeight)
                        : nh - y - MARGIN;
                    const availH = Math.max(CUSTOM_WIDGET_MIN_H, actualH);

                    const tcStr = `${formatTimecode(state.playheadTime, state.fps)} [${state.currentFrame}f]`;
                    const resStr = `${state.videoWidth}x${state.videoHeight} @ ${state.fps.toFixed(1)}fps`;
                    const fullInfoStr = state.videoLoaded ? `${tcStr}  •  ${resStr}` : "";
                    const infoH = fullInfoStr ? 18 : 0;

                    const transportLayout = calcTransportLayout(availW, getVideoTransportBtns());
                    const transportH = transportLayout.totalH;
                    const timelineH = 110;
                    const monitorH = Math.max(
                        80,
                        availH -
                            timelineH -
                            (infoH > 0 ? infoH + 4 : 0) -
                            transportH -
                            12,
                    );

                    const monY = y + 4;
                    const timeY = monY + monitorH + 4;
                    let curPartY = timeY + timelineH + 4;
                    const infoY = curPartY;
                    if (infoH > 0) curPartY += infoH + 4;
                    const transY = curPartY;

                    drawMonitor(ctx, MARGIN, monY, availW, monitorH);
                    drawTimeline(ctx, MARGIN, timeY, availW, timelineH);
                    if (infoH > 0) {
                        drawInfoBar(ctx, MARGIN, infoY, availW, infoH, fullInfoStr);
                    }
                    state.transportBtns = drawTransportBar(
                        ctx,
                        MARGIN,
                        transY,
                        availW,
                        transportH,
                        transportLayout,
                        state.hoverBtn,
                        C,
                    );
                },

                mouse(event, pos, _node) {
                    const px =
                        isVueMode() && typeof event?.offsetX === "number"
                            ? event.offsetX
                            : pos[0];
                    const py =
                        isVueMode() && typeof event?.offsetY === "number"
                            ? event.offsetY
                            : pos[1];
                    if (!isVueMode() && isNodeCorner(px, py, _node || node, RESIZE_CORNER_SIZE)) {
                        return false;
                    }
                    const t = event?.type;

                    if (t === "pointerdown" || t === "mousedown") {
                        window.__referenceLoaderActiveNode = node.id;
                        if (handleMouseDown(event, [px, py])) {
                            if (isVueMode()) customWidget.triggerDraw?.();
                            return true;
                        }
                    } else if (t === "pointermove" || t === "mousemove") {
                        if (handleMouseMove(event, [px, py])) {
                            if (isVueMode()) customWidget.triggerDraw?.();
                            return true;
                        }
                    } else if (t === "pointerup" || t === "mouseup") {
                        if (handleMouseUp()) {
                            if (isVueMode()) customWidget.triggerDraw?.();
                            return true;
                        }
                    }
                    return false;
                },
            };

            const onKeyDown = (e) => {
                if (!isNodeKeyboardActive(node, state, app)) return;

                const key = e.key;
                const code = e.code;

                if (code === "Space" || key === " " || key === "Spacebar" || e.keyCode === 32) {
                    e.preventDefault();
                    e.stopPropagation();
                    e.stopImmediatePropagation();
                    togglePlay();
                } else if (
                    code === "ArrowLeft" ||
                    key === "ArrowLeft" ||
                    code === "BracketLeft" ||
                    key === "["
                ) {
                    e.preventDefault();
                    e.stopPropagation();
                    seekVideo((state.currentFrame - 1) / state.fps);
                } else if (
                    code === "ArrowRight" ||
                    key === "ArrowRight" ||
                    code === "BracketRight" ||
                    key === "]"
                ) {
                    e.preventDefault();
                    e.stopPropagation();
                    seekVideo((state.currentFrame + 1) / state.fps);
                } else if (key === "i" || key === "I" || code === "KeyI") {
                    e.preventDefault();
                    e.stopPropagation();
                    if (startFrameWidget) {
                        startFrameWidget.value = state.currentFrame;
                        node.setDirtyCanvas(true, true);
                    }
                } else if (key === "o" || key === "O" || code === "KeyO") {
                    e.preventDefault();
                    e.stopPropagation();
                    if (startFrameWidget && frameCountWidget) {
                        const inF = Number(startFrameWidget.value) || 0;
                        const outF = Math.max(inF + 1, state.currentFrame);
                        frameCountWidget.value = outF - inF;
                        node.setDirtyCanvas(true, true);
                    }
                } else if (key === "m" || key === "M" || code === "KeyM") {
                    e.preventDefault();
                    e.stopPropagation();
                    toggleMarkerAtCurrent(e.shiftKey);
                } else if (key === "u" || key === "U" || code === "KeyU") {
                    e.preventDefault();
                    e.stopPropagation();
                    state.isMuted = !state.isMuted;
                    state.videoEl.muted = state.isMuted;
                    node.setDirtyCanvas(true, true);
                } else if (key === "c" || key === "C" || code === "KeyC") {
                    e.preventDefault();
                    e.stopPropagation();
                    state.cropRect = null;
                    syncCrop();
                }
            };
            window.addEventListener("keydown", onKeyDown, { capture: true });

            const origOnMouseDown = node.onMouseDown;
            node.onMouseDown = function (e, localPos) {
                if (!localPos) return origOnMouseDown?.apply(this, arguments);
                if (isNodeCorner(localPos[0], localPos[1], node, RESIZE_CORNER_SIZE)) {
                    return origOnMouseDown?.apply(this, arguments);
                }
                if (helpCtrl.handleMouseDown(localPos)) return true;
                if (handleMouseDown(e, localPos)) return true;
                return origOnMouseDown?.apply(this, arguments);
            };

            const origOnMouseMove = node.onMouseMove;
            node.onMouseMove = function (e, localPos, graphCanvas) {
                if (!localPos) return origOnMouseMove?.apply(this, arguments);
                helpCtrl.handleMouseMove(localPos, graphCanvas);
                if (handleMouseMove(e, localPos)) return true;
                return origOnMouseMove?.apply(this, arguments);
            };

            const origOnMouseUp = node.onMouseUp;
            node.onMouseUp = function (_e, _localPos) {
                if (handleMouseUp()) return true;
                return origOnMouseUp?.apply(this, arguments);
            };

            const onGlobalPointerUp = () => {
                if (state.dragTarget) {
                    handleMouseUp();
                }
            };
            window.addEventListener("pointerup", onGlobalPointerUp);
            window.addEventListener("mouseup", onGlobalPointerUp);

            const origOnDrawForeground = node.onDrawForeground;
            node.onDrawForeground = function (ctx) {
                const ret = origOnDrawForeground?.apply(this, arguments);
                helpCtrl.drawCanvas(ctx);
                return ret;
            };

            const origOnRemoved = node.onRemoved;
            node.onRemoved = function () {
                timers.clearAll();
                cancelAnimLoop();
                vueLayout.dispose();
                helpCtrl.dispose();
                window.removeEventListener("keydown", onKeyDown, { capture: true });
                window.removeEventListener("pointerup", onGlobalPointerUp);
                window.removeEventListener("mouseup", onGlobalPointerUp);
                state.thumbSeq++;
                state.isGeneratingThumbs = false;
                state.isPlaying = false;
                state.audioBuffer = null;
                state.waveformPeaks = null;
                if (state.videoEl) {
                    try {
                        state.videoEl.pause();
                        state.videoEl.removeAttribute("src");
                        state.videoEl.load();
                    } catch {}
                }
                return origOnRemoved?.apply(this, arguments);
            };

            installWidgetDescriptors(customWidget, {
                node,
                minHeight: CUSTOM_WIDGET_MIN_H,
                resizeCornerSize: RESIZE_CORNER_SIZE,
                isVueModeFn: isVueMode,
            });
            enforceNodeMinSize(node, MIN_NODE_WIDTH, MIN_NODE_HEIGHT);
            installVueDirtyBridge(node, () => customWidgetRef, isVueMode);

            customWidgetRef = node.addCustomWidget(customWidget);

            if (!node.size || node.size[0] < MIN_NODE_WIDTH || node.size[1] < MIN_NODE_HEIGHT) {
                node.size = [MIN_NODE_WIDTH, MIN_NODE_HEIGHT];
            }
            node.setSize?.(node.computeSize());

            return result;
        };
    },
    nodeCreated(node) {
        if (node?.type === "LoadVideoCrop" || node?.comfyClass === "LoadVideoCrop") {
            applyInitialNodeSize(node, MIN_NODE_WIDTH, MIN_NODE_HEIGHT);
        }
    },
});
