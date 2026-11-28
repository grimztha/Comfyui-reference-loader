// Unified Classic Canvas + Nodes 2.0 (Vue) Help Badge & Guide Popup controller.
// Builds all DOM elements via createElement + textContent (zero innerHTML).
// Pure ES module (no side effects, no ComfyUI browser-only imports).

import { THEME, drawRoundRect } from "./canvas_ui.js";

export function escapeSelectorValue(value) {
    const str = String(value);
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
        return CSS.escape(str);
    }
    return str.replace(/["\\\]\[]/g, "\\$&");
}

function findVueNodeElement(node, getWidgetElement) {
    if (typeof document === "undefined" || !node) return null;
    const escapedId = escapeSelectorValue(node.id);
    return (
        document.querySelector(`[data-node-id="${escapedId}"]`) ||
        getWidgetElement?.()?.closest?.("[data-node-id]") ||
        null
    );
}

/**
 * Build the Vue DOM popup contents strictly via DOM APIs (zero innerHTML).
 */
export function buildHelpPopupDOM(config, onClose) {
    const popup = document.createElement("div");
    popup.className = "cui-ref-guide-popup";
    Object.assign(popup.style, {
        position: "absolute",
        left: "calc(100% + 12px)",
        top: "0px",
        width: `${config.width || 330}px`,
        background: "rgba(18, 22, 30, 0.98)",
        border: `1.5px solid ${THEME.accent}`,
        borderRadius: "8px",
        boxShadow: "0 4px 20px rgba(0, 0, 0, 0.7)",
        zIndex: "1000",
        color: THEME.text,
        fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        fontSize: "11px",
        lineHeight: "1.4",
        overflow: "hidden",
        pointerEvents: "auto",
        userSelect: "none",
        boxSizing: "border-box",
    });

    popup.addEventListener("pointerdown", (e) => e.stopPropagation());
    popup.addEventListener("mousedown", (e) => e.stopPropagation());
    popup.addEventListener("wheel", (e) => e.stopPropagation());

    // Header
    const header = document.createElement("div");
    Object.assign(header.style, {
        background: "rgba(74, 180, 255, 0.12)",
        borderBottom: "1px solid rgba(74, 180, 255, 0.3)",
        padding: "7px 12px",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
    });

    const titleSpan = document.createElement("span");
    Object.assign(titleSpan.style, {
        fontWeight: "bold",
        fontSize: "11px",
        color: THEME.accent,
        letterSpacing: "0.5px",
    });
    titleSpan.textContent = config.title || "GUIDE";
    header.appendChild(titleSpan);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "cui-ref-popup-close";
    closeBtn.textContent = "✕";
    Object.assign(closeBtn.style, {
        background: "none",
        border: "none",
        color: "#94a3b8",
        fontSize: "14px",
        cursor: "pointer",
        padding: "0 4px",
        lineHeight: "1",
        outline: "none",
    });
    closeBtn.addEventListener("mouseenter", () => {
        closeBtn.style.color = "#ffffff";
    });
    closeBtn.addEventListener("mouseleave", () => {
        closeBtn.style.color = "#94a3b8";
    });
    closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        onClose();
    });
    header.appendChild(closeBtn);
    popup.appendChild(header);

    // Body
    const body = document.createElement("div");
    Object.assign(body.style, {
        padding: config.shortcuts?.length ? "10px 12px" : "12px 14px",
        display: "flex",
        flexDirection: "column",
        gap: config.shortcuts?.length ? "6px" : "7px",
        color: THEME.text,
        fontSize: config.shortcuts?.length ? "10.5px" : "11px",
    });

    if (Array.isArray(config.bullets)) {
        for (const line of config.bullets) {
            const row = document.createElement("div");
            row.textContent = `• ${line}`;
            body.appendChild(row);
        }
    }

    if (Array.isArray(config.shortcuts)) {
        for (const { key, desc } of config.shortcuts) {
            const row = document.createElement("div");
            Object.assign(row.style, {
                display: "flex",
                alignItems: "center",
                gap: "8px",
            });

            const badge = document.createElement("span");
            Object.assign(badge.style, {
                background: "#252932",
                border: "1px solid #333a46",
                color: THEME.accent,
                padding: "2px 7px",
                borderRadius: "4px",
                fontWeight: "bold",
                fontSize: "10px",
                minWidth: "52px",
                textAlign: "center",
            });
            badge.textContent = key;

            const descSpan = document.createElement("span");
            descSpan.textContent = desc;

            row.appendChild(badge);
            row.appendChild(descSpan);
            body.appendChild(row);
        }
    }

    if (Array.isArray(config.mouseControls) && config.mouseControls.length > 0) {
        const section = document.createElement("div");
        Object.assign(section.style, {
            borderTop: "1px solid rgba(255, 255, 255, 0.08)",
            marginTop: "4px",
            paddingTop: "6px",
        });

        const heading = document.createElement("div");
        Object.assign(heading.style, {
            fontWeight: "bold",
            color: "#8892b0",
            marginBottom: "3px",
            fontSize: "10px",
        });
        heading.textContent = "MOUSE CONTROLS:";
        section.appendChild(heading);

        for (const line of config.mouseControls) {
            const item = document.createElement("div");
            Object.assign(item.style, {
                color: "#cad2c5",
                fontSize: "10px",
            });
            item.textContent = `• ${line}`;
            section.appendChild(item);
        }
        body.appendChild(section);
    }

    popup.appendChild(body);
    return popup;
}

function getTitleHeight() {
    return (typeof LiteGraph !== "undefined" && LiteGraph.NODE_TITLE_HEIGHT) || 30;
}

export function createHelpController({
    node,
    state,
    config,
    isVueMode,
    getApp,
    getWidgetElement,
}) {
    const popW = config.width || 330;
    const popH = config.height || 224;
    let lastVueSyncKey = null;
    let mountedNodeEl = null;

    function syncVue(force = false) {
        if (!isVueMode()) return;
        const nodeEl = findVueNodeElement(node, getWidgetElement);
        if (!nodeEl) return;

        const isCollapsed = !!(node.flags?.collapsed || nodeEl.dataset?.collapsed);
        const syncKey = `${isCollapsed}:${!!state.helpOpen}`;
        if (!force && mountedNodeEl === nodeEl && lastVueSyncKey === syncKey) {
            return;
        }
        mountedNodeEl = nodeEl;
        lastVueSyncKey = syncKey;

        let btn = nodeEl.querySelector(":scope > .cui-ref-help-btn");
        if (!btn) {
            btn = document.createElement("button");
            btn.type = "button";
            btn.className = "cui-ref-help-btn";
            btn.textContent = "?";
            btn.title = config.buttonTitle || config.title || "View Guide";
            Object.assign(btn.style, {
                position: "absolute",
                top: "6px",
                right: "8px",
                width: "18px",
                height: "18px",
                borderRadius: "50%",
                background: "rgba(255, 255, 255, 0.15)",
                border: "1px solid rgba(255, 255, 255, 0.35)",
                color: "#ffffff",
                fontSize: "11px",
                fontWeight: "bold",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                cursor: "pointer",
                zIndex: "60",
                padding: "0",
                lineHeight: "1",
                boxSizing: "border-box",
                transition: "background 0.15s, border-color 0.15s, color 0.15s",
                userSelect: "none",
                outline: "none",
            });

            btn.addEventListener("mouseenter", () => {
                btn.style.background = THEME.accent;
                btn.style.borderColor = THEME.accentGlow;
                btn.style.color = "#000000";
            });
            btn.addEventListener("mouseleave", () => {
                if (!state.helpOpen) {
                    btn.style.background = "rgba(255, 255, 255, 0.15)";
                    btn.style.borderColor = "rgba(255, 255, 255, 0.35)";
                    btn.style.color = "#ffffff";
                }
            });
            btn.addEventListener("pointerdown", (e) => e.stopPropagation());
            btn.addEventListener("mousedown", (e) => e.stopPropagation());
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                e.preventDefault();
                state.helpOpen = !state.helpOpen;
                syncVue(true);
            });
            nodeEl.appendChild(btn);
        }

        btn.style.display = isCollapsed ? "none" : "flex";
        if (state.helpOpen) {
            btn.style.background = THEME.accent;
            btn.style.borderColor = THEME.accentGlow;
            btn.style.color = "#000000";
        } else {
            btn.style.background = "rgba(255, 255, 255, 0.15)";
            btn.style.borderColor = "rgba(255, 255, 255, 0.35)";
            btn.style.color = "#ffffff";
        }

        let popup = nodeEl.querySelector(":scope > .cui-ref-guide-popup");
        if (!popup) {
            popup = buildHelpPopupDOM(config, () => {
                state.helpOpen = false;
                syncVue(true);
            });
            nodeEl.appendChild(popup);
        }

        const shouldShow = !isCollapsed && !!state.helpOpen;
        if (shouldShow && typeof nodeEl.getBoundingClientRect === "function") {
            const rect = nodeEl.getBoundingClientRect();
            const margin = popW + 20;
            if (
                typeof window !== "undefined" &&
                rect.right + margin > window.innerWidth &&
                rect.left > margin
            ) {
                popup.style.left = "auto";
                popup.style.right = "calc(100% + 12px)";
            } else {
                popup.style.left = "calc(100% + 12px)";
                popup.style.right = "auto";
            }
        }
        popup.style.display = shouldShow ? "block" : "none";
    }

    function removeVue() {
        const nodeEl = mountedNodeEl || findVueNodeElement(node, getWidgetElement);
        if (nodeEl) {
            nodeEl.querySelector(":scope > .cui-ref-help-btn")?.remove();
            nodeEl.querySelector(":scope > .cui-ref-guide-popup")?.remove();
        }
        mountedNodeEl = null;
        lastVueSyncKey = null;
    }

    function drawCanvas(ctx) {
        const titleH = getTitleHeight();
        const cx = node.size[0] - 20;
        const cy = -titleH / 2;
        const r = 8;
        const isBadgeActive = state.helpBadgeHovered || state.helpOpen;

        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.fillStyle = isBadgeActive ? THEME.accent : "rgba(255, 255, 255, 0.15)";
        ctx.fill();
        ctx.strokeStyle = isBadgeActive
            ? THEME.accentGlow
            : "rgba(255, 255, 255, 0.35)";
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.fillStyle = isBadgeActive ? "#000" : "#fff";
        ctx.font = "bold 10px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("?", cx, cy);

        if (state.helpOpen) {
            const popX = node.size[0] + 12;
            const popY = -titleH;

            ctx.shadowColor = "rgba(0, 0, 0, 0.7)";
            ctx.shadowBlur = 16;
            ctx.shadowOffsetY = 4;

            drawRoundRect(ctx, popX, popY, popW, popH, 8);
            ctx.fillStyle = "rgba(18, 22, 30, 0.98)";
            ctx.fill();
            ctx.shadowBlur = 0;
            ctx.shadowOffsetY = 0;

            ctx.strokeStyle = THEME.accent;
            ctx.lineWidth = 1.5;
            ctx.stroke();

            ctx.fillStyle = "rgba(74, 180, 255, 0.12)";
            ctx.fillRect(popX + 1, popY + 1, popW - 2, 28);
            ctx.strokeStyle = "rgba(74, 180, 255, 0.3)";
            ctx.beginPath();
            ctx.moveTo(popX + 1, popY + 29);
            ctx.lineTo(popX + popW - 1, popY + 29);
            ctx.stroke();

            ctx.fillStyle = THEME.accent;
            ctx.font = "bold 11px sans-serif";
            ctx.textAlign = "left";
            ctx.fillText(config.title || "GUIDE", popX + 10, popY + 18);

            const closeCx = popX + popW - 16;
            const closeCy = popY + 15;
            ctx.fillStyle = state.closeHovered ? "#ffffff" : "#94a3b8";
            ctx.font = "bold 12px sans-serif";
            ctx.textAlign = "center";
            ctx.fillText("✕", closeCx, closeCy);

            let curY = popY + 46;
            ctx.font = "10px sans-serif";

            if (Array.isArray(config.bullets)) {
                curY = popY + 48;
                ctx.fillStyle = THEME.text;
                ctx.textAlign = "left";
                for (const line of config.bullets) {
                    ctx.fillText(`• ${line}`, popX + 10, curY);
                    curY += 18;
                }
            }

            if (Array.isArray(config.shortcuts)) {
                for (const { key, desc } of config.shortcuts) {
                    const kw = ctx.measureText(key).width + 12;
                    drawRoundRect(ctx, popX + 10, curY - 10, kw, 16, 3);
                    ctx.fillStyle = "#252932";
                    ctx.fill();
                    ctx.strokeStyle = THEME.border;
                    ctx.stroke();

                    ctx.fillStyle = THEME.accent;
                    ctx.textAlign = "center";
                    ctx.fillText(key, popX + 10 + kw / 2, curY + 1);

                    ctx.fillStyle = THEME.text;
                    ctx.textAlign = "left";
                    ctx.fillText(desc, popX + 10 + kw + 10, curY + 1);
                    curY += 22;
                }
            }

            if (Array.isArray(config.mouseControls) && config.mouseControls.length > 0) {
                curY += 4;
                ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
                ctx.beginPath();
                ctx.moveTo(popX + 10, curY);
                ctx.lineTo(popX + popW - 10, curY);
                ctx.stroke();
                curY += 16;

                ctx.fillStyle = THEME.textDim;
                ctx.font = "bold 10px sans-serif";
                ctx.textAlign = "left";
                ctx.fillText("MOUSE CONTROLS:", popX + 10, curY);
                curY += 15;

                ctx.font = "10px sans-serif";
                ctx.fillStyle = THEME.text;
                for (const line of config.mouseControls) {
                    ctx.fillText(`• ${line}`, popX + 10, curY);
                    curY += 15;
                }
            }
        }
        ctx.restore();
    }

    function handleMouseMove(localPos, graphCanvas) {
        if (!localPos) return false;
        const [px, py] = localPos;
        const titleH = getTitleHeight();
        const helpCx = node.size[0] - 20;
        const helpCy = -titleH / 2;
        const isHelpHover = Math.hypot(px - helpCx, py - helpCy) <= 12;

        let isCloseHover = false;
        if (state.helpOpen) {
            const popX = node.size[0] + 12;
            const popY = -titleH;
            isCloseHover = Math.hypot(px - (popX + popW - 16), py - (popY + 15)) <= 12;
        }

        if (
            isHelpHover !== state.helpBadgeHovered ||
            isCloseHover !== state.closeHovered
        ) {
            state.helpBadgeHovered = isHelpHover;
            state.helpHovered = isHelpHover;
            state.closeHovered = isCloseHover;
            node.setDirtyCanvas?.(true, true);
        }

        const appObj = getApp?.();
        const canvasEl = graphCanvas?.canvas || appObj?.canvas?.canvas;
        if (canvasEl && (isHelpHover || isCloseHover)) {
            canvasEl.style.cursor = "pointer";
            return true;
        }
        return false;
    }

    function handleMouseDown(localPos) {
        if (!localPos) return false;
        const [px, py] = localPos;
        const titleH = getTitleHeight();
        const helpCx = node.size[0] - 20;
        const helpCy = -titleH / 2;

        if (Math.hypot(px - helpCx, py - helpCy) <= 12) {
            state.helpOpen = !state.helpOpen;
            node.setDirtyCanvas?.(true, true);
            return true;
        }

        if (state.helpOpen) {
            const popX = node.size[0] + 12;
            const popY = -titleH;
            if (Math.hypot(px - (popX + popW - 16), py - (popY + 15)) <= 12) {
                state.helpOpen = false;
                node.setDirtyCanvas?.(true, true);
                return true;
            }
            if (px >= popX && px <= popX + popW && py >= popY && py <= popY + popH) {
                return true;
            }
            state.helpOpen = false;
            node.setDirtyCanvas?.(true, true);
        }
        return false;
    }

    const onGlobalPointerDown = (e) => {
        if (!state.helpOpen) return;
        if (isVueMode()) {
            const nodeEl = mountedNodeEl || findVueNodeElement(node, getWidgetElement);
            if (nodeEl) {
                const btn = nodeEl.querySelector(":scope > .cui-ref-help-btn");
                const popup = nodeEl.querySelector(":scope > .cui-ref-guide-popup");
                if (btn?.contains(e.target) || popup?.contains(e.target)) return;
            }
            state.helpOpen = false;
            syncVue(true);
            return;
        }

        const appObj = getApp?.();
        const canvas = appObj?.canvas?.canvas;
        if (!canvas) return;
        let graphPos = appObj.canvas.convertEventToGraph?.(e);
        if (!graphPos && appObj.canvas.ds) {
            const rect = canvas.getBoundingClientRect();
            const scale = appObj.canvas.ds.scale || 1;
            const offset = appObj.canvas.ds.offset || [0, 0];
            graphPos = [
                (e.clientX - rect.left) / scale - offset[0],
                (e.clientY - rect.top) / scale - offset[1],
            ];
        }
        if (!graphPos) return;
        const [gx, gy] = graphPos;
        const titleH = getTitleHeight();
        const helpCx = node.pos[0] + node.size[0] - 20;
        const helpCy = node.pos[1] - titleH / 2;
        if (Math.hypot(gx - helpCx, gy - helpCy) <= 12) return;

        const popX = node.pos[0] + node.size[0] + 12;
        const popY = node.pos[1] - titleH;
        if (gx >= popX && gx <= popX + popW && gy >= popY && gy <= popY + popH) {
            if (Math.hypot(gx - (popX + popW - 16), gy - (popY + 15)) <= 12) {
                state.helpOpen = false;
                node.setDirtyCanvas?.(true, true);
            }
            return;
        }

        state.helpOpen = false;
        node.setDirtyCanvas?.(true, true);
    };

    const onGlobalKeyDown = (e) => {
        if (e.key === "Escape" && state.helpOpen) {
            state.helpOpen = false;
            if (isVueMode()) {
                syncVue(true);
            } else {
                node.setDirtyCanvas?.(true, true);
            }
        }
    };

    if (typeof window !== "undefined") {
        window.addEventListener("pointerdown", onGlobalPointerDown, true);
        window.addEventListener("keydown", onGlobalKeyDown, true);
    }

    function dispose() {
        if (typeof window !== "undefined") {
            window.removeEventListener("pointerdown", onGlobalPointerDown, true);
            window.removeEventListener("keydown", onGlobalKeyDown, true);
        }
        removeVue();
    }

    return {
        syncVue,
        removeVue,
        drawCanvas,
        handleMouseMove,
        handleMouseDown,
        dispose,
    };
}
