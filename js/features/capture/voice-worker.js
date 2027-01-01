// js/features/capture/voice-worker.js
// Runs TinyASR (./tinyasr/, WebAssembly) off the main thread: audio in, words
// out. Audio is never stored or sent anywhere.
//
// Messages in:  { type:'load' } once, then per recording { type:'start', id },
//               { type:'audio', x:Float32Array (16 kHz mono) }…, { type:'stop' }
// Messages out: progress { done:0..1 }, ready, text { id, text },
//               stopped { id, text }, error { text }
// Everything sent before the model is ready waits its turn, so the first words
// spoken while it loads are not lost.
//
// The TinyASR calls follow its web demo (github.com/dkaraush/tinyasr, Apache 2.0).

const DIR = new URL('./tinyasr/', import.meta.url);
/** Also read by voice.js to know whether the download already happened. */
const CACHE = 'voice-model-v1';
const TOTAL_BYTES = 35834382 + 1936861 + 881201;
const LANG = 'bn';

let x, memory, model = 0, session = 0, id = 0;
let words = [], open = [];
let received = 0;

const bytes = () => new Uint8Array(memory.buffer);

function readString(p) {
    if (!p) return '';
    const m = bytes();
    let end = p;
    while (m[end]) end++;
    return new TextDecoder().decode(m.slice(p, end));
}

function withBytes(data, use) {
    const p = x.tinyasr_alloc(data.length);
    bytes().set(data, p);
    try { return use(p, data.length); } finally { x.tinyasr_dealloc(p, data.length); }
}

/** Calls `make(errPtr, errLen)`; throws the library's own message if it returns 0. */
function orThrow(make, what) {
    const LEN = 512;
    const err = x.tinyasr_alloc(LEN);
    bytes()[err] = 0;
    const result = make(err, LEN);
    const message = readString(err);
    x.tinyasr_dealloc(err, LEN);
    if (!result) throw new Error(message || what);
    return result;
}

// ---- loading ---------------------------------------------------------------

async function getFile(name) {
    const url = new URL(name, DIR).href;
    const cache = self.caches ? await caches.open(CACHE).catch(() => null) : null;
    const hit = await cache?.match(url);
    const res = hit || await fetch(url);
    if (!res.ok) throw new Error(`${name}: ${res.status}`);

    const chunks = [];
    const reader = res.body.getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.length;
        if (!hit) postMessage({ type: 'progress', done: Math.min(1, received / TOTAL_BYTES) });
    }
    const blob = new Blob(chunks);
    // A full disk only means downloading again next time.
    if (!hit) await cache?.put(url, new Response(blob)).catch(() => {});

    // Some servers unpack .gz files themselves, so look at the bytes, not the name.
    const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
    if (head[0] !== 0x1f || head[1] !== 0x8b) return blob.arrayBuffer();
    return new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

async function load() {
    received = 0;
    let wasm = await getFile('tinyasr-relaxed.wasm');
    if (!WebAssembly.validate(wasm)) wasm = await getFile('tinyasr.wasm');
    const vad = new Uint8Array(await getFile('silero_vad.onnx.gz'));
    // Last, so that finding it in the cache means all of it is there.
    const weights = new Uint8Array(await getFile('bn.tzf.gz'));

    const { instance } = await WebAssembly.instantiate(wasm, { env: { now: () => performance.now() / 1000 } });
    x = instance.exports;
    memory = x.memory;
    model = withBytes(weights, (wp, wn) => withBytes(vad, (vp, vn) =>
        orThrow((e, n) => x.tinyasr_load(wp, wn, vp, vn, e, n), 'could not load the voice model')));
    postMessage({ type: 'ready' });
}

// ---- recognition -----------------------------------------------------------

const join = (list) => list.reduce((s, w) => s + (s && !w.join ? ' ' : '') + w.text, '');
const text = () => join([...words, ...open]).trim();

function take(json) {
    for (const e of JSON.parse(readString(json) || '[]')) {
        if (e.type === 'commit') { words.push(...e.words); open = []; }
        else if (e.type === 'replace') { words = e.words; open = []; }
        else if (e.type === 'partial') open = [...e.open, ...e.tail];
    }
}

function endSession() {
    if (session) x.tinyasr_session_free(session);
    session = 0;
}

async function handle(m) {
    if (m.type === 'load') await load();
    else if (!model) return;
    else if (m.type === 'start') {
        endSession();
        words = [];
        open = [];
        id = m.id;
        session = withBytes(new TextEncoder().encode(LANG + '\0'), (p) =>
            orThrow((e, n) => x.tinyasr_session_new(model, p, x.tinyasr_clock(), 0, 0, e, n), 'could not start listening'));
    } else if (m.type === 'audio' && session) {
        const size = m.x.length * 4;
        const p = x.tinyasr_alloc(size);
        new Float32Array(memory.buffer, p, m.x.length).set(m.x);
        take(x.tinyasr_session_push(session, p, m.x.length));
        x.tinyasr_dealloc(p, size);
        postMessage({ type: 'text', id, text: text() });
    } else if (m.type === 'stop' && session) {
        take(x.tinyasr_session_finish(session));
        endSession();
        postMessage({ type: 'stopped', id, text: text() });
    }
}

let queue = Promise.resolve();
self.onmessage = (ev) => {
    queue = queue.then(() => handle(ev.data)).catch((err) => {
        postMessage({ type: 'error', text: String(err?.message || err) });
    });
};
