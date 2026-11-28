// Shared dual-frontend compatibility helpers for ComfyUI Classic Canvas & Nodes 2.0 (Vue).
// Pure ES module (no side effects, no ComfyUI browser-only imports).

export function isVueMode() {
    return typeof LiteGraph !== "undefined" && !!LiteGraph.vueNodesMode;
}

/**
 * Install safe `computedHeight` and `width` property descriptors on a custom widget.
 * - Vue mode: `computedHeight` returns undefined so WidgetLegacy falls back to computeSize.
 * - Classic mode: subtracts `resizeCornerSize` so bottom-right corner remains free for node resize.
 * - `width`: shields stale Vue-assigned width from breaking Classic drawWidgets.
 */
export function installWidgetDescriptors(
    widget,
    { node, minHeight, resizeCornerSize = 20, isVueModeFn = isVueMode },
) {
    if (!widget) return;

    let allocHeight;
    try {
        const chProp = Object.getOwnPropertyDescriptor(widget, "computedHeight");
        if (!chProp || chProp.configurable !== false) {
            Object.defineProperty(widget, "computedHeight", {
                configurable: true,
                get() {
                    if (isVueModeFn() || allocHeight == null) return undefined;
                    const nh = node?.size?.[1];
                    const box =
                        nh != null && this.y != null
                            ? Math.max(minHeight, nh - this.y)
                            : allocHeight;
                    return Math.max(0, box - resizeCornerSize);
                },
                set(v) {
                    allocHeight = v;
                },
            });
        }
    } catch {}

    try {
        const wProp = Object.getOwnPropertyDescriptor(widget, "width");
        if (!wProp || wProp.configurable !== false) {
            Object.defineProperty(widget, "width", {
                configurable: true,
                get: () => undefined,
                set: () => {},
            });
        }
    } catch {}
}

/**
 * Bridge `node.setDirtyCanvas` to `widget.triggerDraw()` when running in Nodes 2.0 Vue mode.
 */
export function installVueDirtyBridge(node, getWidget, isVueModeFn = isVueMode) {
    const origSetDirtyCanvas = node.setDirtyCanvas;
    let inTriggerDraw = false;
    node.setDirtyCanvas = function () {
        const r = origSetDirtyCanvas?.apply(this, arguments);
        if (isVueModeFn() && !inTriggerDraw) {
            inTriggerDraw = true;
            try {
                getWidget()?.triggerDraw?.();
            } finally {
                inTriggerDraw = false;
            }
        }
        return r;
    };
}

/**
 * Enforce minimum node dimensions across computeSize, onResize, and initial node.size.
 */
export function enforceNodeMinSize(node, minW, minH) {
    node.min_size = [minW, minH];

    const origComputeSize = node.computeSize;
    node.computeSize = function () {
        const sz = origComputeSize
            ? origComputeSize.apply(this, arguments)
            : [minW, minH];
        sz[0] = Math.max(sz[0] || 0, minW);
        sz[1] = Math.max(sz[1] || 0, minH);
        return sz;
    };

    const origOnResize = node.onResize;
    node.onResize = function (size) {
        if (size) {
            size[0] = Math.max(size[0], minW);
            size[1] = Math.max(size[1], minH);
        }
        return origOnResize?.apply(this, arguments);
    };
}

export function applyInitialNodeSize(node, minW, minH) {
    if (!node.size || node.size[0] < minW || node.size[1] < minH) {
        const computed = node.computeSize?.() || [minW, minH];
        node.setSize?.([
            Math.max(node.size?.[0] || 0, computed[0], minW),
            Math.max(node.size?.[1] || 0, computed[1], minH),
        ]);
    }
}

/**
 * Observer-driven Nodes 2.0 (Vue) layout & centering synchronizer.
 * Avoids 60 FPS DOM style thrashing inside draw(): applies layout only on mount,
 * DOM host change, or debounced ResizeObserver ticks.
 */
export function createVueLayoutSynchronizer({ node, isVueModeFn = isVueMode }) {
    let syncedCanvas = null;
    let syncedBody = null;
    let observer = null;
    let rafId = null;

    function applyLayout(canvas) {
        if (!isVueModeFn() || !canvas) return;
        const container = canvas.parentElement;
        if (!container) return;
        const body =
            canvas.closest?.('[data-testid^="node-body"]') ||
            canvas.closest?.(".lg-node-body");
        if (!body) return;

        const widgetsDiv =
            container.closest?.('[data-testid="node-widgets"]') ||
            container.closest?.(".lg-node-widgets");
        const slotsDiv =
            body.querySelector?.(":scope > .flex.min-w-0.justify-between") ||
            body.querySelector?.(":scope > div:has(.lg-slot--output)");

        if (slotsDiv) {
            slotsDiv.style.order = "10";
            slotsDiv.style.marginTop = "auto";
            slotsDiv.style.flexShrink = "0";
            slotsDiv.style.width = "100%";
            slotsDiv.style.display = "flex";
            slotsDiv.style.flexDirection = "column";
            slotsDiv.style.alignItems = "flex-end";
            slotsDiv.style.padding = "4px 8px 6px 8px";
            slotsDiv.style.boxSizing = "border-box";
            slotsDiv.style.zIndex = "5";

            const innerSlots =
                slotsDiv.querySelector?.(".flex.min-w-0.flex-col") || slotsDiv;
            if (innerSlots && innerSlots !== slotsDiv) {
                innerSlots.style.alignItems = "flex-end";
                innerSlots.style.width = "100%";
            }
        }

        if (widgetsDiv) {
            widgetsDiv.style.flex = "1 1 0%";
            widgetsDiv.style.minHeight = "0";

            let customRow = container;
            while (customRow && customRow.parentElement !== widgetsDiv) {
                customRow = customRow.parentElement;
            }
            if (customRow && customRow.parentElement === widgetsDiv) {
                const rows = Array.from(widgetsDiv.children);
                const customRowIndex = rows.indexOf(customRow);
                if (customRowIndex !== -1) {
                    const templateRows = rows
                        .map((_, idx) =>
                            idx === customRowIndex ? "1fr" : "min-content",
                        )
                        .join(" ");
                    if (widgetsDiv.style.gridTemplateRows !== templateRows) {
                        widgetsDiv.style.gridTemplateRows = templateRows;
                    }
                    customRow.style.height = "100%";
                    customRow.style.alignSelf = "stretch";
                }
            }
        }

        const widgetWrapper = container.parentElement;
        if (widgetWrapper) {
            widgetWrapper.style.height = "100%";
            widgetWrapper.style.width = "100%";
            widgetWrapper.style.display = "flex";
            widgetWrapper.style.flexDirection = "column";
            widgetWrapper.style.justifyContent = "center";
            widgetWrapper.style.alignItems = "center";
        }

        const nodeWidget = container.closest?.('[data-testid="node-widget"]');
        if (nodeWidget) {
            nodeWidget.style.height = "100%";
            nodeWidget.style.alignSelf = "stretch";
        }

        container.style.display = "flex";
        container.style.flexDirection = "column";
        container.style.justifyContent = "center";
        container.style.alignItems = "center";
        container.style.marginLeft = "0px";
        container.style.marginRight = "0px";
        container.style.width = "100%";
        container.style.boxSizing = "border-box";

        canvas.style.position = "relative";
        canvas.style.margin = "auto";
        canvas.style.top = "0px";
        canvas.style.left = "0px";

        if (syncedBody !== body) {
            observer?.disconnect?.();
            observer = null;
            syncedBody = body;
            if (typeof ResizeObserver !== "undefined") {
                observer = new ResizeObserver(() => {
                    if (!isVueModeFn() || rafId != null) return;
                    const schedule =
                        typeof requestAnimationFrame === "function"
                            ? requestAnimationFrame
                            : (fn) => setTimeout(fn, 0);
                    rafId = schedule(() => {
                        rafId = null;
                        if (syncedCanvas) applyLayout(syncedCanvas);
                    });
                });
                observer.observe(body);
                node._vueLayoutResizeObserver = observer;
            }
        }
    }

    function syncIfNeeded(ctx) {
        if (!isVueModeFn()) return;
        const canvas = ctx?.canvas;
        if (!canvas) return;
        if (syncedCanvas === canvas && syncedBody && syncedBody.isConnected !== false) {
            return;
        }
        syncedCanvas = canvas;
        applyLayout(canvas);
    }

    function dispose() {
        if (rafId != null && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(rafId);
            rafId = null;
        }
        observer?.disconnect?.();
        observer = null;
        if (node) {
            node._vueLayoutResizeObserver = null;
        }
        syncedCanvas = null;
        syncedBody = null;
    }

    return { syncIfNeeded, applyLayout, dispose };
}

/**
 * Manage stock preview widget cleanup and cancelable deferred timers.
 */
export function createTimerTracker() {
    const timers = new Set();
    const rafs = new Set();

    function setTimeoutSafe(fn, delay) {
        const id = setTimeout(() => {
            timers.delete(id);
            fn();
        }, delay);
        timers.add(id);
        return id;
    }

    function requestAnimationFrameSafe(fn) {
        if (typeof requestAnimationFrame !== "function") {
            return setTimeoutSafe(fn, 0);
        }
        const id = requestAnimationFrame(() => {
            rafs.delete(id);
            fn();
        });
        rafs.add(id);
        return id;
    }

    function clearAll() {
        for (const id of timers) clearTimeout(id);
        timers.clear();
        if (typeof cancelAnimationFrame === "function") {
            for (const id of rafs) cancelAnimationFrame(id);
        }
        rafs.clear();
    }

    return { setTimeoutSafe, requestAnimationFrameSafe, clearAll };
}

/**
 * Determine whether a node should handle global keyboard shortcuts.
 */
export function isNodeKeyboardActive(node, state, appObj) {
    if (!node?.graph || (appObj?.graph && node.graph !== appObj.graph)) {
        return false;
    }

    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    if (activeEl) {
        const tag = activeEl.tagName;
        if (
            tag === "INPUT" ||
            tag === "TEXTAREA" ||
            tag === "SELECT" ||
            activeEl.isContentEditable
        ) {
            return false;
        }
    }

    if (
        appObj?.canvas?.node_over === node ||
        state?.helpHovered ||
        state?.helpBadgeHovered ||
        state?.helpOpen ||
        state?.hoverBtn
    ) {
        return true;
    }

    if (node.is_selected) return true;
    if (appObj?.canvas?.current_node === node) return true;
    if (appObj?.canvas?.selected_node === node) return true;

    const sel = appObj?.canvas?.selected_nodes;
    if (sel) {
        if (typeof sel.has === "function") {
            if (sel.has(node.id) || sel.has(String(node.id)) || sel.has(node)) {
                return true;
            }
        } else if (Array.isArray(sel)) {
            if (
                sel.includes(node) ||
                sel.includes(node.id) ||
                sel.includes(String(node.id))
            ) {
                return true;
            }
        } else if (typeof sel === "object") {
            if (sel[node.id] || sel[String(node.id)]) return true;
        }
    }

    if (
        typeof window !== "undefined" &&
        window.__referenceLoaderActiveNode === node.id &&
        appObj?.canvas?.current_node === node
    ) {
        return true;
    }

    return false;
}
