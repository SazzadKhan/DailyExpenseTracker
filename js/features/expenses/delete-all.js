// js/features/expenses/delete-all.js
// "Delete all" flow for the History page's red trash button.
// Branches:
//   - not signed in: single confirm, wipe local + unsent entries.
//   - signed in:  prompt (1 = everything incl. sheet, 2 = device-only,
//                          anything else = cancel).
// The store subscriptions (stats, list, charts, budget) re-render
// automatically once the expenses list is replaced.

import { store } from '../../core/store.js';
import { $ } from '../../core/dom.js';
import { showToast } from '../../core/toast.js';
import { storage } from '../../services/storage.js';
import { dialog } from '../../services/dialog.js';
import { pullFromCloud, syncChange } from '../sync/index.js';
import { getQueue, saveQueue, deviceAccount } from '../sync/queue.js';
import * as actions from './actions.js';

export async function handleDeleteAll() {
    const { expenses } = store.getState();

    if (expenses.length === 0) {
        showToast('No expenses to delete', 'warning');
        return;
    }

    // Guest / not signed in — single, clear confirm.
    if (!storage.isCloud()) {
        const account = deviceAccount();
        const ok = await dialog.confirm({
            title: `Delete all ${expenses.length} entries?`,
            message: account
                ? `Entries that haven't reached the Google Sheet of ${account} yet are deleted for good. ` +
                  'Entries already in the sheet stay there and come back when you sign in again.'
                : 'This cannot be undone.',
            confirmText: 'Delete all',
            tone: 'danger'
        });
        if (!ok) return;
        actions.setAll([]);
        saveQueue(getQueue().filter(i => i.action !== 'add' && i.action !== 'update'));
        showToast('Local data cleared', 'success');
        return;
    }

    // Signed in — prompt for one of three outcomes.
    const choice = await dialog.prompt({
        title: 'Reset data',
        message:
            'Choose what to delete:\n' +
            '  1  Everything (local + your Google Sheet)\n' +
            '  2  This device only (sheet stays; resyncs later)\n' +
            'Leave blank or press Cancel to keep your data.',
        placeholder: '1 or 2',
        confirmText: 'Continue'
    });
    const normalized = (choice || '').trim().toLowerCase();

    if (normalized === '1') {
        const ok = await dialog.confirm({
            title: 'Final confirmation',
            message: 'Delete ALL entries from this device AND your Google Sheet?\n\nThis cannot be undone.',
            confirmText: 'Delete everything',
            tone: 'danger'
        });
        if (!ok) return;
        actions.setAll([]);
        await syncChange({ action: 'delete', id: 'all' }, () => storage.deleteAllExpenses());
        if (getQueue().some(i => i.id === 'all')) {
            await dialog.alert({
                title: 'Sheet not cleared yet',
                message: 'Local data was cleared, but your Google Sheet could not be reached. It will be cleared the next time this device syncs.',
                tone: 'error'
            });
        }
        showToast('All data cleared', 'success');
    } else if (normalized === '2') {
        const ok = await dialog.confirm({
            title: 'Clear this device only?',
            message: 'Your Google Sheet stays untouched. Local data will be repopulated from the sheet on next sync.',
            confirmText: 'Clear device',
            tone: 'warn'
        });
        if (!ok) return;
        actions.setAll([]);
        showToast('Local data cleared (sheet preserved)', 'success');
        // Pull cloud data back so the user isn't left with a confusingly empty UI.
        pullFromCloud();
    }
    // any other input = cancel
}

export function mount() {
    const btn = $('#delete-all');
    if (btn) btn.addEventListener('click', handleDeleteAll);
}
