// tests/app-harness.js
// Boots the REAL app (index.html + js/main.js) in throwaway iframes against an
// in-memory Google, so tests can act out things that are painful by hand:
// closing the tab mid-save, going offline, a second phone, a second tab.
//
// Nothing here touches the browser's real localStorage or the network: each
// "device" gets its own storage object, and Google is a FakeGoogle instance.

const ROOT = new URL('../', import.meta.url);

export const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export async function until(check, what, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
        await sleep(10);
    }
}

// ===== Storage: one per device, shared by that device's tabs =================

class FakeStorage {
    #map = new Map();
    get length() { return this.#map.size; }
    key(i) { return [...this.#map.keys()][i] ?? null; }
    getItem(k) { return this.#map.has(String(k)) ? this.#map.get(String(k)) : null; }
    setItem(k, v) {
        // Like a browser: a full storage still accepts a value that got smaller.
        if (this.full && String(v).length > (this.getItem(k) ?? '').length) {
            throw new DOMException('full', 'QuotaExceededError');
        }
        this.#map.set(String(k), String(v));
        this.onchange?.(String(k), String(v));
    }
    removeItem(k) { this.#map.delete(String(k)); this.onchange?.(String(k), null); }
}

// ===== Google: Sheets v4 + Drive v3 + userinfo, in memory ====================

const HEADERS = ['id', 'date', 'category', 'subcategory', 'amount', 'description', 'currency', 'timestamp', 'type'];
const colIndex = (letter) => letter.charCodeAt(0) - 65;

export class FakeGoogle {
    constructor() {
        this.online = true;
        /** @type {Map<string, {name:string, owner:string, tabs:Record<string, any[][]>}>} */
        this.files = new Map();
        this.rules = [];
        this.requests = [];
        this.nextId = 1;
    }

    /** Seed the account's spreadsheet. */
    seed(email, expenses = [], meta = {}) {
        const id = `sheet${this.nextId++}`;
        this.files.set(id, {
            name: `Daily Expense Tracker - ${email}`,
            owner: email,
            tabs: {
                Expenses: [HEADERS, ...expenses.map(e => HEADERS.map(h => e[h] ?? ''))],
                Meta: Object.entries(meta).map(([k, v]) => [k, JSON.stringify(v)])
            }
        });
        return id;
    }

    /** Expense rows of an account's sheet, as objects. */
    rows(email) {
        const file = [...this.files.values()].find(f => f.name.endsWith(` - ${email}`));
        return (file?.tabs.Expenses.slice(1) || [])
            .filter(r => r && r.some(c => c !== ''))
            .map(r => Object.fromEntries(HEADERS.map((h, i) => [h, r[i] ?? ''])));
    }

    meta(email, key) {
        const file = [...this.files.values()].find(f => f.name.endsWith(` - ${email}`));
        const row = file?.tabs.Meta.find(r => r[0] === key);
        return row ? JSON.parse(row[1]) : null;
    }

    /**
     * Interfere with matching requests.
     *   { on, status }            answer with an HTTP error, do nothing
     *   { on, dropReply: true }   do the work, but the answer never arrives
     *   { on, hang: true }        never answer, do nothing
     *   { on, before: fn }        await fn() first, then handle normally
     */
    interfere(rule) {
        this.rules.push(rule);
        return () => { this.rules = this.rules.filter(r => r !== rule); };
    }

    async fetch(url, opts = {}) {
        const method = opts.method || 'GET';
        const line = `${method} ${decodeURIComponent(String(url))}`;
        await sleep(1);
        if (!this.online) throw new TypeError('Failed to fetch');
        this.requests.push(line);
        const rule = this.rules.find(r => r.on.test(line));
        if (rule?.hang) return new Promise((_, reject) => {
            opts.signal?.addEventListener('abort', () => reject(opts.signal.reason));
        });
        if (rule?.status) return reply(rule.status, { error: 'injected' });
        if (rule?.before) await rule.before();
        const user = /^Bearer token:(.*)$/.exec(opts.headers?.Authorization)?.[1];
        const result = this.#handle(method, new URL(url), opts.body ? JSON.parse(opts.body) : null, user);
        if (rule?.dropReply) throw new TypeError('Failed to fetch');
        return result;
    }

    #handle(method, url, body, user) {
        const path = decodeURIComponent(url.pathname);
        if (url.host === 'www.googleapis.com' && path === '/oauth2/v3/userinfo') {
            return reply(200, { email: user, name: user, sub: user });
        }
        if (path === '/drive/v3/files') {
            const name = /name='([^']*)'/.exec(url.searchParams.get('q'))[1];
            const files = [...this.files].filter(([, f]) => f.name === name && f.owner === user).map(([id, f]) => ({ id, name: f.name }));
            return reply(200, { files: files.slice(0, 1) });
        }
        if (path === '/v4/spreadsheets' && method === 'POST') {
            const id = `sheet${this.nextId++}`;
            this.files.set(id, { name: body.properties.title, owner: user, tabs: { Expenses: [], Meta: [] } });
            return reply(200, { spreadsheetId: id });
        }

        const m = /^\/v4\/spreadsheets\/([^/:]+)(.*)$/.exec(path);
        const file = m && this.files.get(m[1]);
        if (!file || file.owner !== user) return reply(404, { error: 'not found' });
        const rest = m[2];

        if (rest === '') {
            return reply(200, {
                spreadsheetId: m[1],
                sheets: Object.keys(file.tabs).map((title, sheetId) => ({ properties: { title, sheetId } }))
            });
        }
        if (rest === ':batchUpdate') {
            for (const r of body.requests) {
                if (r.addSheet) file.tabs[r.addSheet.properties.title] = [];
                if (r.deleteDimension) {
                    const { sheetId, startIndex, endIndex } = r.deleteDimension.range;
                    Object.values(file.tabs)[sheetId].splice(startIndex, endIndex - startIndex);
                }
            }
            return reply(200, {});
        }
        if (rest === '/values:batchUpdate') {
            for (const d of body.data) this.#write(file, d.range, d.values);
            return reply(200, {});
        }

        const v = /^\/values\/(.+?)(:append|:clear)?$/.exec(rest);
        if (!v) return reply(400, { error: `unhandled ${method} ${path}` });
        const [, range, verb] = v;
        if (verb === ':append') {
            const rows = file.tabs[range.split('!')[0]];
            while (rows.length && !(rows.at(-1) || []).some(c => c !== '')) rows.pop();
            rows.push(...body.values.map(r => [...r]));
            return reply(200, {});
        }
        if (verb === ':clear') {
            const { rows, r1, r2 } = this.#range(file, range);
            for (let i = r1; i <= Math.min(r2, rows.length - 1); i++) rows[i] = [];
            return reply(200, {});
        }
        if (method === 'PUT') { this.#write(file, range, body.values); return reply(200, {}); }

        const { rows, r1, r2, c1, c2 } = this.#range(file, range);
        const values = rows.slice(r1, r2 + 1).map(r => (r || []).slice(c1, c2 + 1));
        while (values.length && !values.at(-1).some(c => c !== '')) values.pop();
        return reply(200, values.length ? { values } : {});
    }

    #range(file, a1) {
        const [tab, ref] = a1.split('!');
        const m = /^([A-Z]?)(\d*)(?::([A-Z]?)(\d*))?$/.exec(ref);
        return {
            rows: file.tabs[tab],
            c1: m[1] ? colIndex(m[1]) : 0,
            r1: m[2] ? Number(m[2]) - 1 : 0,
            c2: m[3] ? colIndex(m[3]) : (m[1] && !m[3] ? colIndex(m[1]) : 25),
            r2: m[4] ? Number(m[4]) - 1 : Infinity
        };
    }

    #write(file, a1, values) {
        const { rows, r1 } = this.#range(file, a1);
        values.forEach((row, i) => {
            while (rows.length <= r1 + i) rows.push([]);
            rows[r1 + i] = [...row];
        });
    }
}

function reply(status, body) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// ===== Device: opens the app like a browser would ============================

export class Device {
    static #count = 0;

    constructor(google) {
        this.google = google;
        this.name = `device${++Device.#count}`;
        this.local = new FakeStorage();
        this.tabs = [];
        this.local.onchange = (key, newValue) => this.#broadcast(key, newValue);
        /** Who Google says is signed in to this browser; null = no Google session. */
        this.googleUser = null;
        /** Set to a promise to make Google's sign-in answer late. */
        this.signInDelay = null;
        /** False = Google's sign-in script can't load (offline start). */
        this.gisLoads = true;
    }

    get(key) { return JSON.parse(this.local.getItem(key) ?? 'null'); }
    put(key, value) { this.local.setItem(key, typeof value === 'string' ? value : JSON.stringify(value)); }

    /** Put the device in the state left behind by an earlier signed-in visit. */
    signedInBefore(email, expenses = []) {
        this.googleUser = email;
        this.put('authMode', 'google');
        this.put('lastSignedInEmail', email);
        this.put(`cloudMigrated:${email}`, '1');
        this.put('auth.profile', { email, name: email, sub: email });
        this.put('expenses', expenses);
        this.put('lastSyncTime', new Date(Date.now() - 60_000).toISOString());
        return this;
    }

    #broadcast(key, newValue) {
        // Like a browser: only the *other* tabs of the same device hear about it.
        for (const tab of this.tabs) {
            if (tab.win === this.writer) continue;
            setTimeout(() => tab.win?.dispatchEvent(new tab.win.StorageEvent('storage', { key, newValue })), 0);
        }
    }

    /** @param {FakeStorage} [session] a closed tab's `session`, to act out a reload */
    async open(session = new FakeStorage()) {
        const device = this;
        const html = (await (await fetch(new URL('index.html', ROOT))).text())
            .replace(/<script src="https:[^>]*><\/script>/g, '')
            .replace(/<link href="https:[^>]*>/g, '')
            .replace('<head>', `<head><base href="${ROOT}"><script>parent.__installFakes(window)</` + 'script>');

        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:absolute;left:-9999px;width:1100px;height:800px';

        window.__installFakes = (win) => {
            const local = new Proxy(this.local, {
                get(t, p) {
                    const v = t[p];
                    if (typeof v !== 'function') return v;
                    return (...a) => { device.writer = win; try { return v.apply(t, a); } finally { device.writer = null; } };
                }
            });
            const realLocks = win.navigator.locks;
            Object.defineProperty(win, 'localStorage', { value: local });
            Object.defineProperty(win, 'sessionStorage', { value: session });
            // Real locks are per-browser; keep separate fake devices independent.
            Object.defineProperty(win.navigator, 'locks', {
                value: { request: (n, ...a) => realLocks.request(`${device.name}:${n}`, ...a) }
            });
            win.fetch = (u, o) => device.google.fetch(u, o);
            win.charts = {};
            win.Chart = class { constructor(ctx, cfg) { win.charts[ctx.canvas.id] = cfg; } destroy() {} };
            if (device.gisLoads) {
                win.google = { accounts: { oauth2: {
                    revoke() {},
                    initTokenClient: (cfg) => ({
                        async requestAccessToken() {
                            await device.signInDelay;
                            if (!device.googleUser || !device.google.online) return cfg.error_callback({ type: 'no_session' });
                            cfg.callback({ access_token: `token:${device.googleUser}`, expires_in: '3600' });
                        }
                    })
                } } };
            }
        };
        frame.srcdoc = html;
        document.body.appendChild(frame);
        const tab = new Tab(device, frame, session);
        await until(() => frame.contentWindow.__store, 'app to boot');
        this.tabs.push(tab);
        return tab;
    }
}

class Tab {
    constructor(device, frame, session) { this.device = device; this.frame = frame; this.session = session; }
    get win() { return this.frame.contentWindow; }
    get doc() { return this.frame.contentDocument; }

    /** The app's own module instance, e.g. module('js/features/expenses/actions.js'). */
    module(path) { return this.win.eval(`import(${JSON.stringify(new URL(path, ROOT).href)})`); }

    expenses() { return this.win.__store.getState().expenses; }
    click(selector) { this.doc.querySelector(selector).click(); }
    pill() { return this.doc.querySelector('#sync-status').textContent; }
    synced() { return until(() => /Synced/.test(this.pill()), 'the "Synced" status'); }

    async add(description, amount, extra = {}) {
        const actions = await this.module('js/features/expenses/actions.js');
        const r = actions.add({
            id: extra.id || `id-${description}`, date: '2026-01-10', category: 'Shopping',
            subcategory: 'Other', amount, description, ...extra
        });
        if (!r.ok) throw new Error(r.error);
        return r.expense;
    }

    /** Sign in with Google as `email`, from whichever button is showing. */
    async signIn(email) {
        await this.ready();
        this.device.googleUser = email;
        const landing = this.doc.querySelector('#landing-overlay');
        this.click(landing.hidden ? '#signin-btn' : '#landing-signin-btn');
    }
    ready() { return until(() => !this.doc.body.classList.contains('auth-pending'), 'sign-in check to finish'); }

    async pull() { await (await this.module('js/features/sync/index.js')).pullFromCloud(); }

    async importCSV(text) {
        const csv = await this.module('js/features/expenses/csv.js');
        csv.importFromCSV(new this.win.File([text], 'import.csv', { type: 'text/csv' }));
    }
    async exportCSV() {
        const csv = await this.module('js/features/expenses/csv.js');
        let href;
        this.win.HTMLAnchorElement.prototype.click = function () { href = this.href; };
        csv.exportToCSV();
        return decodeURIComponent(href.slice(href.indexOf(',') + 1));
    }

    /** Wait for an in-app dialog whose text matches, then answer it. */
    async answer(textRe, role) {
        const dlg = await until(() => this.dialog(textRe), `dialog ${textRe}`);
        dlg.querySelector(`[data-role="${role}"]`).click();
        await until(() => !dlg.isConnected || !dlg.closest('.open'), 'dialog to close');
    }
    dialog(textRe = /./) {
        return [...this.doc.querySelectorAll('.app-dialog')]
            .find(d => textRe.test(d.textContent) && d.parentElement.classList.contains('open')) || null;
    }

    /** Close the tab abruptly, the way a user does. */
    close() {
        this.device.tabs = this.device.tabs.filter(t => t !== this);
        this.frame.remove();
    }
}
