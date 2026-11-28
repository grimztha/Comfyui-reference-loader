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
const HANDLE_RADIUS = 7;
const WIDGET_HEIGHT = 160;
const HEADER_H = 22;
const MIN_NODE_WIDTH = 380;
const MIN_NODE_HEIGHT = 340;
const RESIZE_CORNER_SIZE = 20;

const AUDIO_HELP_CONFIG = {
    title: "AUDIO LOADER & CROP SHORTCUTS",
    buttonTitle: "View Audio Loader & Crop Guide",
    width: 330,
    height: 224,
    shortcuts: [
        { key: "Space", desc: "Play / Pause audio playback" },
        { key: "← / →  or  [ / ]", desc: "Step backward / forward 1.0s" },
        { key: "I", desc: "Set start crop time" },
        { key: "O", desc: "Set end crop time" },
    ],
    mouseControls: [
        "Drag cyan pins to adjust Start/End crop points",
        "Drag between handles to slide crop window • Click outside to reset",
    ],
};

function formatTimecode(seconds) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
        return "00:00.0";
    }
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    const wholeSecs = Math.floor(secs);
    const tenths = Math.floor((secs - wholeSecs) * 10);
    const mm = mins < 10 ? `0${mins}` : `${mins}`;
    const ss = wholeSecs < 10 ? `0${wholeSecs}` : `${wholeSecs}`;
    return `${mm}:${ss}.${tenths}`;
}

function formatDurationSec(seconds) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
        return "0.00s";
    }
    return `${seconds.toFixed(2)}s`;
}

app.registerExtension({
    name: "reference_loader.load_audio_crop",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== "LoadAudioCrop") return;

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const result = onNodeCreated?.apply(this, arguments);
            const node = this;
            node.resizable = true;

            const timers = createTimerTracker();

            function hideAudioUIWidget() {
                const audioUIWidget = node.widgets?.find((w) => w.name === "audioUI");
                if (audioUIWidget) {
                    audioUIWidget.hidden = true;
                    audioUIWidget.options = audioUIWidget.options || {};
                    audioUIWidget.options.hidden = true;
                    if (audioUIWidget.element) {
                        audioUIWidget.element.style.display = "none";
                        if (
                            audioUIWidget.element.parentElement &&
                            audioUIWidget.element.parentElement !== node.element
                        ) {
                            audioUIWidget.element.parentElement.style.display = "none";
                        }
                    }
                    audioUIWidget.computeSize = () => [0, -4];
                }
            }

            const audioWidget = node.widgets?.find((w) => w.name === "audio");
            const startWidget = node.widgets?.find((w) => w.name === "start_time");
            const endWidget = node.widgets?.find((w) => w.name === "end_time");

            hideAudioUIWidget();

            const state = {
                audioBuffer: null,
                peaks: null,
                duration: 0,
                loading: false,
                error: null,
                isPlaying: false,
                isLooping: true,
                sourceNode: null,
                playbackStartCtxTime: 0,
                playbackOffsetSec: 0,
                seekerCurrentTime: 0,
                animId: null,
                drag: null,
                seekerBox: null,
                loadedUrl: null,
                loadingUrl: null,
                hoverBtn: null,
                transportBtns: [],
                lastDrawW: null,
                helpHovered: false,
                helpBadgeHovered: false,
                helpOpen: false,
                closeHovered: false,
            };

            function getCropTimes() {
                const total = state.duration || 0;
                let s = Math.max(0, Math.round(Number(startWidget?.value) || 0));
                let e = Math.round(Number(endWidget?.value) || 0);
                if (total > 0) {
                    if (e <= 0 || e > total) e = total;
                    if (s > e) s = 0;
                }
                const isCropped =
                    s > 0 || (total > 0 && e > 0 && Math.abs(e - total) >= 0.5);
                return { start: s, end: e, isCropped };
            }

            function setCropTimes(start, end) {
                const total = state.duration || 0;
                let s = Math.max(0, Math.min(total, Math.round(start)));
                let e = Math.max(0, Math.min(total, Math.round(end)));
                if (s > e) {
                    const tmp = s;
                    s = e;
                    e = tmp;
                }
                if (
                    s <= 0 &&
                    (total <= 0 ||
                        e <= 0 ||
                        (total > 0 && Math.abs(e - Math.round(total)) <= 0))
                ) {
                    s = 0;
                    e = 0;
                }
                if (startWidget) startWidget.value = s;
                if (endWidget) endWidget.value = e;
                node.setDirtyCanvas(true, true);
            }

            function stopAudio(resetSeeker = false) {
                if (state.sourceNode) {
                    try {
                        state.sourceNode.onended = null;
                        state.sourceNode.stop();
                        state.sourceNode.disconnect();
                    } catch {}
                    state.sourceNode = null;
                }
                state.isPlaying = false;
                if (state.animId) {
                    cancelAnimationFrame(state.animId);
                    state.animId = null;
                }
                if (resetSeeker) {
                    const { start } = getCropTimes();
                    state.seekerCurrentTime = start;
                }
                node.setDirtyCanvas(true, true);
            }

            function playAudio() {
                if (!state.audioBuffer) return;
                stopAudio(false);

                const ctx = getAudioContext();
                if (!ctx) return;

                const totalDur = state.duration || 0;
                const { start, end, isCropped } = getCropTimes();
                const sectionStart = isCropped ? start : 0;
                const sectionEnd = isCropped ? end : totalDur;

                let playStart = state.seekerCurrentTime;
                if (playStart < sectionStart || playStart >= sectionEnd - 0.05) {
                    playStart = sectionStart;
                }
                const playDuration = Math.max(0.05, sectionEnd - playStart);

                const source = ctx.createBufferSource();
                source.buffer = state.audioBuffer;
                source.connect(ctx.destination);

                state.sourceNode = source;
                state.isPlaying = true;
                state.playbackStartCtxTime = ctx.currentTime;
                state.playbackOffsetSec = playStart;
                state.seekerCurrentTime = playStart;

                source.onended = () => {
                    if (state.sourceNode === source) {
                        state.sourceNode = null;
                        if (state.animId) {
                            cancelAnimationFrame(state.animId);
                            state.animId = null;
                        }
                        if (state.isLooping && state.isPlaying) {
                            state.seekerCurrentTime = sectionStart;
                            playAudio();
                        } else {
                            state.isPlaying = false;
                            state.seekerCurrentTime = sectionStart;
                            node.setDirtyCanvas(true, true);
                        }
                    }
                };

                source.start(0, playStart, playDuration);

                function loop() {
                    const activeCtx = getAudioContext();
                    if (state.isPlaying && activeCtx) {
                        if (
                            !node.graph ||
                            (typeof app !== "undefined" &&
                                app.graph &&
                                node.graph !== app.graph)
                        ) {
                            stopAudio(false);
                            return;
                        }
                        const elapsed = activeCtx.currentTime - state.playbackStartCtxTime;
                        state.seekerCurrentTime = Math.min(
                            sectionEnd,
                            state.playbackOffsetSec + elapsed,
                        );
                        node.setDirtyCanvas(true, true);
                        if (state.isPlaying) {
                            state.animId = requestAnimationFrame(loop);
                        }
                    }
                }
                state.animId = requestAnimationFrame(loop);
            }

            let loadSeq = 0;
            async function loadAudioFile(forceRefresh = false) {
                const built = buildSafeViewUrl(audioWidget?.value, api, { forceRefresh });
                if (built.empty) {
                    stopAudio(true);
                    state.audioBuffer = null;
                    state.peaks = null;
                    state.duration = 0;
                    state.loading = false;
                    state.error = null;
                    state.loadedUrl = null;
                    state.loadingUrl = null;
                    state.seekerCurrentTime = 0;
                    node.setDirtyCanvas(true, true);
                    return;
                }

                if (built.unsafe) {
                    stopAudio(true);
                    console.error(
                        "[reference-loader] unsafe /view path, skipping:",
                        built.info?.filename,
                        built.info?.subfolder,
                    );
                    state.audioBuffer = null;
                    state.peaks = null;
                    state.duration = 0;
                    state.loading = false;
                    state.error = "Unsafe file path";
                    state.loadedUrl = null;
                    state.loadingUrl = null;
                    node.setDirtyCanvas(true, true);
                    return;
                }

                const { baseUrl, url } = built;

                if (!forceRefresh && state.audioBuffer && state.loadedUrl === baseUrl) {
                    const { start } = getCropTimes();
                    if (state.seekerCurrentTime < start) {
                        state.seekerCurrentTime = start;
                    }
                    node.setDirtyCanvas(true, true);
                    return;
                }

                if (!forceRefresh && state.loading && state.loadingUrl === baseUrl) {
                    return;
                }

                stopAudio(false);
                const seq = ++loadSeq;
                state.loading = true;
                state.loadingUrl = baseUrl;
                state.loadedUrl = null;
                state.error = null;
                node.setDirtyCanvas(true, true);

                try {
                    const arrayBuffer = await fetchBoundedArrayBuffer(url, {
                        maxBytes: WAVEFORM_MAX_FILE_BYTES,
                    });
                    if (seq !== loadSeq) return;

                    const ctx = getAudioContext();
                    if (!ctx) throw new Error("Web Audio API not supported");

                    const decoded = await decodeAudioDataSafe(ctx, arrayBuffer);
                    if (seq !== loadSeq) return;

                    state.audioBuffer = decoded;
                    state.duration = decoded.duration || 0;
                    state.peaks = computePeaks(decoded, 200);
                    state.loadedUrl = baseUrl;
                    state.loadingUrl = null;
                    state.loading = false;
                    state.error = null;
                    const startVal = Number(startWidget?.value) || 0;
                    state.seekerCurrentTime = Math.max(0, Math.min(state.duration, startVal));
                    if (!isVueMode() && !node._was_configured) {
                        const computed = node.computeSize();
                        node.setSize?.([
                            Math.max(node.size?.[0] || 0, computed[0], MIN_NODE_WIDTH),
                            Math.max(node.size?.[1] || 0, computed[1], MIN_NODE_HEIGHT),
                        ]);
                    }
                    node.setDirtyCanvas(true, true);
                } catch (err) {
                    if (seq !== loadSeq) return;
                    console.warn(
                        "[reference-loader] LoadAudioCrop: could not decode audio:",
                        err,
                    );
                    state.audioBuffer = null;
                    state.peaks = null;
                    state.duration = 0;
                    state.loadedUrl = null;
                    state.loadingUrl = null;
                    state.loading = false;
                    state.error =
                        err?.message && err.message.includes("MB limit")
                            ? err.message
                            : "Could not decode audio";
                    state.seekerCurrentTime = 0;
                    node.setDirtyCanvas(true, true);
                }
            }

            let lastAudioVal = audioWidget?.value;

            function observeAudioChange() {
                hideAudioUIWidget();
                const cur = audioWidget?.value;
                if (cur) {
                    if (
                        cur !== lastAudioVal ||
                        (!state.audioBuffer && !state.loading && !state.error)
                    ) {
                        lastAudioVal = cur;
                        loadAudioFile();
                    }
                }
            }

            node.onDrawBackground = function (_ctx) {
                observeAudioChange();
            };

            if (audioWidget) {
                let internalVal = audioWidget.value;
                const valProp = Object.getOwnPropertyDescriptor(audioWidget, "value");
                if (!valProp || valProp.configurable !== false) {
                    try {
                        Object.defineProperty(audioWidget, "value", {
                            get() {
                                return valProp && valProp.get
                                    ? valProp.get.call(audioWidget)
                                    : internalVal;
                            },
                            set(v) {
                                if (valProp && valProp.set) {
                                    valProp.set.call(audioWidget, v);
                                } else {
                                    internalVal = v;
                                }
                                if (
                                    Array.isArray(audioWidget.options?.values) &&
                                    !audioWidget.options.values.includes(v)
                                ) {
                                    audioWidget.options.values.push(v);
                                }
                                if (v !== lastAudioVal) {
                                    lastAudioVal = v;
                                    loadAudioFile();
                                }
                            },
                            configurable: true,
                            enumerable: true,
                        });
                    } catch {}
                }

                const origCb = audioWidget.callback;
                audioWidget.callback = function (v) {
                    const cur = v !== undefined ? v : audioWidget.value;
                    if (cur !== lastAudioVal) {
                        lastAudioVal = cur;
                        loadAudioFile();
                    }
                    origCb?.apply(this, arguments);
                };
            }

            if (audioWidget?.value) {
                lastAudioVal = audioWidget.value;
                loadAudioFile();
            }

            const origOnConfigure = node.onConfigure;
            node.onConfigure = function (info) {
                node._was_configured = true;
                const ret = origOnConfigure?.apply(this, arguments);
                applyInitialNodeSize(node, MIN_NODE_WIDTH, MIN_NODE_HEIGHT);

                hideAudioUIWidget();
                timers.requestAnimationFrameSafe(hideAudioUIWidget);

                node.onDrawBackground = function (_ctx) {
                    observeAudioChange();
                };

                const savedVal = audioWidget?.value || info?.widgets_values?.[0];
                if (savedVal) {
                    if (
                        Array.isArray(audioWidget?.options?.values) &&
                        !audioWidget.options.values.includes(savedVal)
                    ) {
                        audioWidget.options.values.push(savedVal);
                    }
                    lastAudioVal = savedVal;
                    if (audioWidget && audioWidget.value !== savedVal) {
                        audioWidget.value = savedVal;
                    }
                    loadAudioFile(false);
                }

                if (startWidget) {
                    state.seekerCurrentTime = Math.max(0, Number(startWidget.value) || 0);
                }
                return ret;
            };

            const origOnGraphConfigured = node.onGraphConfigured;
            node.onGraphConfigured = function () {
                const ret = origOnGraphConfigured?.apply(this, arguments);
                observeAudioChange();
                return ret;
            };

            function getAudioTransportBtns() {
                return [
                    { id: "stepBack", label: "⏮", tip: "Step -1s", w: 26 },
                    {
                        id: "play",
                        label: state.isPlaying ? "⏸" : "▶",
                        tip: "Play / Pause (Space)",
                        active: state.isPlaying,
                        w: 26,
                    },
                    { id: "stop", label: "■", tip: "Stop", w: 26 },
                    { id: "stepFwd", label: "⏭", tip: "Step +1s", w: 26 },
                    { id: "setIn", label: "[ In", tip: "Set In-point (I)", w: 38 },
                    { id: "setOut", label: "Out ]", tip: "Set Out-point (O)", w: 38 },
                    {
                        id: "loop",
                        label: "🔁",
                        tip: "Loop Playback",
                        active: state.isLooping,
                        w: 26,
                    },
                    { id: "reset", label: "✕ Full", tip: "Reset to Full Track", w: 46 },
                ];
            }

            const vueLayout = createVueLayoutSynchronizer({ node, isVueModeFn: isVueMode });
            let waveformWidgetRef = null;
            const helpCtrl = createHelpController({
                node,
                state,
                config: AUDIO_HELP_CONFIG,
                isVueMode,
                getApp: () => app,
                getWidgetElement: () => waveformWidgetRef?.element,
            });

            const waveformWidget = {
                name: "audio_seeker_player",
                type: "reference_loader_audioseeker",
                value: "",
                serialize: false,
                options: { serialize: false },

                computeSize: function (width) {
                    const w = width || MIN_NODE_WIDTH;
                    const transW = Math.max(20, w - MARGIN * 2 - 12);
                    const transportLayout = calcTransportLayout(transW, getAudioTransportBtns());
                    const infoH = state.duration > 0 ? 18 : 0;
                    const h =
                        HEADER_H +
                        6 +
                        36 +
                        (infoH > 0 ? infoH + 4 : 0) +
                        transportLayout.totalH +
                        24;
                    return [w, Math.max(WIDGET_HEIGHT, h)];
                },

                computeLayoutSize: function (_n) {
                    if (isVueMode()) {
                        const w = state.lastDrawW || (_n?.size?.[0] ?? MIN_NODE_WIDTH);
                        const transW = Math.max(20, w - MARGIN * 2 - 12);
                        const transportLayout = calcTransportLayout(transW, getAudioTransportBtns());
                        const infoH = state.duration > 0 ? 18 : 0;
                        const h =
                            HEADER_H +
                            6 +
                            36 +
                            (infoH > 0 ? infoH + 4 : 0) +
                            transportLayout.totalH +
                            24;
                        return { minHeight: h, maxHeight: h, minWidth: 0 };
                    }
                    return {
                        minHeight: WIDGET_HEIGHT,
                        maxHeight: 1000,
                        minWidth: MIN_NODE_WIDTH,
                    };
                },

                draw: function (ctx, _node, widgetWidth, y, H, lowQuality) {
                    if (isVueMode()) {
                        helpCtrl.syncVue(false);
                        vueLayout.syncIfNeeded(ctx);
                    }
                    observeAudioChange();

                    const nh = _node?.size?.[1] || 0;
                    const effWidth = !isVueMode()
                        ? _node?.size?.[0] || widgetWidth || MIN_NODE_WIDTH
                        : widgetWidth;
                    state.lastDrawW = effWidth;
                    const w = Math.max(20, effWidth - MARGIN * 2);
                    const x = MARGIN;
                    const actualH = isVueMode()
                        ? (this.computedHeight ?? H)
                        : Math.max(WIDGET_HEIGHT, nh - y - MARGIN);
                    const h = Math.max(130, actualH - 6);

                    ctx.save();

                    drawRoundRect(ctx, x, y, w, h, 6);
                    ctx.fillStyle = C.bg;
                    ctx.fill();
                    ctx.strokeStyle = C.border;
                    ctx.lineWidth = 1;
                    ctx.stroke();

                    const headerH = HEADER_H;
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
                    ctx.fillText("AUDIO WAVEFORM TRACK", x + 8, y + 15);

                    const totalDur = state.duration || 0;
                    const currSeekerTime = Math.max(
                        0,
                        Math.min(totalDur, state.seekerCurrentTime),
                    );
                    const timeStr =
                        totalDur > 0
                            ? `${formatTimecode(currSeekerTime)} / ${formatTimecode(totalDur)} (${formatDurationSec(totalDur)})`
                            : "";
                    const { start, end, isCropped } = getCropTimes();
                    const cropDur = isCropped
                        ? Math.max(0, Math.round(end - start))
                        : Math.round(totalDur);
                    const rangeStr = isCropped ? `Range: ${start}s..${end}s (${cropDur}s)` : "";
                    const fullInfoStr =
                        totalDur > 0
                            ? isCropped
                                ? `${timeStr}  •  ${rangeStr}`
                                : timeStr
                            : "";
                    const infoH = fullInfoStr ? 18 : 0;

                    const transW = Math.max(20, w - 12);
                    const transportLayout = calcTransportLayout(transW, getAudioTransportBtns());
                    const transportH = transportLayout.totalH;

                    const seekerX = x + 6;
                    const seekerY = y + headerH + 6;
                    const seekerW = Math.max(10, w - 12);
                    const seekerH = Math.max(
                        36,
                        h - headerH - (infoH > 0 ? infoH + 4 : 0) - transportH - 18,
                    );
                    state.seekerBox = {
                        bx: seekerX,
                        by: seekerY,
                        bw: seekerW,
                        bh: seekerH,
                    };

                    ctx.fillStyle = "#11141a";
                    drawRoundRect(ctx, seekerX, seekerY, seekerW, seekerH, 4);
                    ctx.fill();
                    ctx.strokeStyle = C.border;
                    ctx.stroke();

                    if (state.loading) {
                        ctx.fillStyle = C.textDim;
                        ctx.font = "11px sans-serif";
                        ctx.textAlign = "center";
                        ctx.textBaseline = "middle";
                        ctx.fillText(
                            "Loading audio waveform...",
                            seekerX + seekerW / 2,
                            seekerY + seekerH / 2,
                        );
                    } else if (state.error || !state.peaks || state.duration <= 0) {
                        ctx.fillStyle = state.error ? "#f87171" : C.textDim;
                        ctx.font = "11px sans-serif";
                        ctx.textAlign = "center";
                        ctx.textBaseline = "middle";
                        ctx.fillText(
                            state.error ||
                                "No audio loaded (select or upload an audio file)",
                            seekerX + seekerW / 2,
                            seekerY + seekerH / 2,
                        );
                    } else {
                        const normStart = totalDur > 0 ? start / totalDur : 0;
                        const normEnd = totalDur > 0 ? end / totalDur : 1;
                        const cropPxStart = seekerX + normStart * seekerW;
                        const cropPxEnd = seekerX + normEnd * seekerW;

                        if (state.peaks && state.peaks.length > 0 && !lowQuality) {
                            ctx.save();
                            drawRoundRect(ctx, seekerX, seekerY, seekerW, seekerH, 4);
                            ctx.clip();

                            const peaks = state.peaks;
                            const numBars = peaks.length;
                            const step = seekerW / numBars;
                            const barWidth = Math.max(1, step - 0.5);
                            const centerY = seekerY + seekerH / 2;

                            for (let i = 0; i < numBars; i++) {
                                const bx = seekerX + i * step;
                                const amp = peaks[i];
                                const barH = Math.max(2, amp * Math.max(4, seekerH - 8));
                                const inCrop =
                                    !isCropped ||
                                    (bx + barWidth >= cropPxStart && bx <= cropPxEnd);

                                ctx.fillStyle = inCrop ? C.waveBody : C.waveDim;
                                drawRoundRect(
                                    ctx,
                                    bx,
                                    centerY - barH / 2,
                                    barWidth,
                                    barH,
                                    1,
                                );
                                ctx.fill();
                            }
                            ctx.restore();
                        }

                        if (isCropped && !lowQuality) {
                            ctx.save();
                            drawRoundRect(ctx, seekerX, seekerY, seekerW, seekerH, 4);
                            ctx.clip();
                            if (cropPxStart > seekerX) {
                                ctx.fillStyle = C.inOutShade;
                                ctx.fillRect(seekerX, seekerY, cropPxStart - seekerX, seekerH);
                            }
                            if (cropPxEnd < seekerX + seekerW) {
                                ctx.fillStyle = C.inOutShade;
                                ctx.fillRect(
                                    cropPxEnd,
                                    seekerY,
                                    seekerX + seekerW - cropPxEnd,
                                    seekerH,
                                );
                            }
                            ctx.restore();

                            ctx.strokeStyle = C.inOutHandle;
                            ctx.lineWidth = 1.5;
                            ctx.beginPath();
                            ctx.moveTo(cropPxStart, seekerY);
                            ctx.lineTo(cropPxStart, seekerY + seekerH);
                            ctx.moveTo(cropPxEnd, seekerY);
                            ctx.lineTo(cropPxEnd, seekerY + seekerH);
                            ctx.stroke();

                            const drawPin = (hx) => {
                                ctx.fillStyle = C.inOutHandle;
                                ctx.beginPath();
                                ctx.arc(hx, seekerY + seekerH / 2, HANDLE_RADIUS, 0, Math.PI * 2);
                                ctx.fill();
                                ctx.strokeStyle = "#ffffff";
                                ctx.lineWidth = 1.5;
                                ctx.stroke();

                                ctx.fillStyle = "#0f172a";
                                ctx.beginPath();
                                ctx.arc(hx, seekerY + seekerH / 2, 2.5, 0, Math.PI * 2);
                                ctx.fill();
                            };
                            drawPin(cropPxStart);
                            drawPin(cropPxEnd);
                        }

                        const playheadPx = seekerX + (currSeekerTime / totalDur) * seekerW;
                        ctx.fillStyle = C.playhead;
                        ctx.beginPath();
                        ctx.moveTo(playheadPx - 5, seekerY);
                        ctx.lineTo(playheadPx + 5, seekerY);
                        ctx.lineTo(playheadPx, seekerY + 6);
                        ctx.closePath();
                        ctx.fill();

                        ctx.strokeStyle = C.playhead;
                        ctx.lineWidth = 1.5;
                        ctx.beginPath();
                        ctx.moveTo(playheadPx, seekerY + 5);
                        ctx.lineTo(playheadPx, seekerY + seekerH);
                        ctx.stroke();
                    }

                    const infoX = x + 6;
                    const infoY = seekerY + seekerH + 4;
                    if (infoH > 0) {
                        drawRoundRect(ctx, infoX, infoY, transW, infoH, 3);
                        ctx.fillStyle = "rgba(21, 24, 30, 0.75)";
                        ctx.fill();
                        ctx.strokeStyle = "rgba(255, 255, 255, 0.05)";
                        ctx.lineWidth = 1;
                        ctx.stroke();

                        ctx.font = "10px monospace";
                        ctx.textAlign = "right";
                        ctx.textBaseline = "middle";
                        ctx.fillStyle = C.accent;
                        ctx.fillText(fullInfoStr, infoX + transW - 8, infoY + infoH / 2);
                    }

                    const transX = x + 6;
                    const transY = y + h - transportH - 6;
                    state.transportBtns = drawTransportBar(
                        ctx,
                        transX,
                        transY,
                        transW,
                        transportH,
                        transportLayout,
                        state.hoverBtn,
                        C,
                    );

                    ctx.restore();
                },

                mouse: function (event, pos, _node) {
                    if (!state.seekerBox) return false;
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
                    const t = event.type;
                    const { bx, by, bw, bh } = state.seekerBox;

                    // Allow click-to-retry when in error state even if audioBuffer is null
                    if (
                        (t === "pointerdown" || t === "mousedown") &&
                        state.error &&
                        px >= bx &&
                        px <= bx + bw &&
                        py >= by &&
                        py <= by + bh
                    ) {
                        loadAudioFile(true);
                        return true;
                    }

                    if (!state.audioBuffer || state.duration <= 0) return false;

                    const totalDur = state.duration;
                    const clampX = (v) => Math.max(bx, Math.min(bx + bw, v));
                    const pxToTime = (xCoord) =>
                        Math.max(0, Math.min(1, (xCoord - bx) / bw)) * totalDur;

                    const { start, end, isCropped } = getCropTimes();
                    const normStart = totalDur > 0 ? start / totalDur : 0;
                    const normEnd = totalDur > 0 ? end / totalDur : 1;
                    const cropPxStart = bx + normStart * bw;
                    const cropPxEnd = bx + normEnd * bw;
                    const handleHitRadius = HANDLE_RADIUS + 4;

                    if (t === "pointerdown" || t === "mousedown") {
                        window.__referenceLoaderActiveNode = node.id;
                        node.is_selected = true;
                        if (typeof app !== "undefined" && app.canvas) {
                            app.canvas.selectNode?.(node);
                            app.canvas.current_node = node;
                        }

                        const hitBtn = hitTestButtons(px, py, state.transportBtns);
                        if (hitBtn) {
                            if (hitBtn.id === "play") {
                                if (state.isPlaying) stopAudio(false);
                                else playAudio();
                            } else if (hitBtn.id === "stop") {
                                stopAudio(true);
                            } else if (hitBtn.id === "stepBack") {
                                state.seekerCurrentTime = Math.max(0, state.seekerCurrentTime - 1.0);
                                if (state.isPlaying) playAudio();
                            } else if (hitBtn.id === "stepFwd") {
                                state.seekerCurrentTime = Math.min(
                                    totalDur,
                                    state.seekerCurrentTime + 1.0,
                                );
                                if (state.isPlaying) playAudio();
                            } else if (hitBtn.id === "setIn") {
                                const cur = Math.round(state.seekerCurrentTime);
                                const curEnd = Math.round(end > 0 ? end : totalDur);
                                setCropTimes(cur, Math.max(cur + 1, curEnd));
                                if (state.isPlaying) playAudio();
                            } else if (hitBtn.id === "setOut") {
                                const cur = Math.round(state.seekerCurrentTime);
                                const curStart = Math.round(start);
                                setCropTimes(Math.min(curStart, Math.max(0, cur - 1)), cur);
                                if (state.isPlaying) playAudio();
                            } else if (hitBtn.id === "loop") {
                                state.isLooping = !state.isLooping;
                            } else if (hitBtn.id === "reset") {
                                setCropTimes(0, 0);
                                state.seekerCurrentTime = 0;
                                if (state.isPlaying) playAudio();
                            }
                            node.setDirtyCanvas(true, true);
                            return true;
                        }

                        if (px >= bx && px <= bx + bw && py >= by && py <= by + bh) {
                            if (isCropped && Math.abs(px - cropPxStart) <= handleHitRadius) {
                                state.drag = { mode: "start", startX: px, otherVal: end };
                            } else if (isCropped && Math.abs(px - cropPxEnd) <= handleHitRadius) {
                                state.drag = { mode: "end", startX: px, otherVal: start };
                            } else if (
                                isCropped &&
                                px > cropPxStart + handleHitRadius &&
                                px < cropPxEnd - handleHitRadius
                            ) {
                                state.drag = {
                                    mode: "move",
                                    startX: px,
                                    origStart: start,
                                    origEnd: end,
                                    moved: false,
                                };
                            } else {
                                state.seekerCurrentTime = pxToTime(px);
                                if (state.isPlaying) playAudio();
                                state.drag = { mode: "seeker", startX: px };
                                node.setDirtyCanvas(true, true);
                            }
                            return true;
                        }
                    }

                    if (t === "pointermove" || t === "mousemove") {
                        const hovered = hitTestButtons(px, py, state.transportBtns)?.id || null;
                        if (hovered !== state.hoverBtn) {
                            state.hoverBtn = hovered;
                            node.setDirtyCanvas(true, true);
                        }
                    }

                    const drag = state.drag;
                    if (drag) {
                        if (t === "pointermove" || t === "mousemove") {
                            if (event && typeof event.buttons === "number" && event.buttons === 0) {
                                state.drag = null;
                                node.setDirtyCanvas(true, true);
                                return true;
                            }

                            if (drag.mode === "seeker") {
                                state.seekerCurrentTime = pxToTime(clampX(px));
                                node.setDirtyCanvas(true, true);
                            } else if (drag.mode === "start") {
                                const newTime = Math.round(pxToTime(clampX(px)));
                                const other = Math.round(drag.otherVal);
                                setCropTimes(Math.min(newTime, Math.max(0, other - 1)), other);
                            } else if (drag.mode === "end") {
                                const newTime = Math.round(pxToTime(clampX(px)));
                                const other = Math.round(drag.otherVal);
                                setCropTimes(other, Math.max(newTime, other + 1));
                            } else if (drag.mode === "move") {
                                if (!drag.moved && Math.abs(px - drag.startX) > 4) {
                                    drag.moved = true;
                                }
                                if (drag.moved) {
                                    const deltaSec = Math.round(
                                        ((px - drag.startX) / bw) * totalDur,
                                    );
                                    const origS = Math.round(drag.origStart);
                                    const origE = Math.round(drag.origEnd);
                                    const winLen = Math.max(1, origE - origS);
                                    let newS = origS + deltaSec;
                                    let newE = origE + deltaSec;
                                    if (newS < 0) {
                                        newS = 0;
                                        newE = winLen;
                                    }
                                    if (newE > totalDur) {
                                        newE = Math.round(totalDur);
                                        newS = Math.max(0, newE - winLen);
                                    }
                                    setCropTimes(newS, newE);
                                }
                            }
                            return true;
                        }

                        if (t === "pointerup" || t === "mouseup") {
                            if (drag.mode === "move" && !drag.moved) {
                                state.seekerCurrentTime = pxToTime(drag.startX);
                                if (state.isPlaying) playAudio();
                            }
                            state.drag = null;
                            node.setDirtyCanvas(true, true);
                            return true;
                        }
                    }

                    return false;
                },
            };

            const onGlobalPointerUp = () => {
                if (state.drag) {
                    state.drag = null;
                    node.setDirtyCanvas(true, true);
                }
            };
            window.addEventListener("pointerup", onGlobalPointerUp);
            window.addEventListener("mouseup", onGlobalPointerUp);

            const origOnMouseDown = node.onMouseDown;
            node.onMouseDown = function (_e, localPos) {
                if (helpCtrl.handleMouseDown(localPos)) return true;
                return origOnMouseDown?.apply(this, arguments);
            };

            const origOnMouseMove = node.onMouseMove;
            node.onMouseMove = function (e, localPos, graphCanvas) {
                const isMouseDown = e && typeof e.buttons === "number" ? e.buttons > 0 : true;
                if (state.drag && !isMouseDown) {
                    state.drag = null;
                    node.setDirtyCanvas(true, true);
                }
                helpCtrl.handleMouseMove(localPos, graphCanvas);
                return origOnMouseMove?.apply(this, arguments);
            };

            const origOnDrawForeground = node.onDrawForeground;
            node.onDrawForeground = function (ctx) {
                const ret = origOnDrawForeground?.apply(this, arguments);
                helpCtrl.drawCanvas(ctx);
                return ret;
            };

            const onKeyDown = (e) => {
                if (!isNodeKeyboardActive(node, state, app)) return;

                const key = e.key;
                const code = e.code;

                if (code === "Space" || key === " " || key === "Spacebar" || e.keyCode === 32) {
                    e.preventDefault();
                    e.stopPropagation();
                    e.stopImmediatePropagation();
                    if (state.isPlaying) stopAudio(false);
                    else playAudio();
                } else if (
                    code === "ArrowLeft" ||
                    key === "ArrowLeft" ||
                    code === "BracketLeft" ||
                    key === "["
                ) {
                    e.preventDefault();
                    e.stopPropagation();
                    state.seekerCurrentTime = Math.max(0, state.seekerCurrentTime - 1.0);
                    if (state.isPlaying) playAudio();
                    node.setDirtyCanvas(true, true);
                } else if (
                    code === "ArrowRight" ||
                    key === "ArrowRight" ||
                    code === "BracketRight" ||
                    key === "]"
                ) {
                    e.preventDefault();
                    e.stopPropagation();
                    state.seekerCurrentTime = Math.min(
                        state.duration || 0,
                        state.seekerCurrentTime + 1.0,
                    );
                    if (state.isPlaying) playAudio();
                    node.setDirtyCanvas(true, true);
                } else if (key === "i" || key === "I" || code === "KeyI") {
                    e.preventDefault();
                    e.stopPropagation();
                    const { end } = getCropTimes();
                    const cur = Math.round(state.seekerCurrentTime);
                    const curEnd = Math.round(end > 0 ? end : state.duration || 0);
                    setCropTimes(cur, Math.max(cur + 1, curEnd));
                } else if (key === "o" || key === "O" || code === "KeyO") {
                    e.preventDefault();
                    e.stopPropagation();
                    const { start } = getCropTimes();
                    const cur = Math.round(state.seekerCurrentTime);
                    setCropTimes(Math.min(start, Math.max(0, cur - 1)), cur);
                }
            };
            window.addEventListener("keydown", onKeyDown, { capture: true });

            const origOnRemoved = node.onRemoved;
            node.onRemoved = function () {
                timers.clearAll();
                vueLayout.dispose();
                helpCtrl.dispose();
                window.removeEventListener("keydown", onKeyDown, { capture: true });
                window.removeEventListener("pointerup", onGlobalPointerUp);
                window.removeEventListener("mouseup", onGlobalPointerUp);
                stopAudio(false);
                state.audioBuffer = null;
                state.peaks = null;
                return origOnRemoved?.apply(this, arguments);
            };

            installWidgetDescriptors(waveformWidget, {
                node,
                minHeight: WIDGET_HEIGHT,
                resizeCornerSize: RESIZE_CORNER_SIZE,
                isVueModeFn: isVueMode,
            });
            installVueDirtyBridge(node, () => waveformWidgetRef, isVueMode);
            enforceNodeMinSize(node, MIN_NODE_WIDTH, MIN_NODE_HEIGHT);

            waveformWidgetRef = node.addCustomWidget(waveformWidget);

            if (!node.size || node.size[0] < MIN_NODE_WIDTH || node.size[1] < MIN_NODE_HEIGHT) {
                node.size = [MIN_NODE_WIDTH, MIN_NODE_HEIGHT];
            }
            node.setSize?.(node.computeSize());

            return result;
        };
    },
    nodeCreated(node) {
        if (node?.type === "LoadAudioCrop" || node?.comfyClass === "LoadAudioCrop") {
            applyInitialNodeSize(node, MIN_NODE_WIDTH, MIN_NODE_HEIGHT);
        }
    },
});
