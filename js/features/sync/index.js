import { store } from '../../core/store.js';
import { EVENTS } from '../../core/events.js';
import { $ } from '../../core/dom.js';
import { normalizeDateString } from '../../core/format.js';
import { DEFAULT_CATEGORIES, STORAGE_KEYS } from '../../core/constants.js';
import { storage } from '../../services/storage.js';
import { log } from '../../core/log.js';
import { getQueue, saveQueue, enqueue, dequeue, deviceAccount } from './queue.js';
import { saveExpenses, saveSettings as persistSettings, saveCategories as persistCategories } from '../../services/local-store.js';
import { dialog } from '../../services/dialog.js';
import { showToast } from '../../core/toast.js';
import { resolveConflictQueue, replayChanges, mergeCategories } from './sync.model.js';

const $log = log('sync');

const AUTO_PULL_INTERVAL_MS = 5 * 60 * 1000;

/** Edit/delete rows one by one up to this many; rewrite the sheet beyond it. */
const MAX_ROW_EDITS = 10;

/** @type {Date|null} */
let lastSyncTime = (() => {
    try {
        const raw = localStorage.getItem(STORAGE_KEYS.LAST_SYNC_TIME);
        return raw ? new Date(raw) : null;
    } catch (_) {
        return null;
    }
})();

function setLastSyncTime(date) {
    lastSyncTime = date;
    try {
        if (date) {
            localStorage.setItem(STORAGE_KEYS.LAST_SYNC_TIME, date.toISOString());
        } else {
            localStorage.removeItem(STORAGE_KEYS.LAST_SYNC_TIME);
        }
    } catch (_) {}
}

/**
 * One conversation with the sheet at a time, across all tabs of this browser.
 * Otherwise a pull and a save can both write the same new row.
 * Never wait for the user in here: that would freeze every other tab.
 */
let lastInLine = Promise.resolve();
export function withSyncLock(fn) {
    if (navigator.locks) return navigator.locks.request('expense-sync', fn);
    const run = lastInLine.then(fn);
    lastInLine = run.catch(() => {});
    return run;
}

/** Is this tab connected to the account that this device's data belongs to? */
const inStep = () => storage.isCloud() && storage.account === deviceAccount();

export function getLastSyncTime() { return lastSyncTime; }

/**
 * Render the `#sync-status` pill.
 * @param {'syncing'|'synced'|'error'|'offline'|''} status
 */
export function updateSyncStatus(status) {
    const el = $('#sync-status');
    if (!el) return;
    el.className = 'sync-status';
    el.hidden = false;
    switch (status) {
        case 'syncing':
            el.innerHTML = '🔄 Syncing…';
            el.classList.add('syncing');
            break;
        case 'synced': {
            const time = lastSyncTime ? lastSyncTime.toLocaleTimeString() : 'now';
            el.innerHTML = `☁️ Synced ${time}`;
            el.classList.add('synced');
            break;
        }
        case 'error':
            el.innerHTML = '⚠️ Sync failed';
            el.classList.add('error');
            break;
        case 'offline':
            el.innerHTML = '📴 Local only';
            el.classList.add('offline');
            break;
        default:
            el.innerHTML = '';
            el.hidden = true;
    }
}

/**
 * Sync a change the user just made. It is remembered first, then sent, and
 * forgotten only when the sheet has it. Never rejects.
 * @param {object|object[]} changes  queue item(s), see SyncQueueItem
 * @param {() => Promise<any>} [send]  sends exactly this change; leave out for
 *   bulk changes, which are merged into the sheet in one go.
 */
export async function syncChange(changes, send) {
    const queued = enqueue([].concat(changes));
    if (!queued.length || !storage.isCloud()) return;
    const mine = queued[0].key;

    const sent = send && await withSyncLock(async () => {
        // Older changes go first, and a pull may already have delivered this one,
        // even if it couldn't tell (`tried`): then only another pull can check.
        const next = getQueue()[0];
        if (!inStep() || next?.key !== mine || next.tried) return false;
        try {
            await send();
            dequeue(queued);
            return true;
        } catch (err) {
            $log.warn('save did not reach the sheet; will retry', err);
            return false;
        }
    });
    if (!sent) await pull({ needed: () => getQueue().some(i => i.key === mine) });
}

/** Pull from the cloud, merging in every change that hasn't been sent yet. */
export function pullFromCloud() {
    return pull({ announce: true });
}

/** Pulls in this tab take turns, so one can't replace another's open question. */
let lastPull = Promise.resolve();
function pull(opts) {
    lastPull = lastPull.then(() => pullAndAsk(opts)).catch(err => $log.error('pull failed', err));
    return lastPull;
}

const NEEDS_ANSWER = Symbol('needs answer');

/**
 * Pull; if that turns up conflicts, let go of the sheet, ask the user, and pull
 * again with the answers. A question whose facts changed meanwhile is asked anew.
 */
async function pullAndAsk(opts) {
    /** @type {Map<string, boolean>} */
    const answers = new Map();
    const question = (q, item) => `${item.key} ${q.message}`;
    const answer = (q, item) => {
        if (!answers.has(question(q, item))) throw NEEDS_ANSWER;
        return answers.get(question(q, item));
    };
    const ask = async (q, item) => {
        if (!answers.has(question(q, item))) answers.set(question(q, item), await dialog.confirm(q));
        return answers.get(question(q, item));
    };
    for (;;) {
        const conflict = await withSyncLock(() => pullOnce(opts, answer));
        if (!conflict) return;
        await resolveConflictQueue(conflict.remote, conflict.queue, lastSyncTime, ask);
    }
}

/**
 * Only call while holding the sync lock.
 * @returns {Promise<{remote:any[], queue:any[]}|void>} the conflicts to ask about, if any
 */
async function pullOnce({ announce = false, needed = () => true }, answer) {
    if (!inStep() || !needed()) return;
    const account = storage.account;
    const stillOurs = () => inStep() && storage.account === account;
    updateSyncStatus('syncing');

    try {
        const data = await storage.pullAll();
        if (data) {
            const incoming = Array.isArray(data.expenses) ? data.expenses : [];
            const remote = incoming.map(exp => {
                if (exp.date) exp.date = normalizeDateString(exp.date);
                return exp;
            });

            const queue = getQueue();
            let merged = remote;
            try {
                if (queue.length) merged = await resolveConflictQueue(remote, queue, lastSyncTime, answer);
            } catch (err) {
                if (err === NEEDS_ANSWER && stillOurs()) return { remote, queue };
                if (err !== NEEDS_ANSWER) throw err;
            }

            // Signed out or switched account while we were reading.
            if (!stillOurs()) return;

            // Reading takes time. Whatever the user did meanwhile is newer than
            // `merged`, so put it on top; it gets sent on its own.
            const unsent = getQueue();
            const handled = new Set(queue.map(i => i.key));
            const expenses = replayChanges(merged, unsent.filter(i => !handled.has(i.key)));

            const local = store.getState();
            const settings = isFilled(data.settings) && !unsent.some(i => i.action === 'settings')
                ? { ...local.settings, ...data.settings }
                : local.settings;
            const categories = pickCategories(data.categories, local.categories, unsent);

            saveExpenses(expenses);
            persistSettings(settings);
            persistCategories(categories);
            store.update({ expenses, settings, categories },
                EVENTS.EXPENSES_CHANGED, EVENTS.SETTINGS_CHANGED, EVENTS.CATEGORIES_CHANGED);

            if (queue.length) saveQueue(unsent.map(i => (handled.has(i.key) ? { ...i, tried: true } : i)));
            if (settings === local.settings) await storage.saveSettings(settings);
            if (categories !== data.categories) await storage.saveCategories(categories);
            await writeChanges(remote, merged);
            if (!stillOurs()) return;
            dequeue(queue); // Only safe once the sheet has all of it.
            if (queue.length && announce) showToast('Offline sync resolved successfully!');
        }

        setLastSyncTime(new Date());
        updateSyncStatus('synced');
    } catch (err) {
        $log.error('pull failed', err);
        if (stillOurs()) updateSyncStatus('error');
    }
}

const isFilled = (obj) => !!obj && Object.keys(obj).length > 0;

function pickCategories(remote, local, unsent) {
    const changes = unsent.filter(i => i.action === 'categories');
    let picked = remote;
    if (!isFilled(remote) || changes.some(i => !i.merge)) picked = local;
    else if (changes.length) picked = mergeCategories(remote, local);
    return picked.Income
        ? picked
        : { ...picked, Income: structuredClone(DEFAULT_CATEGORIES.Income) };
}

/**
 * Bring the sheet from `remote` to `merged`, touching only the rows that
 * differ, so a row another device adds in the meantime is left alone.
 */
async function writeChanges(remote, merged) {
    const untouched = new Set(remote);
    const remoteIds = new Set(remote.map(e => String(e.id)));
    const mergedIds = new Set(merged.map(e => String(e.id)));
    const edited  = merged.filter(e => remoteIds.has(String(e.id)) && !untouched.has(e));
    const deleted = remote.filter(e => !mergedIds.has(String(e.id)));
    const added   = merged.filter(e => !remoteIds.has(String(e.id)));

    if (edited.length + deleted.length > MAX_ROW_EDITS) {
        await storage.replaceAllExpenses(merged);
        return;
    }
    for (const e of edited)  await storage.updateExpense(e);
    for (const e of deleted) await storage.deleteExpense(e.id);
    if (added.length) await storage.addExpenses(added);
}

/** Overwrite the sheet with this device's data (Profile → "Push to sheet"). */
export function pushAllToCloud() {
    return withSyncLock(async () => {
        if (!inStep()) return;
        updateSyncStatus('syncing');
        try {
            const queue = getQueue();
            const { expenses, settings, categories } = store.getState();
            await storage.pushAll({ expenses, settings, categories });
            dequeue(queue);
            setLastSyncTime(new Date());
            updateSyncStatus('synced');
        } catch (err) {
            $log.error('push failed', err);
            updateSyncStatus('error');
        }
    });
}

export function mount() {
    let autoPull = null;
    const pullUnlessBusy = () => {
        if (!storage.isCloud() || autoPull) return;
        autoPull = pullFromCloud().finally(() => { autoPull = null; });
    };

    // Auto-pull every 5 minutes when signed in.
    setInterval(pullUnlessBusy, AUTO_PULL_INTERVAL_MS);

    // Mirror sync errors / status pings emitted via the store (future).
    store.subscribe(EVENTS.SYNC_STATUS_CHANGED, (state) => {
        if (state?.syncStatus) updateSyncStatus(state.syncStatus);
    });

    // Auto-sync when returning online
    window.addEventListener('online', pullUnlessBusy);

    // Another tab saved something: show it here too, otherwise this tab's next
    // save would write its own outdated list over it.
    const shared = {
        [STORAGE_KEYS.EXPENSES]:   ['expenses',   EVENTS.EXPENSES_CHANGED],
        [STORAGE_KEYS.CATEGORIES]: ['categories', EVENTS.CATEGORIES_CHANGED],
        [STORAGE_KEYS.SETTINGS]:   ['settings',   EVENTS.SETTINGS_CHANGED]
    };
    window.addEventListener('storage', (e) => {
        if (!e.newValue || !shared[e.key]) return;
        const [field, event] = shared[e.key];
        store.update({ [field]: JSON.parse(e.newValue) }, event);
    });
}
