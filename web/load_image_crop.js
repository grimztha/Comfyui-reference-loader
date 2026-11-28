import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { buildSafeViewUrl, parseMediaValue } from "./lib/view_url.js";
import { isNodeCorner } from "./lib/canvas_ui.js";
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
import { createHelpController } from "./lib/help_overlay.js";
import {
    applyInitialNodeSize,
    createTimerTracker,
    createVueLayoutSynchronizer,
    enforceNodeMinSize,
    installVueDirtyBridge,
    installWidgetDescriptors,
    isVueMode,
} from "./lib/vue_compat.js";

const MARGIN = 10;
const HANDLE = 8;
const MIN_SEL = 6;
const MIN_EDITOR_H = 120;
const RESIZE_CORNER_SIZE = 20;
const MIN_NODE_WIDTH = 260;
const MIN_NODE_HEIGHT = 380;

const DEBUG = false;
function dbg(...args) {
    if (DEBUG) console.log("[reference-loader]", ...args);
}

const IMAGE_HELP_CONFIG = {
    title: "IMAGE LOADER & CROP GUIDE",
    buttonTitle: "View Image Loader & Crop Guide",
    width: 320,
    height: 200,
    bullets: [
        "Click & Drag on image to draw an exact crop box",
        "Drag inside the selection to move it around",
        "Drag any corner handle to resize the crop",
        "Click outside (without dragging) to reset to full image",
        "Use 'aspect_ratio' to lock drawing to fixed proportions",
        "Use 'max_megapixels' and 'divisible_by' for model bounds",
    ],
};

app.registerExtension({
    name: "reference_loader.load_image_crop",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== "LoadImageCrop") return;

        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const result = onNodeCreated?.apply(this, arguments);
            const node = this;
            node.resizable = true;

            const imageWidget = node.widgets.find((w) => w.name === "image");
            const cropWidget = node.widgets.find((w) => w.name === "crop");

            if (cropWidget) {
                cropWidget.hidden = true;
                cropWidget.options = cropWidget.options || {};
                cropWidget.options.hidden = true;
            }

            const ui = () =>
                isVueMode()
                    ? { font: 13, row: 18, handle: 12 }
                    : { font: 10, row: 14, handle: HANDLE };

            if (!isVueMode()) {
                node.previewMediaType = "image";
            }
            node.imageIndex = 0;
            node.hideOutputImages = true;

            let editorWidget = null;
            const timers = createTimerTracker();

            function isStockPreviewWidget(w) {
                if (!w) return false;
                if ((editorWidget && w === editorWidget) || w.name === "crop_editor") {
                    return false;
                }
                const name = (w.name || "").toLowerCase();
                const type = (w.type || "").toLowerCase();
                if (
                    name === "image" ||
                    name === "crop" ||
                    name === "aspect_ratio" ||
                    name === "max_megapixels" ||
                    name === "divisible_by" ||
                    name.includes("upload") ||
                    w.type === "button"
                ) {
                    return false;
                }
                return (
                    name === "$$canvas-image-preview" ||
                    name === "$$canvas-video-preview" ||
                    name === "$$comfy_animation_preview" ||
                    name === "image-preview" ||
                    name.includes("preview") ||
                    type === "image_preview" ||
                    type === "image" ||
                    (w.element &&
                        (w.element.tagName === "IMG" ||
                            w.element.querySelector?.("img, video")))
                );
            }

            function cleanStockPreviewWidgets() {
                if (node.widgets) {
                    for (let i = node.widgets.length - 1; i >= 0; i--) {
                        const w = node.widgets[i];
                        if (isStockPreviewWidget(w)) {
                            w.element?.remove?.();
                            w.onRemove?.();
                            node.widgets.splice(i, 1);
                        }
                    }
                }
                node.imgs = null;
                node.preview = null;
            }

            function schedulePreviewClean() {
                cleanStockPreviewWidgets();
                timers.requestAnimationFrameSafe(cleanStockPreviewWidgets);
                timers.setTimeoutSafe(cleanStockPreviewWidgets, 100);
                timers.setTimeoutSafe(cleanStockPreviewWidgets, 500);
            }

            const origAddCustomWidget = node.addCustomWidget;
            node.addCustomWidget = function (customWidget) {
                if (customWidget && isStockPreviewWidget(customWidget)) {
                    return customWidget;
                }
                return origAddCustomWidget.apply(this, arguments);
            };

            const origAddWidget = node.addWidget;
            node.addWidget = function (type, name) {
                const sName = (name || "").toLowerCase();
                const sType = (type || "").toLowerCase();
                if (
                    sName === "$$canvas-image-preview" ||
                    sName === "$$canvas-video-preview" ||
                    sName === "$$comfy_animation_preview" ||
                    sName === "image-preview" ||
                    (sName.includes("preview") && sName !== "preview_crop") ||
                    sType === "image_preview"
                ) {
                    return {
                        name,
                        type,
                        options: {},
                        draw: () => {},
                        computeSize: () => [0, 0],
                    };
                }
                return origAddWidget.apply(this, arguments);
            };

            const origAddDOMWidget = node.addDOMWidget;
            node.addDOMWidget = function (name, type) {
                const sName = (name || "").toLowerCase();
                if (
                    sName === "$$canvas-image-preview" ||
                    sName === "$$canvas-video-preview" ||
                    sName === "$$comfy_animation_preview" ||
                    sName === "image-preview" ||
                    sName.includes("preview")
                ) {
                    return {
                        name,
                        type,
                        options: {},
                        element:
                            typeof document !== "undefined"
                                ? document.createElement("div")
                                : null,
                        draw: () => {},
                        computeSize: () => [0, 0],
                    };
                }
                return origAddDOMWidget.apply(this, arguments);
            };

            cleanStockPreviewWidgets();
            timers.requestAnimationFrameSafe(cleanStockPreviewWidgets);
            timers.setTimeoutSafe(cleanStockPreviewWidgets, 50);
            timers.setTimeoutSafe(cleanStockPreviewWidgets, 200);
            timers.setTimeoutSafe(cleanStockPreviewWidgets, 500);

            const state = {
                img: null,
                rect: parseSavedCropRect(cropWidget?.value),
                drag: null,
                box: null,
                lastDrawW: null,
                lastLoadedUrl: null,
                helpHovered: false,
                helpBadgeHovered: false,
                helpOpen: false,
                closeHovered: false,
            };

            function syncCrop() {
                if (!cropWidget) return;
                const value = serializeCropRect(state.rect);
                if (cropWidget.value !== value) {
                    cropWidget.value = value;
                    dbg("crop synced:", value || "(cleared)");
                }
            }

            function previewHeight(width) {
                if (!state.img) return 100;
                return Math.round(width * (state.img.height / state.img.width));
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
                    minDiv: 1,
                });
            }

            function applyAspectRatioConstraint() {
                const targetRatio = getTargetAspectRatio();
                if (!targetRatio || !state.rect || !state.img) return;
                state.rect = constrainRectToAspect(
                    state.rect,
                    state.img.width,
                    state.img.height,
                    targetRatio,
                );
                syncCrop();
            }

            const vueLayout = createVueLayoutSynchronizer({ node, isVueModeFn: isVueMode });
            const helpCtrl = createHelpController({
                node,
                state,
                config: IMAGE_HELP_CONFIG,
                isVueMode,
                getApp: () => app,
                getWidgetElement: () => editorWidget?.element,
            });

            let lastImageVal = imageWidget?.value;

            function observeImageChange() {
                if (imageWidget && imageWidget.value !== lastImageVal && !node.isUploading) {
                    const curVal = imageWidget.value;
                    lastImageVal = curVal;
                    const isMaskVersion =
                        typeof curVal === "string" &&
                        curVal.includes("clipspace-painted-masked-");
                    if (!isMaskVersion) {
                        state.rect = null;
                        syncCrop();
                    }
                    loadImage(false, isMaskVersion);
                }
            }

            node.onDrawBackground = function (_ctx) {
                if (node.widgets?.some(isStockPreviewWidget)) {
                    cleanStockPreviewWidgets();
                }
                observeImageChange();
            };

            const editor = {
                name: "crop_editor",
                type: "reference_loader_cropeditor",
                value: "",
                serialize: false,
                options: { serialize: false },

                computeSize: function (width) {
                    const w = width || MIN_NODE_WIDTH;
                    const availW = Math.max(1, w - MARGIN * 2);
                    const prevH = state.img
                        ? Math.min(220, previewHeight(availW))
                        : 120;
                    const desired = prevH + ui().row + 12;
                    return [w, Math.max(MIN_EDITOR_H, desired)];
                },

                computeLayoutSize: (n) => {
                    if (isVueMode()) {
                        const w = state.lastDrawW || (n?.size?.[0] ?? 200);
                        const h =
                            previewHeight(Math.max(1, w - MARGIN * 2)) +
                            ui().row +
                            8;
                        return { minHeight: h, maxHeight: h, minWidth: 0 };
                    }
                    const w = n?.size?.[0] || MIN_NODE_WIDTH;
                    const availW = Math.max(1, w - MARGIN * 2);
                    const prevH = state.img ? Math.min(220, previewHeight(availW)) : 120;
                    const desired = prevH + ui().row + 12;
                    return {
                        minHeight: Math.max(MIN_EDITOR_H, desired),
                        maxHeight: 100000,
                        minWidth: MIN_NODE_WIDTH,
                    };
                },

                draw: function (ctx, _node, widgetWidth, y, H, lowQuality) {
                    if (node.widgets?.some(isStockPreviewWidget)) {
                        timers.requestAnimationFrameSafe(cleanStockPreviewWidgets);
                        node.setDirtyCanvas(true);
                    }
                    if (isVueMode()) {
                        helpCtrl.syncVue(false);
                        vueLayout.syncIfNeeded(ctx);
                    }
                    observeImageChange();

                    const u = ui();
                    const nh = _node?.size?.[1] || 0;
                    const actualH = isVueMode()
                        ? (this.computedHeight ?? H)
                        : nh - y - MARGIN;
                    const h = Math.max(MIN_EDITOR_H, actualH - 8);
                    const x = MARGIN;
                    const effWidth = !isVueMode()
                        ? _node?.size?.[0] || widgetWidth || MIN_NODE_WIDTH
                        : widgetWidth;
                    state.lastDrawW = effWidth;
                    const w = Math.max(1, effWidth - MARGIN * 2);
                    const imgAreaH = Math.max(1, h - u.row);

                    ctx.save();

                    if (!state.img) {
                        ctx.fillStyle = "#00000033";
                        ctx.fillRect(x, y, w, h);
                        ctx.fillStyle = "#888";
                        ctx.font = `${u.font + 2}px sans-serif`;
                        ctx.textAlign = "center";
                        ctx.textBaseline = "middle";
                        ctx.fillText("no image", x + w / 2, y + h / 2);
                        ctx.restore();
                        return;
                    }

                    const scale = Math.min(
                        w / state.img.width,
                        imgAreaH / state.img.height,
                    );
                    const bw = state.img.width * scale;
                    const bh = state.img.height * scale;
                    const bx = x + (w - bw) / 2;
                    const by = y + (imgAreaH - bh) / 2;
                    state.box = { bx, by, bw, bh };
                    ctx.drawImage(state.img, bx, by, bw, bh);

                    if (state.rect && !lowQuality) {
                        const sx = bx + state.rect.x * bw;
                        const sy = by + state.rect.y * bh;
                        const sw = state.rect.w * bw;
                        const sh = state.rect.h * bh;

                        ctx.beginPath();
                        ctx.rect(bx, by, bw, bh);
                        ctx.rect(sx, sy, sw, sh);
                        ctx.fillStyle = "rgba(0,0,0,0.55)";
                        ctx.fill("evenodd");

                        ctx.strokeStyle = "#4af";
                        ctx.lineWidth = 1;
                        ctx.strokeRect(sx, sy, sw, sh);
                        ctx.fillStyle = "#4af";
                        for (const [hx, hy] of [
                            [sx, sy],
                            [sx + sw, sy],
                            [sx, sy + sh],
                            [sx + sw, sy + sh],
                        ]) {
                            ctx.fillRect(hx - 2.5, hy - 2.5, 5, 5);
                        }

                        ctx.font = `${u.font}px sans-serif`;
                        ctx.textAlign = "left";
                        ctx.textBaseline = "alphabetic";
                        const pillH = u.font + 2;

                        const drawPill = (segments, ty) => {
                            const widths = segments.map(
                                (s) => ctx.measureText(s[0]).width,
                            );
                            const tw = widths.reduce((a, b) => a + b, 0);
                            const tx = Math.max(
                                bx,
                                Math.min(
                                    sx + (sw - tw - 6) / 2,
                                    bx + bw - tw - 6,
                                ),
                            );
                            ctx.fillStyle = "rgba(0,0,0,0.6)";
                            ctx.fillRect(tx, ty - pillH + 3, tw + 6, pillH);
                            let cx = tx + 3;
                            for (const [i, [text, color]] of segments.entries()) {
                                ctx.fillStyle = color;
                                ctx.fillText(text, cx, ty);
                                cx += widths[i];
                            }
                        };

                        const [pw, ph] = computeCropDims(
                            state.rect,
                            state.img.width,
                            state.img.height,
                        );
                        drawPill(
                            [[`${pw} x ${ph}`, "#fff"]],
                            sy > y + pillH + 2 ? sy - 3 : sy + pillH - 1,
                        );
                        const capped = getCappedDims(pw, ph);
                        if (capped) {
                            const belowY = sy + sh + pillH - 1;
                            const ty =
                                belowY < y + imgAreaH - 2
                                    ? belowY
                                    : sy + sh - 4;
                            drawPill(
                                [
                                    ["Output: ", "#aaa"],
                                    [`${capped[0]} x ${capped[1]}`, "#fff"],
                                ],
                                ty,
                            );
                        }
                    }

                    if (!lowQuality) {
                        const lg =
                            typeof LiteGraph === "undefined" ? {} : LiteGraph;
                        const textColor = lg.WIDGET_TEXT_COLOR || "#ddd";
                        const MUTED_ALPHA = 0.45;
                        const iw = state.img.width;
                        const ih = state.img.height;
                        const segments = [
                            ["Full: ", true],
                            [`${iw} x ${ih}`, false],
                        ];
                        if (!state.rect) {
                            const capped = getCappedDims(iw, ih);
                            if (capped) {
                                segments.push(
                                    ["   Output: ", true],
                                    [`${capped[0]} x ${capped[1]}`, false],
                                );
                            }
                        }
                        ctx.font = `${u.font}px sans-serif`;
                        ctx.textBaseline = "alphabetic";
                        ctx.textAlign = "left";
                        ctx.fillStyle = textColor;
                        const ty = y + h - 3;
                        const total = segments.reduce(
                            (sum, s) => sum + ctx.measureText(s[0]).width,
                            0,
                        );
                        let cx = x + (w - total) / 2;
                        const prevAlpha = ctx.globalAlpha;
                        for (const [text, muted] of segments) {
                            ctx.globalAlpha = muted
                                ? prevAlpha * MUTED_ALPHA
                                : prevAlpha;
                            ctx.fillText(text, cx, ty);
                            cx += ctx.measureText(text).width;
                        }
                        ctx.globalAlpha = prevAlpha;
                    }

                    ctx.restore();
                },

                mouse: function (event, pos, _node) {
                    if (!state.img || !state.box) return false;
                    const t = event.type;
                    const px =
                        isVueMode() && typeof event?.offsetX === "number"
                            ? event.offsetX
                            : pos[0];
                    const py =
                        isVueMode() && typeof event?.offsetY === "number"
                            ? event.offsetY
                            : pos[1];
                    const { bx, by, bw, bh } = state.box;

                    if (t === "pointerdown" || t === "mousedown") {
                        if (!isVueMode() && isNodeCorner(px, py, _node || node, RESIZE_CORNER_SIZE)) {
                            return false;
                        }
                        if (px < bx || px > bx + bw || py < by || py > by + bh) {
                            return false;
                        }
                        const hit = hitTestCropRect(px, py, state.rect, state.box, {
                            handleRadius: ui().handle,
                            includeEdges: false,
                        });
                        state.drag = {
                            ...hit,
                            startX: px,
                            startY: py,
                            origRect: state.rect ? { ...state.rect } : null,
                            moved: false,
                        };
                        const el = event.target;
                        if (el?.style) {
                            el.style.cursor =
                                state.drag.mode === "move"
                                    ? "grabbing"
                                    : state.drag.mode === "resize"
                                      ? state.drag.corner === "nw" ||
                                        state.drag.corner === "se"
                                          ? "nwse-resize"
                                          : "nesw-resize"
                                      : "crosshair";
                        }
                        this.triggerDraw?.();
                        return true;
                    }

                    const drag = state.drag;
                    if (!drag) return false;

                    if (t === "pointermove" || t === "mousemove") {
                        if (Math.abs(px - drag.startX) + Math.abs(py - drag.startY) > 2) {
                            drag.moved = true;
                        }
                        state.rect = applyCropDrag(drag, px, py, state.rect, state.box, {
                            targetRatio: getTargetAspectRatio(),
                            minSelPx: MIN_SEL,
                        });
                        this.triggerDraw?.();
                        return true;
                    }

                    if (t === "pointerup" || t === "mouseup") {
                        if (drag.mode === "new" && !drag.moved) {
                            state.rect = null;
                        }
                        state.drag = null;
                        if (event.target?.style) event.target.style.cursor = "";
                        syncCrop();
                        this.triggerDraw?.();
                        return true;
                    }
                    return false;
                },
            };

            editorWidget = node.addCustomWidget(editor);

            installWidgetDescriptors(editorWidget, {
                node,
                minHeight: MIN_EDITOR_H,
                resizeCornerSize: RESIZE_CORNER_SIZE,
                isVueModeFn: isVueMode,
            });
            installVueDirtyBridge(node, () => editorWidget, isVueMode);

            function cursorFor(px, py) {
                if (!state.img || !state.box) return "";
                if (isNodeCorner(px, py, node, RESIZE_CORNER_SIZE)) return "";
                const { bx, by, bw, bh } = state.box;
                if (px < bx || px > bx + bw || py < by || py > by + bh) return "";
                const hit = hitTestCropRect(px, py, state.rect, state.box, {
                    handleRadius: ui().handle,
                    includeEdges: false,
                });
                if (hit.mode === "resize") {
                    return hit.corner === "nw" || hit.corner === "se"
                        ? "nwse-resize"
                        : "nesw-resize";
                }
                if (hit.mode === "move") return "grab";
                return state.rect ? "not-allowed" : "crosshair";
            }

            // Unified onMouseMove (handles both ? help badge hover and crop cursor)
            const prevMouseMove = node.onMouseMove;
            node.onMouseMove = function (_e, localPos, graphCanvas) {
                const helpHit = helpCtrl.handleMouseMove(localPos, graphCanvas);
                const ret = prevMouseMove?.apply(this, arguments);
                if (!helpHit && localPos && !state.drag) {
                    const el = graphCanvas?.canvas || app.canvas?.canvas;
                    if (el && !isNodeCorner(localPos[0], localPos[1], node, RESIZE_CORNER_SIZE)) {
                        const c = cursorFor(localPos[0], localPos[1]);
                        if (c) el.style.cursor = c;
                    }
                }
                return ret;
            };

            const origOnMouseDown = node.onMouseDown;
            node.onMouseDown = function (_e, localPos) {
                if (helpCtrl.handleMouseDown(localPos)) return true;
                return origOnMouseDown?.apply(this, arguments);
            };

            const prevMouseLeave = node.onMouseLeave;
            node.onMouseLeave = function () {
                prevMouseLeave?.apply(this, arguments);
                const el = app.canvas?.canvas;
                if (el) el.style.cursor = "";
            };

            const mpWidget = node.widgets?.find((w) => w.name === "max_megapixels");
            if (mpWidget) {
                const prevMpCallback = mpWidget.callback;
                mpWidget.callback = function () {
                    const r = prevMpCallback?.apply(this, arguments);
                    editorWidget.triggerDraw?.();
                    node.setDirtyCanvas(true, true);
                    return r;
                };
            }

            const divWidget = node.widgets?.find((w) => w.name === "divisible_by");
            if (divWidget) {
                const prevDivCallback = divWidget.callback;
                divWidget.callback = function () {
                    const r = prevDivCallback?.apply(this, arguments);
                    editorWidget.triggerDraw?.();
                    node.setDirtyCanvas(true, true);
                    return r;
                };
            }

            const aspectWidget = node.widgets?.find((w) => w.name === "aspect_ratio");
            if (aspectWidget) {
                const prevAspectCallback = aspectWidget.callback;
                aspectWidget.callback = function () {
                    const r = prevAspectCallback?.apply(this, arguments);
                    applyAspectRatioConstraint();
                    editorWidget.triggerDraw?.();
                    node.setDirtyCanvas(true, true);
                    return r;
                };
            }

            let loadSeq = 0;
            function loadImage(autoFit = false, forceRefresh = false) {
                cleanStockPreviewWidgets();
                const seq = ++loadSeq;
                const built = buildSafeViewUrl(imageWidget?.value, api, { forceRefresh });
                if (built.empty || built.unsafe) {
                    if (built.unsafe) {
                        dbg("unsafe /view path, skipping:", built.info?.filename, built.info?.subfolder);
                    }
                    state.img = null;
                    state.lastLoadedUrl = null;
                    node.imgs = null;
                    node.images = [];
                    node.setDirtyCanvas(true, true);
                    return;
                }

                const { baseUrl, url, info } = built;
                if (!forceRefresh && state.lastLoadedUrl === baseUrl) {
                    node.setDirtyCanvas(true, true);
                    editorWidget.triggerDraw?.();
                    return;
                }

                const img = new Image();
                img.crossOrigin = "anonymous";
                img.onload = () => {
                    if (seq !== loadSeq) return;
                    state.img = img;
                    state.lastLoadedUrl = baseUrl;
                    node.imgs = null;
                    node.imageIndex = 0;
                    node.images = [
                        {
                            filename: info.filename,
                            type: info.type,
                            subfolder: info.subfolder,
                        },
                    ];
                    dbg("image loaded:", info.filename, `${img.width}x${img.height}`);
                    if (autoFit && !isVueMode() && !node._was_configured) {
                        const curW = Math.max(node.size?.[0] || 0, MIN_NODE_WIDTH);
                        const minSize = node.computeSize();
                        node.setSize([
                            Math.max(curW, minSize[0]),
                            Math.max(MIN_NODE_HEIGHT, minSize[1]),
                        ]);
                    }
                    cleanStockPreviewWidgets();
                    node.setDirtyCanvas(true, true);
                    editorWidget.triggerDraw?.();
                };
                img.onerror = () => {
                    if (seq !== loadSeq) return;
                    state.img = null;
                    state.lastLoadedUrl = null;
                    node.imgs = null;
                    node.images = [];
                    cleanStockPreviewWidgets();
                    node.setDirtyCanvas(true, true);
                    editorWidget.triggerDraw?.();
                };
                img.src = url;
            }

            if (imageWidget) {
                const valProp = Object.getOwnPropertyDescriptor(imageWidget, "value");
                let internalVal = imageWidget.value;
                if (!valProp || valProp.configurable !== false) {
                    try {
                        Object.defineProperty(imageWidget, "value", {
                            get() {
                                return valProp && valProp.get
                                    ? valProp.get.call(imageWidget)
                                    : internalVal;
                            },
                            set(v) {
                                if (valProp && valProp.set) {
                                    valProp.set.call(imageWidget, v);
                                } else {
                                    internalVal = v;
                                }
                                if (
                                    imageWidget.options?.values &&
                                    !imageWidget.options.values.includes(v)
                                ) {
                                    imageWidget.options.values.push(v);
                                }
                                if (node.isUploading) return;
                                if (v !== lastImageVal) {
                                    lastImageVal = v;
                                    const isMaskVersion =
                                        typeof v === "string" &&
                                        v.includes("clipspace-painted-masked-");
                                    if (!isMaskVersion) {
                                        state.rect = null;
                                        syncCrop();
                                    }
                                    loadImage(false, isMaskVersion);
                                }
                            },
                            configurable: true,
                            enumerable: true,
                        });
                    } catch (e) {
                        dbg("Could not redefine imageWidget.value property:", e);
                    }
                }

                const prevCallback = imageWidget.callback;
                imageWidget.callback = function () {
                    cleanStockPreviewWidgets();
                    const r = prevCallback?.apply(this, arguments);
                    cleanStockPreviewWidgets();
                    timers.requestAnimationFrameSafe(cleanStockPreviewWidgets);
                    const curVal = imageWidget.value;
                    let isMaskVersion = false;
                    if (curVal !== lastImageVal) {
                        lastImageVal = curVal;
                        isMaskVersion =
                            typeof curVal === "string" &&
                            curVal.includes("clipspace-painted-masked-");
                        if (!isMaskVersion) {
                            state.rect = null;
                            syncCrop();
                        }
                    }
                    loadImage(false, isMaskVersion);
                    return r;
                };
            }

            const prevOnConfigure = node.onConfigure;
            node.onConfigure = function () {
                node._was_configured = true;
                node.hideOutputImages = true;
                if (!isVueMode()) {
                    node.previewMediaType = "image";
                }
                const r = prevOnConfigure?.apply(this, arguments);
                applyInitialNodeSize(node, MIN_NODE_WIDTH, MIN_NODE_HEIGHT);
                schedulePreviewClean();
                state.rect = parseSavedCropRect(cropWidget?.value);
                lastImageVal = imageWidget?.value;
                dbg("configured; crop:", cropWidget?.value || "(none)", "image:", imageWidget?.value);
                loadImage(false, false);
                return r;
            };

            const prevOnExecuted = node.onExecuted;
            node.onExecuted = function () {
                const r = prevOnExecuted?.apply(this, arguments);
                cleanStockPreviewWidgets();
                timers.requestAnimationFrameSafe(cleanStockPreviewWidgets);
                timers.setTimeoutSafe(cleanStockPreviewWidgets, 100);
                if (isVueMode()) {
                    helpCtrl.syncVue(false);
                }
                return r;
            };

            const onGlobalPointerUp = () => {
                if (state.drag) {
                    state.drag = null;
                    const el = app.canvas?.canvas;
                    if (el) el.style.cursor = "";
                    node.setDirtyCanvas(true, true);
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

            const prevGetExtraMenuOptions = node.getExtraMenuOptions;
            node.getExtraMenuOptions = function (_canvas, options) {
                const r = prevGetExtraMenuOptions?.apply(this, arguments);
                if (!Array.isArray(options)) options = [];

                if (state.img || state.lastLoadedUrl) {
                    if (!options.some((opt) => opt?.content === "Open Image") && state.lastLoadedUrl) {
                        options.unshift({
                            content: "Open Image",
                            callback: () => {
                                let url = state.lastLoadedUrl;
                                try {
                                    const u = new URL(url, window.location.href);
                                    u.searchParams.delete("preview");
                                    url = u.toString();
                                } catch {}
                                window.open(url, "_blank", "noopener,noreferrer");
                            },
                        });
                    }
                    if (!options.some((opt) => opt?.content === "Copy Image") && state.img) {
                        options.unshift({
                            content: "Copy Image",
                            callback: async () => {
                                try {
                                    const c = document.createElement("canvas");
                                    c.width = state.img.naturalWidth || state.img.width;
                                    c.height = state.img.naturalHeight || state.img.height;
                                    c.getContext("2d").drawImage(state.img, 0, 0);
                                    c.toBlob(async (blob) => {
                                        if (blob && navigator.clipboard?.write) {
                                            await navigator.clipboard.write([
                                                new ClipboardItem({ "image/png": blob }),
                                            ]);
                                        }
                                    }, "image/png");
                                } catch (e) {
                                    console.error("[reference-loader] Failed to copy image:", e);
                                }
                            },
                        });
                    }
                    if (!options.some((opt) => opt?.content === "Save Image") && state.lastLoadedUrl) {
                        options.unshift({
                            content: "Save Image",
                            callback: () => {
                                const info = parseMediaValue(imageWidget?.value);
                                const a = document.createElement("a");
                                a.href = state.lastLoadedUrl;
                                a.download = info?.filename || "image.png";
                                document.body.appendChild(a);
                                a.click();
                                a.remove();
                            },
                        });
                    }
                }

                const hasMaskEditor = options.some(
                    (opt) =>
                        opt?.content &&
                        (opt.content.includes("MaskEditor") ||
                            opt.content.includes("Mask Editor")),
                );
                if (!hasMaskEditor && (node.images?.length || state.img)) {
                    options.push({
                        content: "Open in MaskEditor | Image Canvas",
                        callback: () => {
                            if (state.img) node.imgs = [state.img];
                            try {
                                if (typeof useMaskEditor === "function") {
                                    try {
                                        useMaskEditor().openMaskEditor(node);
                                        return;
                                    } catch {}
                                }
                                if (typeof app !== "undefined" && app.open_maskeditor) {
                                    try {
                                        if (typeof ComfyApp !== "undefined") {
                                            ComfyApp.clipspace_return_node = node;
                                            ComfyApp.copyToClipspace?.(node);
                                        }
                                        app.open_maskeditor();
                                        return;
                                    } catch {}
                                }
                                try {
                                    app.canvas?.selectNode?.(node);
                                    if (app.executeCommand) {
                                        app.executeCommand("Comfy.MaskEditor.OpenMaskEditor");
                                    } else if (app.command?.execute) {
                                        app.command.execute("Comfy.MaskEditor.OpenMaskEditor");
                                    }
                                } catch (e) {
                                    console.error("[reference-loader] Failed to open MaskEditor:", e);
                                }
                            } finally {
                                cleanStockPreviewWidgets();
                            }
                        },
                    });
                }
                return r;
            };

            const origOnRemoved = node.onRemoved;
            node.onRemoved = function () {
                timers.clearAll();
                vueLayout.dispose();
                helpCtrl.dispose();
                const el = app.canvas?.canvas;
                if (el) el.style.cursor = "";
                window.removeEventListener("pointerup", onGlobalPointerUp);
                window.removeEventListener("mouseup", onGlobalPointerUp);
                state.img = null;
                state.lastLoadedUrl = null;
                return origOnRemoved?.apply(this, arguments);
            };

            enforceNodeMinSize(node, MIN_NODE_WIDTH, MIN_NODE_HEIGHT);
            if (!node.size || node.size[0] < MIN_NODE_WIDTH || node.size[1] < MIN_NODE_HEIGHT) {
                node.size = [MIN_NODE_WIDTH, MIN_NODE_HEIGHT];
            }
            node.setSize?.(node.computeSize());

            loadImage(true);
            return result;
        };
    },
    nodeCreated(node) {
        if (node?.type === "LoadImageCrop" || node?.comfyClass === "LoadImageCrop") {
            applyInitialNodeSize(node, MIN_NODE_WIDTH, MIN_NODE_HEIGHT);
        }
    },
});
