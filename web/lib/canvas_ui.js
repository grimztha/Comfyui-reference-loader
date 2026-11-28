// Shared Canvas 2D drawing primitives, theme tokens, and fixed-size transport bar layout.
// Pure ES module (no side effects, no ComfyUI browser-only imports).

export const THEME = {
    bg: "#15181e",
    panelBg: "#1a1d24",
    border: "#333842",
    accent: "#4ab4ff",
    accentGlow: "rgba(74, 180, 255, 0.35)",
    text: "#dbe2ef",
    textDim: "#828d9f",
    playhead: "#ff5252",
    inOutShade: "rgba(0, 0, 0, 0.65)",
    inOutHandle: "#4ab4ff",
    marker: "#52e58f",
    markerText: "#10331e",
    cropShade: "rgba(0, 0, 0, 0.55)",
    cropBorder: "#4ab4ff",
    cropHandle: "#ffffff",
    quantizeTick: "rgba(74, 180, 255, 0.5)",
    waveBody: "rgba(74, 180, 255, 0.75)",
    waveDim: "rgba(255, 255, 255, 0.18)",
    wavePeak: "rgba(165, 225, 255, 0.95)",
    btnBg: "#252932",
    btnHover: "#353b47",
    btnActive: "#4ab4ff",
};

export function isNodeCorner(px, py, node, margin = 20) {
    if (!node?.size || !Array.isArray(node.size)) return false;
    const [w, h] = node.size;
    if (typeof w !== "number" || typeof h !== "number") return false;
    if (px >= w - margin && py >= h - margin) return true;
    if (px <= margin && py >= h - margin) return true;
    if (px >= w - margin && py <= margin) return true;
    if (px <= margin && py <= margin) return true;
    return false;
}

export function drawRoundRect(ctx, x, y, w, h, r = 0) {
    if (w <= 0 || h <= 0) return;
    const radius = Math.max(
        0,
        Math.min(typeof r === "number" ? r : 0, w / 2, h / 2),
    );
    if (typeof ctx.roundRect === "function") {
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, radius);
    } else {
        ctx.beginPath();
        ctx.moveTo(x + radius, y);
        ctx.lineTo(x + w - radius, y);
        ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
        ctx.lineTo(x + w, y + h - radius);
        ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
        ctx.lineTo(x + radius, y + h);
        ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
        ctx.lineTo(x, y + radius);
        ctx.quadraticCurveTo(x, y, x + radius, y);
        ctx.closePath();
    }
}

/**
 * Dynamically wrap fixed-pixel transport buttons across rows within `availWidth`.
 * Buttons maintain constant pixel dimensions and never stretch horizontally or vertically.
 */
export function calcTransportLayout(
    availWidth,
    btns,
    { btnH = 22, gapX = 4, gapY = 4, pad = 4 } = {},
) {
    const maxW = Math.max(60, availWidth - pad * 2);
    let curX = pad;
    let curY = 3;
    const layoutBtns = [];

    for (const b of btns) {
        if (curX + b.w > maxW && curX > pad) {
            curX = pad;
            curY += btnH + gapY;
        }
        layoutBtns.push({ ...b, relX: curX, relY: curY, h: btnH });
        curX += b.w + gapX;
    }

    const totalH = curY + btnH + 4;
    return { layoutBtns, btnH, totalH };
}

/**
 * Draw a transport toolbar container and its fixed-size buttons, returning hit rects.
 */
export function drawTransportBar(ctx, x, y, w, h, layout, hoverBtn, theme = THEME) {
    drawRoundRect(ctx, x, y, w, h, 4);
    ctx.fillStyle = theme.panelBg;
    ctx.fill();
    ctx.strokeStyle = theme.border;
    ctx.stroke();

    ctx.font = "11px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    const stateBtns = [];
    for (const btn of layout.layoutBtns) {
        const bx = x + btn.relX;
        const by = y + btn.relY;
        const bw = btn.w;
        const bh = btn.h;
        const isHover = hoverBtn === btn.id;
        const isActive = !!btn.active;

        drawRoundRect(ctx, bx, by, bw, bh, 3);
        ctx.fillStyle = isActive
            ? theme.accent
            : isHover
              ? theme.btnHover
              : theme.btnBg;
        ctx.fill();
        ctx.strokeStyle = isActive ? theme.accentGlow : theme.border;
        ctx.stroke();

        ctx.fillStyle = isActive ? "#000" : isHover ? "#fff" : theme.text;
        ctx.fillText(btn.label, bx + bw / 2, by + bh / 2);

        stateBtns.push({
            id: btn.id,
            rect: { x: bx, y: by, w: bw, h: bh },
        });
    }
    return stateBtns;
}

/**
 * Find the first transport button containing point (px, py), or null.
 */
export function hitTestButtons(px, py, buttons) {
    if (!Array.isArray(buttons)) return null;
    for (const btn of buttons) {
        const r = btn.rect;
        if (px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h) {
            return btn;
        }
    }
    return null;
}
