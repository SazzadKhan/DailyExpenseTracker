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

/** @returns {SyncQueueItem[]} */
export const getQueue = () => loadSyncQueue();

/** @param {SyncQueueItem[]} queue */
export function saveQueue(queue) {
    saveSyncQueue(queue);
    store.update({ syncQueue: queue }, EVENTS.SYNC_QUEUE_CHANGED);
}

/**
 * True when this device's data belongs to a Google account, even if we can't
 * reach it right now. A guest who never signed in has nothing to sync.
 */
function hasAccount() {
    if (storage.isCloud()) return true;
    try { return !!localStorage.getItem(STORAGE_KEYS.LAST_SIGNED_IN_EMAIL); } catch (_) { return false; }
}

/**
 * Remember changes until they are sent. Returns them with a unique `key` each.
 * @param {Partial<SyncQueueItem>[]} items
 */
export function enqueue(items) {
    if (!hasAccount()) return [];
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
