// Shared Web Audio utilities: AudioContext recovery, safe decoding, strided peaks,
// and byte-bounded media fetching.
// Pure ES module (no side effects, no ComfyUI browser-only imports).

export const WAVEFORM_MAX_FILE_BYTES = 250 * 1024 * 1024; // 250 MB

let sharedAudioCtx = null;

export function getAudioContext() {
    if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
        const AudioCtx =
            typeof window !== "undefined"
                ? window.AudioContext || window.webkitAudioContext
                : null;
        if (AudioCtx) {
            sharedAudioCtx = new AudioCtx();
        }
    }
    if (sharedAudioCtx && sharedAudioCtx.state === "suspended") {
        sharedAudioCtx.resume().catch(() => {});
    }
    return sharedAudioCtx;
}

export function decodeAudioDataSafe(ctx, arrayBuffer) {
    return new Promise((resolve, reject) => {
        try {
            const slice = arrayBuffer.slice(0);
            const p = ctx.decodeAudioData(
                slice,
                (decoded) => resolve(decoded),
                (err) => reject(err),
            );
            if (p && typeof p.then === "function") {
                p.then(resolve).catch(reject);
            }
        } catch (e) {
            reject(e);
        }
    });
}

/**
 * Compute normalized peak amplitudes across `numBuckets` using strided sampling
 * so multi-hour audio never stalls the UI thread.
 */
export function computePeaks(audioBuffer, numBuckets = 200) {
    if (!audioBuffer || typeof audioBuffer.getChannelData !== "function") {
        return new Float32Array(0);
    }
    const rawData = audioBuffer.getChannelData(0);
    const length = rawData.length;
    if (!length || numBuckets <= 0) return new Float32Array(0);
    const bucketSize = Math.max(1, Math.floor(length / numBuckets));
    const step = Math.max(1, Math.floor(bucketSize / 300));
    const peaks = new Float32Array(numBuckets);

    for (let i = 0; i < numBuckets; i++) {
        const start = i * bucketSize;
        if (start >= length) break;
        const end = Math.min(start + bucketSize, length);
        let max = 0;
        for (let j = start; j < end; j += step) {
            const val = Math.abs(rawData[j]);
            if (val > max) max = val;
        }
        peaks[i] = max;
    }
    return peaks;
}

/**
 * Fetch an ArrayBuffer while enforcing `maxBytes` on both Content-Length header
 * (canceling stream early) and the decoded body byteLength (handling chunked transfer).
 */
export async function fetchBoundedArrayBuffer(
    url,
    { maxBytes = WAVEFORM_MAX_FILE_BYTES, fetchImpl = globalThis.fetch } = {},
) {
    const res = await fetchImpl(url);
    if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
    }
    const contentLength = Number(res.headers?.get?.("content-length")) || 0;
    if (maxBytes > 0 && contentLength > maxBytes) {
        res.body?.cancel?.();
        throw new Error(`File exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
    }
    const arrayBuffer = await res.arrayBuffer();
    if (maxBytes > 0 && arrayBuffer.byteLength > maxBytes) {
        throw new Error(`File exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
    }
    return arrayBuffer;
}
