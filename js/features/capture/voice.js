// js/features/capture/voice.js
// Mic button for the quick-capture box. Speech becomes text in the box; the
// user checks it and presses "Log it". Voice never saves anything by itself.
//
// Recognition runs on the device (./voice-worker.js). The model is a one-time
// download the user agrees to first; the browser keeps it afterwards.

import { $, on, setVisible } from '../../core/dom.js';
import { log } from '../../core/log.js';
import { confirm } from '../../services/dialog.js';

const $log = log('voice');
const WORKER_URL = new URL('./voice-worker.js', import.meta.url);
const MIC_URL = new URL('./voice-mic.js', import.meta.url);
const MODEL_URL = new URL('./tinyasr/bn.tzf.gz', import.meta.url).href;
const CACHE = 'voice-model-v1'; // same as in voice-worker.js
/** A forgotten mic stops by itself. */
const MAX_MS = 90_000;

let inputEl, submitEl, micEl, statusEl;
/** @type {'idle'|'downloading'|'starting'|'listening'|'finishing'} */
let phase = 'idle';
let worker = null, ready = false, mic = null, timer = 0;
let recording = 0;   // id of the current recording; answers to older ones are ignored
let before = '';     // what was in the box when recording started

export function mountVoice(input, submit) {
    inputEl = input;
    submitEl = submit;
    micEl = $('#capture-mic');
    statusEl = $('#capture-voice-status');
    if (!micEl || !statusEl || !supported()) return;
    setVisible(micEl, true);
    on(micEl, 'click', () => {
        if (phase === 'idle') start();
        else if (phase === 'listening') stop();
    });
    // Switching away must not leave the mic on.
    on(document, 'visibilitychange', () => { if (document.hidden && phase === 'listening') stop(); });
}

/** Once the entries are saved, "check the amounts" no longer applies. */
export function clearVoiceMessage() {
    if (phase === 'idle' && statusEl) say('');
}

function supported() {
    return !!(navigator.mediaDevices?.getUserMedia && window.AudioWorkletNode &&
        window.WebAssembly && window.DecompressionStream && window.Worker);
}

// ---- recording -------------------------------------------------------------

async function start() {
    setPhase('starting');
    say('');
    if (!worker && !await downloaded()) {
        if (!await askToDownload()) return setPhase('idle');
        // The mic stays off until this is done; the box stays usable.
        setPhase('downloading');
        return loadWorker();
    }
    // Created before asking for the mic: Safari can keep a later one silent.
    const ctx = new AudioContext();
    let stream = null;
    try {
        ctx.resume();
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        await ctx.audioWorklet.addModule(MIC_URL);
        const node = new AudioWorkletNode(ctx, 'voice-mic');
        loadWorker();
        before = inputEl.value.trim();
        worker.postMessage({ type: 'start', id: ++recording });
        node.port.onmessage = (ev) => {
            if (phase === 'listening') worker?.postMessage({ type: 'audio', x: ev.data }, [ev.data.buffer]);
        };
        ctx.createMediaStreamSource(stream).connect(node);
        mic = { ctx, stream };
        timer = window.setTimeout(stop, MAX_MS);
        setPhase('listening');
        if (ready) say('Listening. Say the item and the amount, then tap the mic to finish.');
    } catch (err) {
        stream?.getTracks().forEach(t => t.stop());
        ctx.close();
        setPhase('idle');
        $log.warn('mic did not start', err);
        say(err?.name === 'NotAllowedError'
            ? 'The microphone is blocked. Allow it for this site in your browser’s settings, then try again.'
            : err?.name === 'NotFoundError' ? 'No microphone found.'
            : 'The microphone didn’t start. Please try again.');
    }
}

function stop() {
    if (phase !== 'listening') return;
    closeMic();
    setPhase('finishing');
    if (ready) say('Finishing…');
    worker.postMessage({ type: 'stop' });
}

function closeMic() {
    clearTimeout(timer);
    mic?.stream.getTracks().forEach(t => t.stop());
    mic?.ctx.close();
    mic = null;
}

// ---- model -----------------------------------------------------------------

async function downloaded() {
    try { return !!await (await caches.open(CACHE)).match(MODEL_URL); }
    catch (_) { return false; }
}

function askToDownload() {
    return confirm({
        title: 'Add expenses by voice?',
        message: 'This needs a one-time 38 MB download. Wi-Fi is best. ' +
            'You can speak Bangla, or Bangla mixed with English. Your voice stays on this device.',
        confirmText: 'Download'
    });
}

function loadWorker() {
    if (worker) return;
    ready = false;
    say(phase === 'downloading' ? 'Downloading voice…' : 'Getting voice ready. You can start speaking.');
    worker = new Worker(WORKER_URL, { type: 'module' });
    worker.onmessage = onWorkerMessage;
    worker.onerror = (ev) => fail(ev.message);
    worker.postMessage({ type: 'load' });
}

function onWorkerMessage({ data: m }) {
    if (m.type === 'progress') {
        say(`Downloading voice: ${Math.round(m.done * 100)}%`);
    } else if (m.type === 'ready') {
        ready = true;
        if (phase === 'downloading') {
            setPhase('idle');
            return say('Voice is ready. Tap the mic and speak.');
        }
        if (phase === 'listening') say('Listening. Say the item and the amount, then tap the mic to finish.');
        else if (phase === 'finishing') say('Finishing…');
    } else if (m.type === 'error') {
        fail(m.text);
    } else if (m.id === recording && phase !== 'idle') {
        if (m.text) inputEl.value = before ? `${before}\n${m.text}` : m.text;
        if (m.type === 'stopped') {
            setPhase('idle');
            say(m.text ? 'Check the amounts, then press Log it.' : 'I didn’t hear anything. Try again, closer to the mic.');
        }
    }
}

function fail(reason) {
    $log.warn('voice stopped', reason);
    closeMic();
    worker?.terminate();
    worker = null;
    ready = false;
    setPhase('idle');
    say('Voice stopped working. Check your connection and tap the mic to try again.');
}

// ---- ui --------------------------------------------------------------------

function setPhase(next) {
    phase = next;
    const busy = next === 'starting' || next === 'listening' || next === 'finishing';
    micEl.disabled = next !== 'idle' && next !== 'listening';
    micEl.classList.toggle('is-listening', next === 'listening');
    micEl.setAttribute('aria-pressed', String(next === 'listening'));
    micEl.setAttribute('aria-label', next === 'listening' ? 'Stop listening' : 'Speak your expenses');
    // The box is being written to; typing or saving half a sentence would lose words.
    inputEl.readOnly = busy;
    submitEl.disabled = busy;
}

function say(message) {
    statusEl.textContent = message;
    setVisible(statusEl, !!message);
}
