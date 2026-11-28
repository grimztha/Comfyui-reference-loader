import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
    VALID_VIEW_TYPES,
    buildSafeViewUrl,
    clampViewType,
    isSafeViewPath,
    parseMediaValue,
} from "../web/lib/view_url.js";
import {
    calcTransportLayout,
    hitTestButtons,
    isNodeCorner,
} from "../web/lib/canvas_ui.js";
import {
    applyCropDrag,
    computeCappedDims,
    computeCropDims,
    constrainRectToAspect,
    hitTestCropRect,
    parseAspectRatio,
    parseSavedCropRect,
    serializeCropRect,
} from "../web/lib/crop_controller.js";
import {
    computePeaks,
    fetchBoundedArrayBuffer,
} from "../web/lib/audio_utils.js";
import {
    buildHelpPopupDOM,
    createHelpController,
    escapeSelectorValue,
} from "../web/lib/help_overlay.js";
import {
    createTimerTracker,
    createVueLayoutSynchronizer,
    enforceNodeMinSize,
    installVueDirtyBridge,
    installWidgetDescriptors,
    isNodeKeyboardActive,
} from "../web/lib/vue_compat.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, "../web");

// ---------------------------------------------------------------------------
// 1. Security: view_url.js
// ---------------------------------------------------------------------------
test("view_url: rejects path traversal, drive letters, control chars, and empty filenames", () => {
    assert.deepEqual(VALID_VIEW_TYPES, ["input", "output", "temp"]);
    assert.equal(clampViewType("output"), "output");
    assert.equal(clampViewType("secrets"), "input");

    assert.equal(isSafeViewPath("clip.mp4", { allowEmpty: false }), true);
    assert.equal(isSafeViewPath("sub/dir/clip.mp4", { allowEmpty: false }), true);
    assert.equal(isSafeViewPath("", { allowEmpty: true }), true);
    assert.equal(isSafeViewPath("", { allowEmpty: false }), false);

    const badPaths = [
        "../secret.png",
        "sub/../../secret.png",
        "./secret.png",
        "/etc/passwd",
        "\\windows\\win.ini",
        "C:\\Users\\secret.png",
        "d:relative.png",
        "bad\x00name.png",
        "bad\nname.png",
        "sub//double.png",
    ];
    for (const p of badPaths) {
        assert.equal(isSafeViewPath(p, { allowEmpty: false }), false, `Should reject ${JSON.stringify(p)}`);
    }

    // Empty / placeholder values
    assert.equal(parseMediaValue(""), null);
    assert.equal(parseMediaValue("none"), null);
    assert.equal(parseMediaValue("undefined"), null);
    assert.equal(parseMediaValue("[object Object]"), null);

    // Object with nested subfolder inside filename
    const parsedObj = parseMediaValue({ filename: "nested/a.wav", subfolder: "root", type: "temp" });
    assert.deepEqual(parsedObj, { filename: "a.wav", subfolder: "root/nested", type: "temp" });

    // Annotated string
    assert.deepEqual(parseMediaValue("sub/img.png [output]"), {
        filename: "img.png",
        subfolder: "sub",
        type: "output",
    });

    // buildSafeViewUrl blocks empty filename "/" and traversal
    assert.equal(buildSafeViewUrl("/").unsafe, true);
    assert.equal(buildSafeViewUrl("../escape.mp4").unsafe, true);
    assert.equal(buildSafeViewUrl({ filename: "x.png", subfolder: "..", type: "input" }).unsafe, true);

    const ok = buildSafeViewUrl("sub/video.mp4 [output]", { apiURL: (u) => `/api${u}` });
    assert.equal(ok.empty, false);
    assert.equal(ok.unsafe, false);
    assert.equal(ok.baseUrl, "/api/view?filename=video.mp4&type=output&subfolder=sub");
});

// ---------------------------------------------------------------------------
// 2. Spatial Crop Controller (4-corner and 8-handle aspect-locked resize)
// ---------------------------------------------------------------------------
test("crop_controller: aspect parsing, serialization, and bounded 8-handle resize", () => {
    assert.equal(parseAspectRatio("None"), null);
    assert.equal(parseAspectRatio("free"), null);
    assert.equal(parseAspectRatio("1:1 (Square)"), 1.0);
    assert.equal(parseAspectRatio("16:9 (Widescreen)"), 16 / 9);
    assert.equal(parseAspectRatio("2.39:1"), 2.39);

    // Near-full crop serializes to empty string
    assert.equal(serializeCropRect({ x: 0.001, y: 0.001, w: 0.998, h: 0.998 }), "");
    const json = serializeCropRect({ x: 0.1, y: 0.2, w: 0.5, h: 0.4 });
    assert.deepEqual(parseSavedCropRect(json), { x: 0.1, y: 0.2, w: 0.5, h: 0.4 });
    assert.equal(parseSavedCropRect("not-json"), null);

    assert.deepEqual(computeCropDims({ x: 0.25, y: 0.25, w: 0.5, h: 0.5 }, 400, 200), [200, 100]);
    assert.deepEqual(
        computeCappedDims(1920, 1080, { maxMegapixels: 0.5, divisibleBy: "16", minDiv: 2 }),
        [960, 544],
    );

    const constrained = constrainRectToAspect({ x: 0.1, y: 0.1, w: 0.8, h: 0.8 }, 200, 100, 1.0);
    assert.ok(constrained.x >= 0 && constrained.y >= 0);
    assert.ok(constrained.x + constrained.w <= 1 + 1e-6);
    assert.ok(constrained.y + constrained.h <= 1 + 1e-6);
    assert.ok(Math.abs((constrained.w * 200) / (constrained.h * 100) - 1.0) < 1e-4);

    // Verify all 8 handles stay strictly inside [0, 1] x [0, 1] and honor 1:1 ratio on a 200x200 box
    const box = { bx: 10, by: 20, bw: 200, bh: 200 };
    const orig = { x: 0.25, y: 0.25, w: 0.5, h: 0.5 };
    const handles = ["nw", "ne", "sw", "se", "n", "s", "e", "w"];
    for (const corner of handles) {
        // Drag aggressively far outside the monitor box in every direction
        for (const [px, py] of [
            [-500, -500],
            [900, 900],
            [110, 40],
            [180, 120],
        ]) {
            const drag = { mode: "resize", corner, origRect: { ...orig }, startX: 110, startY: 120 };
            const res = applyCropDrag(drag, px, py, orig, box, { targetRatio: 1.0, minSelPx: 10 });
            assert.ok(res.x >= -1e-6, `${corner} x >= 0`);
            assert.ok(res.y >= -1e-6, `${corner} y >= 0`);
            assert.ok(res.x + res.w <= 1 + 1e-6, `${corner} x+w <= 1 (got ${res.x + res.w})`);
            assert.ok(res.y + res.h <= 1 + 1e-6, `${corner} y+h <= 1 (got ${res.y + res.h})`);
            assert.ok(Math.abs(res.w / res.h - 1.0) < 1e-3, `${corner} preserves 1:1 ratio`);
        }
    }

    // Hit testing finds edges when includeEdges=true
    const edgeHit = hitTestCropRect(110, 70, orig, box, { handleRadius: 8, includeEdges: true });
    assert.deepEqual(edgeHit, { mode: "resize", corner: "n" });
});

// ---------------------------------------------------------------------------
// 3. Canvas UI: constant button sizing & wrapping
// ---------------------------------------------------------------------------
test("canvas_ui: transport buttons maintain constant pixel dimensions and wrap gracefully", () => {
    const btns = [
        { id: "a", label: "⏮", w: 26 },
        { id: "b", label: "▶", w: 26 },
        { id: "c", label: "[ In", w: 38 },
        { id: "d", label: "Out ]", w: 38 },
        { id: "e", label: "✕ Full", w: 46 },
    ];

    const wide = calcTransportLayout(400, btns);
    const narrow = calcTransportLayout(100, btns);

    // Every button retains exact width and height regardless of container width
    for (let i = 0; i < btns.length; i++) {
        assert.equal(wide.layoutBtns[i].w, btns[i].w);
        assert.equal(wide.layoutBtns[i].h, 22);
        assert.equal(narrow.layoutBtns[i].w, btns[i].w);
        assert.equal(narrow.layoutBtns[i].h, 22);
    }
    assert.ok(narrow.totalH > wide.totalH, "Narrow container should wrap onto more rows");

    const hit = hitTestButtons(15, 10, [{ id: "a", rect: { x: 10, y: 5, w: 20, h: 20 } }]);
    assert.equal(hit?.id, "a");
    assert.equal(isNodeCorner(295, 395, { size: [300, 400] }, 20), true);
    assert.equal(isNodeCorner(150, 200, { size: [300, 400] }, 20), false);
});

// ---------------------------------------------------------------------------
// 4. Audio Utilities: strided peaks & 250 MB fetch byte cap
// ---------------------------------------------------------------------------
test("audio_utils: computePeaks accuracy and fetchBoundedArrayBuffer byte cap", async () => {
    const samples = new Float32Array(1000);
    samples[10] = 0.25;
    samples[500] = -0.85;
    const peaks = computePeaks({ getChannelData: () => samples }, 10);
    assert.equal(peaks.length, 10);
    assert.ok(Math.abs(peaks[0] - 0.25) < 1e-5);
    assert.ok(Math.abs(peaks[5] - 0.85) < 1e-5);

    // Short buffer (< numBuckets) does not crash or NaN
    const shortPeaks = computePeaks({ getChannelData: () => new Float32Array([0.5, -0.4]) }, 200);
    assert.equal(shortPeaks.length, 200);
    assert.equal(shortPeaks[0], 0.5);

    // Rejects oversized Content-Length header and cancels body stream
    let canceled = false;
    await assert.rejects(
        () =>
            fetchBoundedArrayBuffer("/view?filename=big.mp4", {
                maxBytes: 100,
                fetchImpl: async () => ({
                    ok: true,
                    headers: { get: () => "1000" },
                    body: { cancel: () => (canceled = true) },
                    arrayBuffer: async () => new ArrayBuffer(1000),
                }),
            }),
        /MB limit/,
    );
    assert.equal(canceled, true);

    // Rejects oversized chunked transfer (missing Content-Length header)
    await assert.rejects(
        () =>
            fetchBoundedArrayBuffer("/view?filename=chunked.mp4", {
                maxBytes: 100,
                fetchImpl: async () => ({
                    ok: true,
                    headers: { get: () => null },
                    arrayBuffer: async () => new ArrayBuffer(200),
                }),
            }),
        /MB limit/,
    );

    // Succeeds when within limit
    const okBuf = await fetchBoundedArrayBuffer("/view?filename=small.wav", {
        maxBytes: 100,
        fetchImpl: async () => ({
            ok: true,
            headers: { get: () => "64" },
            arrayBuffer: async () => new ArrayBuffer(64),
        }),
    });
    assert.equal(okBuf.byteLength, 64);
});

// ---------------------------------------------------------------------------
// 5. Help Overlay: zero innerHTML, selector escaping, and no 60 FPS reflows
// ---------------------------------------------------------------------------
function createFakeElement(tag) {
    const el = {
        tagName: tag.toUpperCase(),
        className: "",
        style: {},
        dataset: {},
        children: [],
        listeners: {},
        parentElement: null,
        isConnected: true,
        textContent: "",
        appendChild(child) {
            child.parentElement = this;
            this.children.push(child);
            return child;
        },
        remove() {
            if (this.parentElement) {
                const idx = this.parentElement.children.indexOf(this);
                if (idx >= 0) this.parentElement.children.splice(idx, 1);
                this.parentElement = null;
            }
        },
        addEventListener(type, fn) {
            (this.listeners[type] ||= []).push(fn);
        },
        querySelector(sel) {
            const cls = sel.replace(/^:scope\s*>\s*/, "").replace(/^\./, "");
            return this.children.find((c) => c.className === cls) || null;
        },
        contains(target) {
            return target === this || this.children.some((c) => c.contains?.(target));
        },
    };
    Object.defineProperty(el, "innerHTML", {
        get() {
            return "";
        },
        set() {
            throw new Error("innerHTML must NEVER be used!");
        },
    });
    return el;
}

test("help_overlay: builds Vue DOM popup with zero innerHTML and caches syncVue", () => {
    assert.equal(escapeSelectorValue('1"]'), '1\\"\\]');

    const origDocument = globalThis.document;
    const origWindow = globalThis.window;
    const origLiteGraph = globalThis.LiteGraph;

    let bboxCalls = 0;
    const nodeEl = createFakeElement("div");
    nodeEl.getBoundingClientRect = () => {
        bboxCalls++;
        return { left: 100, right: 400 };
    };

    globalThis.document = {
        createElement: createFakeElement,
        querySelector: () => nodeEl,
    };
    globalThis.window = {
        innerWidth: 1280,
        addEventListener: () => {},
        removeEventListener: () => {},
    };
    globalThis.LiteGraph = { vueNodesMode: true, NODE_TITLE_HEIGHT: 30 };

    try {
        // Direct DOM build throws if innerHTML were ever touched
        const popup = buildHelpPopupDOM(
            {
                title: "TEST GUIDE",
                shortcuts: [{ key: "Space", desc: "Play" }],
                mouseControls: ["Drag handles"],
            },
            () => {},
        );
        assert.equal(popup.className, "cui-ref-guide-popup");
        assert.equal(popup.children.length, 2);

        const node = { id: 42, size: [400, 500], pos: [0, 0], flags: {}, setDirtyCanvas: () => {} };
        const state = { helpOpen: false, helpHovered: false, helpBadgeHovered: false, closeHovered: false };
        const ctrl = createHelpController({
            node,
            state,
            config: { title: "TEST GUIDE", width: 320, height: 200, bullets: ["Tip 1"] },
            isVueMode: () => !!globalThis.LiteGraph.vueNodesMode,
            getApp: () => null,
            getWidgetElement: () => null,
        });

        // Simulate 60 FPS draw() ticks — should only sync once when closed, zero getBoundingClientRect calls
        for (let i = 0; i < 60; i++) {
            ctrl.syncVue(false);
        }
        assert.equal(bboxCalls, 0);

        // Open help -> triggers exactly 1 reposition across 60 more ticks
        state.helpOpen = true;
        for (let i = 0; i < 60; i++) {
            ctrl.syncVue(false);
        }
        assert.equal(bboxCalls, 1);

        // Classic mode toggle via mouse click on ? badge (cx = 400 - 20 = 380, cy = -15)
        globalThis.LiteGraph.vueNodesMode = false;
        assert.equal(ctrl.handleMouseDown([380, -15]), true);
        assert.equal(state.helpOpen, false);

        ctrl.dispose();
        assert.equal(nodeEl.children.length, 0);
    } finally {
        globalThis.document = origDocument;
        globalThis.window = origWindow;
        globalThis.LiteGraph = origLiteGraph;
    }
});

// ---------------------------------------------------------------------------
// 6. Dual-Frontend Compatibility (Classic Canvas vs Nodes 2.0 Vue Mode)
// ---------------------------------------------------------------------------
test("vue_compat: Classic vs Nodes 2.0 Vue descriptors, dirty bridge, minSize, and observer layout", () => {
    const origLiteGraph = globalThis.LiteGraph;
    const origResizeObserver = globalThis.ResizeObserver;

    try {
        // 1. Widget descriptors in Classic vs Vue mode
        const node = { id: 7, size: [400, 500], setDirtyCanvas: () => "ok" };
        const widget = { y: 100, triggerDrawCalls: 0, triggerDraw() { this.triggerDrawCalls++; } };

        globalThis.LiteGraph = { vueNodesMode: false };
        installWidgetDescriptors(widget, { node, minHeight: 160, resizeCornerSize: 20 });
        widget.computedHeight = 350;
        // Classic mode: (500 - 100) - 20 = 380
        assert.equal(widget.computedHeight, 380);
        // Width is always undefined (shielded from Vue stale writes)
        widget.width = 999;
        assert.equal(widget.width, undefined);

        // Vue mode: computedHeight MUST return undefined so Vue uses computeSize()
        globalThis.LiteGraph.vueNodesMode = true;
        assert.equal(widget.computedHeight, undefined);

        // 2. Dirty bridge triggers draw in Vue mode only
        installVueDirtyBridge(node, () => widget);
        node.setDirtyCanvas(true, true);
        assert.equal(widget.triggerDrawCalls, 1);
        globalThis.LiteGraph.vueNodesMode = false;
        node.setDirtyCanvas(true, true);
        assert.equal(widget.triggerDrawCalls, 1);

        // 3. Minimum node dimensions enforced
        enforceNodeMinSize(node, 380, 340);
        assert.deepEqual(node.min_size, [380, 340]);
        const sz = [100, 100];
        node.onResize(sz);
        assert.deepEqual(sz, [380, 340]);
        assert.deepEqual(node.computeSize(), [380, 340]);

        // 4. Observer-driven Vue layout sync: runs once on mount, NOT 60x in draw(), disconnects on dispose
        let observed = 0;
        let disconnected = 0;
        globalThis.ResizeObserver = class {
            observe() { observed++; }
            disconnect() { disconnected++; }
        };
        globalThis.LiteGraph.vueNodesMode = true;

        const body = createFakeElement("div");
        const widgetsDiv = createFakeElement("div");
        const row0 = createFakeElement("div");
        const row1 = createFakeElement("div");
        const wrapper = createFakeElement("div");
        const container = createFakeElement("div");
        const canvas = createFakeElement("canvas");
        widgetsDiv.appendChild(row0);
        widgetsDiv.appendChild(row1);
        row1.appendChild(wrapper);
        wrapper.appendChild(container);
        container.appendChild(canvas);
        body.appendChild(widgetsDiv);

        canvas.closest = (sel) => (sel.includes("node-body") ? body : null);
        container.closest = (sel) => (sel.includes("node-widgets") ? widgetsDiv : null);
        body.querySelector = () => null;

        const sync = createVueLayoutSynchronizer({ node });
        for (let i = 0; i < 60; i++) {
            sync.syncIfNeeded({ canvas });
        }
        assert.equal(observed, 1, "ResizeObserver should attach exactly once");
        assert.equal(widgetsDiv.style.gridTemplateRows, "min-content 1fr");
        // Verify forbidden properties were never set
        assert.equal(canvas.style.height, undefined);
        assert.equal(container.style.marginBottom, undefined);
        assert.equal(container.style.paddingBottom, undefined);
        assert.equal(container.style.height, undefined);
        assert.equal(container.style.overflow, undefined);

        sync.dispose();
        assert.equal(disconnected, 1, "ResizeObserver must disconnect on dispose");

        // 5. Timer tracker cancels pending timers cleanly
        const tracker = createTimerTracker();
        let fired = false;
        tracker.setTimeoutSafe(() => { fired = true; }, 50);
        tracker.clearAll();
        assert.equal(fired, false);

        // 6. Keyboard active check respects graph tab and input focus
        const graphA = {};
        const graphB = {};
        const kNode = { id: 1, graph: graphA, is_selected: true };
        assert.equal(isNodeKeyboardActive(kNode, {}, { graph: graphA }), true);
        assert.equal(isNodeKeyboardActive(kNode, {}, { graph: graphB }), false);
    } finally {
        globalThis.LiteGraph = origLiteGraph;
        globalThis.ResizeObserver = origResizeObserver;
    }
});

// ---------------------------------------------------------------------------
// 7. Static Security & Dual-Frontend Contract Verification across web/
// ---------------------------------------------------------------------------
test("static contracts: zero innerHTML/eval and dual-frontend safety across web/", () => {
    const jsFiles = [
        ...fs.readdirSync(WEB_DIR).filter((f) => f.endsWith(".js")).map((f) => path.join(WEB_DIR, f)),
        ...fs
            .readdirSync(path.join(WEB_DIR, "lib"))
            .filter((f) => f.endsWith(".js"))
            .map((f) => path.join(WEB_DIR, "lib", f)),
    ];

    for (const filePath of jsFiles) {
        const content = fs.readFileSync(filePath, "utf8");
        const rel = path.relative(WEB_DIR, filePath);
        assert.equal(/\.innerHTML\b/.test(content), false, `${rel} must not use .innerHTML`);
        assert.equal(/\beval\s*\(/.test(content), false, `${rel} must not use eval()`);
        assert.equal(/\bnew\s+Function\b/.test(content), false, `${rel} must not use new Function`);
        assert.equal(
            /ctx\.canvas\.style\.height\s*=/.test(content),
            false,
            `${rel} must not assign ctx.canvas.style.height`,
        );
        assert.equal(
            /ctx\.canvas\.parentElement\.style\.(marginBottom|paddingBottom|height|overflow)\s*=/.test(content),
            false,
            `${rel} must not mutate forbidden parentElement styles`,
        );
    }

    for (const mainWidget of ["load_image_crop.js", "load_audio_crop.js", "load_video_crop.js"]) {
        const content = fs.readFileSync(path.join(WEB_DIR, mainWidget), "utf8");
        assert.match(content, /isVueMode/, `${mainWidget} must check isVueMode`);
        assert.match(content, /computedHeight/, `${mainWidget} must handle computedHeight`);
    }
});
