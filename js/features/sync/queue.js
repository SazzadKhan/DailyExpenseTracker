// js/features/sync/queue.js
// Changes that have not reached the user's Google Sheet yet.
//
// A change is written here BEFORE it is sent and removed only once the sheet
// has it. So a closed tab, a lost connection or an expired sign-in can delay a
// change but never lose it: whatever is still here is merged on the next pull.

import { store } from '../../core/store.js';
import { EVENTS } from '../../core/events.js';
import { STORAGE_KEYS } from '../../core/constants.js';
import { storage } from '../../services/storage.js';
import { loadSyncQueue, saveSyncQueue } from '../../services/local-store.js';

/** @typedef {import('../../core/schema.js').SyncQueueItem} SyncQueueItem */

/**
 * Changes that didn't fit in this device's storage. They can still be sent as
 * long as this tab stays open.
 * @type {SyncQueueItem[]}
 */
let unsaved = [];

/** @returns {SyncQueueItem[]} */
export const getQueue = () => [...loadSyncQueue(), ...unsaved];

/** False while some changes would be lost if this tab closed now. */
export const isQueueSaved = () => unsaved.length === 0;

/** Another tab gave this device to someone else: what's left here isn't theirs. */
export function dropUnsaved() { unsaved = []; }

/** @param {SyncQueueItem[]} queue */
export function saveQueue(queue) {
    if (saveSyncQueue(queue)) {
        unsaved = [];
    } else {
        const stored = new Set(loadSyncQueue().map(i => i.key));
        unsaved = queue.filter(i => !stored.has(i.key));
        saveSyncQueue(queue.filter(i => stored.has(i.key))); // never longer than before
    }
    store.update({ syncQueue: queue }, EVENTS.SYNC_QUEUE_CHANGED);
}

/**
 * The Google account this device's data belongs to, even if we can't reach it
 * right now. Null for a guest who never signed in: they have nothing to sync.
 * The data and this queue are shared by all tabs, so a tab connected to a
 * different account (`storage.account`) must leave them alone.
 * @returns {string|null}
 */
export function deviceAccount() {
    try { return localStorage.getItem(STORAGE_KEYS.LAST_SIGNED_IN_EMAIL) || null; } catch (_) { return null; }
}

/**
 * Remember changes until they are sent. Returns them with a unique `key` each.
 * @param {Partial<SyncQueueItem>[]} items
 */
export function enqueue(items) {
    if (!storage.isCloud() && !deviceAccount()) return [];
    const queued = items.map(item => ({
        timestamp: new Date().toISOString(),
        ...item,
        key: `${Date.now()}-${Math.random().toString(36).slice(2)}`
    }));
    saveQueue([...getQueue(), ...queued]);
    return queued;
}

/** Forget changes the sheet now has. Leaves anything queued since. */
export function dequeue(items) {
    const done = new Set(items.map(i => i.key));
    saveQueue(getQueue().filter(i => !done.has(i.key)));
}
