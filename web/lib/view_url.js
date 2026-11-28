// Security & URL utilities for building safe ComfyUI /view URLs.
// Pure ES module (no side effects, no ComfyUI browser-only imports).

export const VALID_VIEW_TYPES = ["input", "output", "temp"];

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const DRIVE_LETTER_RE = /^[A-Za-z]:/;

/**
 * Validate a relative path or subfolder segment used in /view query params.
 * Rejects control characters, leading slashes, Windows drive letters, and
 * '.' / '..' traversal segments.
 */
export function isSafeViewPath(value, { allowEmpty = true } = {}) {
    if (typeof value !== "string") return false;
    if (value.length === 0) return allowEmpty;
    if (CONTROL_CHARS_RE.test(value)) return false;
    if (value.startsWith("/") || value.startsWith("\\")) return false;
    if (DRIVE_LETTER_RE.test(value)) return false;
    const segments = value.replace(/\\/g, "/").split("/");
    return segments.every((seg) => seg !== ".." && seg !== "." && seg.length > 0);
}

/**
 * Clamp directory type to ComfyUI's known /view folders.
 */
export function clampViewType(value) {
    return VALID_VIEW_TYPES.includes(value) ? value : "input";
}

/**
 * Parse a ComfyUI media widget value (string, annotated string, array, or object)
 * into { filename, type, subfolder }, or null if empty / placeholder.
 */
export function parseMediaValue(value) {
    if (!value) return null;
    if (Array.isArray(value) && value.length > 0) {
        value = value[0];
    }
    if (!value) return null;

    if (typeof value === "object") {
        let fn =
            value.filename || value.name || (value.file && value.file.name);
        if (!fn || typeof fn !== "string") return null;
        let subfolder = typeof value.subfolder === "string" ? value.subfolder : "";
        let type = typeof value.type === "string" && value.type ? value.type : "input";
        fn = fn.replace(/\\/g, "/");
        const slash = fn.lastIndexOf("/");
        if (slash >= 0) {
            const subPart = fn.slice(0, slash);
            subfolder = subfolder ? `${subfolder}/${subPart}` : subPart;
            fn = fn.slice(slash + 1);
        }
        return { filename: fn, type, subfolder };
    }

    let filename = String(value);
    if (
        !filename ||
        filename === "[object Object]" ||
        filename === "undefined" ||
        filename === "null" ||
        filename.toLowerCase() === "none"
    ) {
        return null;
    }

    let type = "input";
    const annotated = filename.match(/^(.*) \[(\w+)\]$/);
    if (annotated) {
        filename = annotated[1];
        type = annotated[2];
    }
    filename = filename.replace(/\\/g, "/");
    let subfolder = "";
    const slash = filename.lastIndexOf("/");
    if (slash >= 0) {
        subfolder = filename.slice(0, slash);
        filename = filename.slice(slash + 1);
    }
    return { filename, type, subfolder };
}

/**
 * Parse and validate a widget value into a safe /view URL.
 * Returns:
 *   - { empty: true } when no file is selected
 *   - { unsafe: true, info } when path validation fails
 *   - { baseUrl, url, info } when valid
 */
export function buildSafeViewUrl(value, apiObj = null, { forceRefresh = false } = {}) {
    const info = parseMediaValue(value);
    if (!info) {
        return { empty: true, unsafe: false, info: null, baseUrl: null, url: null };
    }

    const safeInfo = {
        filename: info.filename,
        type: clampViewType(info.type),
        subfolder: info.subfolder || "",
    };

    if (
        !isSafeViewPath(safeInfo.filename, { allowEmpty: false }) ||
        !isSafeViewPath(safeInfo.subfolder, { allowEmpty: true })
    ) {
        return { empty: false, unsafe: true, info: safeInfo, baseUrl: null, url: null };
    }

    const q = new URLSearchParams({
        filename: safeInfo.filename,
        type: safeInfo.type,
        subfolder: safeInfo.subfolder,
    });
    let baseUrl = null;
    if (apiObj && typeof apiObj.apiURL === "function") {
        try {
            baseUrl = apiObj.apiURL(`/view?${q}`);
        } catch {
            baseUrl = null;
        }
    }
    if (!baseUrl) {
        baseUrl = `/view?${q}`;
    }

    const url = forceRefresh ? `${baseUrl}&rand=${Date.now()}` : baseUrl;
    return { empty: false, unsafe: false, info: safeInfo, baseUrl, url };
}
