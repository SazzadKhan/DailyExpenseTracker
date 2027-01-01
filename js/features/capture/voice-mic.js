// js/features/capture/voice-mic.js
// AudioWorklet: the microphone at the device's own rate → 16 kHz mono pieces of
// 40 ms, which is what the recogniser expects. (Asking the browser for 16 kHz
// directly gives silence on some devices.) Resampling follows the TinyASR web
// demo (github.com/dkaraush/tinyasr, Apache 2.0).

const RATE = 16000;
const PIECE = 640;

registerProcessor('voice-mic', class extends AudioWorkletProcessor {
    constructor() {
        super();
        this.step = sampleRate / RATE;
        this.pos = 0;
        this.lastRaw = 0;
        this.lastSmooth = 0;
        this.out = [];
    }

    process(inputs) {
        const raw = inputs[0][0];
        if (!raw) return true;
        const n = raw.length;
        const smooth = new Float32Array(n);
        for (let i = 0; i < n; i++) {
            const before = i > 0 ? raw[i - 1] : this.lastRaw;
            const after = i + 1 < n ? raw[i + 1] : raw[i];
            smooth[i] = this.step >= 2 ? (before + raw[i] + after) / 3 : raw[i];
        }
        let t = this.pos;
        while (t < n - 1) {
            const k = Math.floor(t);
            const a = k < 0 ? this.lastSmooth : smooth[k];
            this.out.push(a + (smooth[k + 1] - a) * (t - k));
            t += this.step;
        }
        this.pos = t - n;
        this.lastRaw = raw[n - 1];
        this.lastSmooth = smooth[n - 1];
        if (this.out.length >= PIECE) {
            const piece = Float32Array.from(this.out);
            this.out = [];
            this.port.postMessage(piece, [piece.buffer]);
        }
        return true;
    }
});
