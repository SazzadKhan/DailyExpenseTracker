// js/features/expenses/actions.js
// Expense CRUD orchestration: validate → store update → local persist →
// cloud sync (best-effort). Each action returns the NEW list.
//
// Cloud sync: syncChange() (features/sync) remembers the change until the
// user's sheet has it, so a failed or interrupted save is retried later.

import { store } from '../../core/store.js';
import { EVENTS } from '../../core/events.js';
import { saveExpenses } from '../../services/local-store.js';
import { storage } from '../../services/storage.js';
import { syncChange } from '../sync/index.js';
import {
    validateExpense,
    addExpense   as modelAdd,
    updateExpense as modelUpdate,
    deleteExpense as modelDelete,
    deleteAll    as modelDeleteAll
} from './expenses.model.js';

/** @typedef {import('../../core/schema.js').Expense} Expense */
/** @typedef {import('../../core/schema.js').SyncQueueItem} SyncQueueItem */

/**
 * @param {Expense[]} nextList
 * @param {Partial<SyncQueueItem>} [change]  what to sync, if anything
 * @param {() => Promise<any>} [send]        how to send just this change
 */
function commit(nextList, change, send) {
    store.update({ expenses: nextList }, EVENTS.EXPENSES_CHANGED);
    saveExpenses(nextList);
    if (change) syncChange(change, send);
    return nextList;
}

/** The entry as it was before this change — lets sync spot real conflicts. */
const before = (id) => store.getState().expenses.find(e => String(e.id) === String(id));

/**
 * Validate raw form input, append the expense, persist, and sync.
 * @param {Partial<Expense> & {amount:number|string}} input
 * @param {{ isIncomeCategory?: (name:string)=>boolean }} [opts]
 * @returns {{ ok:true, expense:Expense, list:Expense[] } | { ok:false, error:string }}
 */
export function add(input, opts = {}) {
    const s = store.getState();
    const v = validateExpense(input, {
        defaultCurrency: s.settings?.currency,
        isIncomeCategory: opts.isIncomeCategory
    });
    if (!v.ok) return v;

    const list = modelAdd(s.expenses, v.expense);
    commit(list, { action: 'add', id: v.expense.id, expense: v.expense },
        () => storage.addExpense(v.expense));
    return { ok: true, expense: v.expense, list };
}

/**
 * Validate, replace an existing expense by id, persist, and sync.
 * @param {Partial<Expense> & {amount:number|string}} input
 * @param {{ isIncomeCategory?: (name:string)=>boolean }} [opts]
 * @returns {{ ok:true, expense:Expense, list:Expense[] } | { ok:false, error:string }}
 */
export function update(input, opts = {}) {
    const s = store.getState();
    const inputWithTimestamp = { ...input, timestamp: new Date().toISOString() };
    const v = validateExpense(inputWithTimestamp, {
        defaultCurrency: s.settings?.currency,
        isIncomeCategory: opts.isIncomeCategory
    });
    if (!v.ok) return v;

    const list = modelUpdate(s.expenses, v.expense);
    commit(list, { action: 'update', id: v.expense.id, expense: v.expense, base: before(v.expense.id) },
        () => storage.updateExpense(v.expense));
    return { ok: true, expense: v.expense, list };
}

/**
 * Remove an expense by id.
 * @param {string|number} id
 * @returns {Expense[]} new list
 */
export function remove(id) {
    const s = store.getState();
    const list = modelDelete(s.expenses, id);
    return commit(list, { action: 'delete', id: String(id), base: before(id) },
        () => storage.deleteExpense(String(id)));
}

/**
 * Wipe all expenses. Used by "Delete all" in settings.
 * @returns {Expense[]} empty list
 */
export function removeAll() {
    return commit(modelDeleteAll(), { action: 'delete', id: 'all' },
        () => storage.deleteAllExpenses());
}

/**
 * Replace the entire list on this device. Skips validation and sync — the
 * caller is responsible for both.
 * @param {Expense[]} list
 * @returns {Expense[]}
 */
export function setAll(list) {
    return commit(Array.isArray(list) ? list : []);
}
