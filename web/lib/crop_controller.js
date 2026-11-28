// Shared spatial crop geometry, aspect-ratio locking, and dimension math.
// Pure ES module (no side effects, no ComfyUI browser-only imports).

export const ASPECT_MAP = {
    "1:1 (Square)": 1.0,
    "1:1": 1.0,
    "2:3 (35mm Portrait)": 2 / 3,
    "2:3": 2 / 3,
    "3:2 (35mm Standard)": 3 / 2,
    "3:2": 3 / 2,
    "3:4 (Standard Portrait)": 3 / 4,
    "3:4": 3 / 4,
    "4:3 (Standard)": 4 / 3,
    "4:3": 4 / 3,
    "4:5 (Instagram Portrait)": 4 / 5,
    "4:5": 4 / 5,
    "5:4 (Photography)": 5 / 4,
    "5:4": 5 / 4,
    "9:16 (Widescreen Portrait)": 9 / 16,
    "9:16": 9 / 16,
    "16:9 (Widescreen)": 16 / 9,
    "16:9": 16 / 9,
    "16:10 (Display)": 16 / 10,
    "16:10": 16 / 10,
    "21:9 (Ultrawide)": 21 / 9,
    "21:9": 21 / 9,
    // Legacy presets
    "9:21": 9 / 21,
    "10:16": 10 / 16,
    "2:1": 2.0,
    "1:2": 0.5,
};

export function parseAspectRatio(val) {
    if (!val) return null;
    const str = String(val).trim();
    const lower = str.toLowerCase();
    if (lower === "none" || lower === "free" || lower === "disabled" || lower === "custom") {
        return null;
    }
    if (ASPECT_MAP[str] !== undefined) return ASPECT_MAP[str];
    const match = str.match(/^(\d+(?:\.\d+)?)\s*[:/x]\s*(\d+(?:\.\d+)?)/);
    if (match) {
        const w = parseFloat(match[1]);
        const h = parseFloat(match[2]);
        if (w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h)) {
            return w / h;
        }
    }
    return null;
}

export function parseSavedCropRect(raw) {
    if (!raw) return null;
    try {
        const saved = typeof raw === "object" ? raw : JSON.parse(String(raw));
        if (!saved || typeof saved !== "object") return null;
        const x = Number(saved.x) || 0;
        const y = Number(saved.y) || 0;
        const w = Number(saved.w ?? saved.width);
        const h = Number(saved.h ?? saved.height);
        if (
            !Number.isFinite(x) ||
            !Number.isFinite(y) ||
            !Number.isFinite(w) ||
            !Number.isFinite(h) ||
            w <= 0 ||
            h <= 0
        ) {
            return null;
        }
        const cx = Math.max(0, Math.min(1, x));
        const cy = Math.max(0, Math.min(1, y));
        const cw = Math.max(0, Math.min(1 - cx, w));
        const ch = Math.max(0, Math.min(1 - cy, h));
        if (cw <= 0 || ch <= 0) return null;
        return { x: cx, y: cy, w: cw, h: ch };
    } catch {
        return null;
    }
}

export function serializeCropRect(rect) {
    if (!rect || rect.w <= 0.001 || rect.h <= 0.001) return "";
    // Treat a selection of (almost) everything as no crop.
    if (rect.x < 0.002 && rect.y < 0.002 && rect.w > 0.996 && rect.h > 0.996) {
        return "";
    }
    return JSON.stringify({
        x: +rect.x.toFixed(4),
        y: +rect.y.toFixed(4),
        w: +rect.w.toFixed(4),
        h: +rect.h.toFixed(4),
    });
}

export function computeCropDims(rect, mediaW, mediaH) {
    const mw = mediaW || 0;
    const mh = mediaH || 0;
    if (mw <= 0 || mh <= 0) return [0, 0];
    if (!rect) return [mw, mh];
    const x0 = Math.max(0, Math.min(mw - 1, Math.round(rect.x * mw)));
    const y0 = Math.max(0, Math.min(mh - 1, Math.round(rect.y * mh)));
    const x1 = Math.max(x0 + 1, Math.min(mw, Math.round((rect.x + rect.w) * mw)));
    const y1 = Math.max(y0 + 1, Math.min(mh, Math.round((rect.y + rect.h) * mh)));
    return [x1 - x0, y1 - y0];
}

export function computeCappedDims(
    w,
    h,
    { maxMegapixels = 0, divisibleBy = "disabled", minDiv = 1 } = {},
) {
    let targetW = w;
    let targetH = h;
    const mp = Number(maxMegapixels) || 0;
    if (Number.isFinite(mp) && mp > 0) {
        const target = mp * 1024 * 1024;
        if (targetW * targetH > target) {
            const s = Math.sqrt(target / (targetW * targetH));
            targetW = Math.max(1, Math.round(targetW * s));
            targetH = Math.max(1, Math.round(targetH * s));
        }
    }

    let div = Math.max(1, minDiv);
    if (divisibleBy && divisibleBy !== "disabled") {
        const parsedDiv = parseInt(divisibleBy, 10);
        if (parsedDiv > 1) div = parsedDiv;
    }
    if (div > 1) {
        targetW = Math.max(div, Math.round(targetW / div) * div);
        targetH = Math.max(div, Math.round(targetH / div) * div);
    }

    if (targetW === w && targetH === h) return null;
    return [targetW, targetH];
}

export function constrainRectToAspect(rect, mediaW, mediaH, targetRatio) {
    if (!rect || !targetRatio || mediaW <= 0 || mediaH <= 0) return rect;

    const pw = rect.w * mediaW;
    const ph = rect.h * mediaH;
    if (pw <= 0 || ph <= 0) return rect;

    const cx = rect.x + rect.w / 2;
    const cy = rect.y + rect.h / 2;

    const currRatio = pw / ph;
    let newPw = pw;
    let newPh = ph;

    if (currRatio > targetRatio) {
        newPw = ph * targetRatio;
    } else {
        newPh = pw / targetRatio;
    }

    if (newPw > mediaW) {
        newPw = mediaW;
        newPh = mediaW / targetRatio;
    }
    if (newPh > mediaH) {
        newPh = mediaH;
        newPw = mediaH * targetRatio;
    }

    const newW = Math.min(1, newPw / mediaW);
    const newH = Math.min(1, newPh / mediaH);
    const newX = Math.max(0, Math.min(1 - newW, cx - newW / 2));
    const newY = Math.max(0, Math.min(1 - newH, cy - newH / 2));

    return { x: newX, y: newY, w: newW, h: newH };
}

export function hitTestCropRect(
    px,
    py,
    rect,
    box,
    { handleRadius = 8, includeEdges = false } = {},
) {
    if (!rect || !box) return { mode: "new" };
    const { bx, by, bw, bh } = box;
    const sx = bx + rect.x * bw;
    const sy = by + rect.y * bh;
    const sw = rect.w * bw;
    const sh = rect.h * bh;

    const handles = includeEdges
        ? {
              nw: [sx, sy],
              ne: [sx + sw, sy],
              sw: [sx, sy + sh],
              se: [sx + sw, sy + sh],
              n: [sx + sw / 2, sy],
              s: [sx + sw / 2, sy + sh],
              w: [sx, sy + sh / 2],
              e: [sx + sw, sy + sh / 2],
          }
        : {
              nw: [sx, sy],
              ne: [sx + sw, sy],
              sw: [sx, sy + sh],
              se: [sx + sw, sy + sh],
          };

    for (const [name, [cx, cy]] of Object.entries(handles)) {
        if (Math.abs(px - cx) <= handleRadius && Math.abs(py - cy) <= handleRadius) {
            return { mode: "resize", corner: name };
        }
    }
    if (px >= sx && px <= sx + sw && py >= sy && py <= sy + sh) {
        return { mode: "move", offX: px - sx, offY: py - sy };
    }
    return { mode: "new" };
}

/**
 * Compute updated normalized crop rect { x, y, w, h } during a drag operation.
 * Always keeps the resulting rect strictly within [0, 1] x [0, 1] and preserves
 * anchored corners/edges when aspect ratio locking is active.
 */
export function applyCropDrag(
    drag,
    px,
    py,
    currentRect,
    box,
    { targetRatio = null, minSelPx = 6 } = {},
) {
    if (!drag || !box || box.bw <= 0 || box.bh <= 0) return currentRect;
    const { bx, by, bw, bh } = box;
    const clampX = (v) => Math.max(bx, Math.min(bx + bw, v));
    const clampY = (v) => Math.max(by, Math.min(by + bh, v));

    if (drag.mode === "new") {
        if (!targetRatio) {
            const x0 = clampX(Math.min(drag.startX, px));
            const y0 = clampY(Math.min(drag.startY, py));
            const x1 = clampX(Math.max(drag.startX, px));
            const y1 = clampY(Math.max(drag.startY, py));
            if (x1 - x0 >= minSelPx && y1 - y0 >= minSelPx) {
                return {
                    x: (x0 - bx) / bw,
                    y: (y0 - by) / bh,
                    w: (x1 - x0) / bw,
                    h: (y1 - y0) / bh,
                };
            }
            return currentRect;
        }

        const dx = px - drag.startX;
        const dy = py - drag.startY;
        const signX = dx >= 0 ? 1 : -1;
        const signY = dy >= 0 ? 1 : -1;

        const maxW = signX > 0 ? bx + bw - drag.startX : drag.startX - bx;
        const maxH = signY > 0 ? by + bh - drag.startY : drag.startY - by;
        const maxWAllowed = Math.max(0, Math.min(maxW, maxH * targetRatio));
        const maxHAllowed = Math.max(0, Math.min(maxH, maxW / targetRatio));

        const absDx = Math.abs(dx);
        const absDy = Math.abs(dy);

        let w, h;
        if (absDx >= absDy * targetRatio) {
            w = Math.min(absDx, maxWAllowed);
            h = w / targetRatio;
        } else {
            h = Math.min(absDy, maxHAllowed);
            w = h * targetRatio;
        }

        if (w >= minSelPx && h >= minSelPx) {
            const x0 = signX > 0 ? drag.startX : drag.startX - w;
            const y0 = signY > 0 ? drag.startY : drag.startY - h;
            return {
                x: Math.max(0, (x0 - bx) / bw),
                y: Math.max(0, (y0 - by) / bh),
                w: Math.min(1, w / bw),
                h: Math.min(1, h / bh),
            };
        }
        return currentRect;
    }

    const baseRect = drag.origRect || currentRect;
    if (!baseRect) return currentRect;

    if (drag.mode === "move") {
        let nx = (clampX(px - drag.offX) - bx) / bw;
        let ny = (clampY(py - drag.offY) - by) / bh;
        nx = Math.max(0, Math.min(1 - baseRect.w, nx));
        ny = Math.max(0, Math.min(1 - baseRect.h, ny));
        return { x: nx, y: ny, w: baseRect.w, h: baseRect.h };
    }

    if (drag.mode === "resize") {
        let x0 = bx + baseRect.x * bw;
        let y0 = by + baseRect.y * bh;
        let x1 = x0 + baseRect.w * bw;
        let y1 = y0 + baseRect.h * bh;
        const corner = drag.corner;

        if (!targetRatio) {
            if (corner.includes("w")) x0 = clampX(px);
            if (corner.includes("e")) x1 = clampX(px);
            if (corner.includes("n")) y0 = clampY(py);
            if (corner.includes("s")) y1 = clampY(py);
            const rx0 = Math.min(x0, x1);
            const ry0 = Math.min(y0, y1);
            const rw = Math.abs(x1 - x0);
            const rh = Math.abs(y1 - y0);
            if (rw >= minSelPx && rh >= minSelPx) {
                return {
                    x: (rx0 - bx) / bw,
                    y: (ry0 - by) / bh,
                    w: rw / bw,
                    h: rh / bh,
                };
            }
            return currentRect;
        }

        // Aspect-ratio locked resize for both 4 corners and 4 edges.
        if (corner === "n" || corner === "s") {
            const centerX = (x0 + x1) / 2;
            const anchorY = corner === "s" ? y0 : y1;
            const signY = corner === "s" ? 1 : -1;
            const maxH = signY > 0 ? by + bh - anchorY : anchorY - by;
            const maxHalfW = Math.min(centerX - bx, bx + bw - centerX);
            const maxHAllowed = Math.max(0, Math.min(maxH, (maxHalfW * 2) / targetRatio));
            const h = Math.min(Math.max(0, (py - anchorY) * signY), maxHAllowed);
            const w = h * targetRatio;
            if (w >= minSelPx && h >= minSelPx) {
                const ry0 = signY > 0 ? anchorY : anchorY - h;
                const rx0 = centerX - w / 2;
                return {
                    x: Math.max(0, (rx0 - bx) / bw),
                    y: Math.max(0, (ry0 - by) / bh),
                    w: Math.min(1, w / bw),
                    h: Math.min(1, h / bh),
                };
            }
            return currentRect;
        }

        if (corner === "e" || corner === "w") {
            const centerY = (y0 + y1) / 2;
            const anchorX = corner === "e" ? x0 : x1;
            const signX = corner === "e" ? 1 : -1;
            const maxW = signX > 0 ? bx + bw - anchorX : anchorX - bx;
            const maxHalfH = Math.min(centerY - by, by + bh - centerY);
            const maxWAllowed = Math.max(0, Math.min(maxW, maxHalfH * 2 * targetRatio));
            const w = Math.min(Math.max(0, (px - anchorX) * signX), maxWAllowed);
            const h = w / targetRatio;
            if (w >= minSelPx && h >= minSelPx) {
                const rx0 = signX > 0 ? anchorX : anchorX - w;
                const ry0 = centerY - h / 2;
                return {
                    x: Math.max(0, (rx0 - bx) / bw),
                    y: Math.max(0, (ry0 - by) / bh),
                    w: Math.min(1, w / bw),
                    h: Math.min(1, h / bh),
                };
            }
            return currentRect;
        }

        // Corner handles: nw, ne, sw, se
        let anchorX, anchorY, signX, signY, maxW, maxH;
        if (corner === "se") {
            anchorX = x0;
            anchorY = y0;
            signX = 1;
            signY = 1;
            maxW = bx + bw - anchorX;
            maxH = by + bh - anchorY;
        } else if (corner === "nw") {
            anchorX = x1;
            anchorY = y1;
            signX = -1;
            signY = -1;
            maxW = anchorX - bx;
            maxH = anchorY - by;
        } else if (corner === "ne") {
            anchorX = x0;
            anchorY = y1;
            signX = 1;
            signY = -1;
            maxW = bx + bw - anchorX;
            maxH = anchorY - by;
        } else {
            // sw
            anchorX = x1;
            anchorY = y0;
            signX = -1;
            signY = 1;
            maxW = anchorX - bx;
            maxH = by + bh - anchorY;
        }

        const maxWAllowed = Math.max(0, Math.min(maxW, maxH * targetRatio));
        const maxHAllowed = Math.max(0, Math.min(maxH, maxW / targetRatio));
        const absDx = Math.max(0, (px - anchorX) * signX);
        const absDy = Math.max(0, (py - anchorY) * signY);

        let w, h;
        if (absDx >= absDy * targetRatio) {
            w = Math.min(absDx, maxWAllowed);
            h = w / targetRatio;
        } else {
            h = Math.min(absDy, maxHAllowed);
            w = h * targetRatio;
        }

        if (w >= minSelPx && h >= minSelPx) {
            const rx0 = signX > 0 ? anchorX : anchorX - w;
            const ry0 = signY > 0 ? anchorY : anchorY - h;
            return {
                x: Math.max(0, (rx0 - bx) / bw),
                y: Math.max(0, (ry0 - by) / bh),
                w: Math.min(1, w / bw),
                h: Math.min(1, h / bh),
            };
        }
    }

    return currentRect;
}
