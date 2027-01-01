// tests/app-tests.js
// Whole-app tests: the real index.html + js/main.js against a fake Google.
// Run by tests/smoke.html (and so by `node tests/run-smoke.mjs`).

import { FakeGoogle, Device, until, sleep } from './app-harness.js';

const ME = 'me@example.com';
const OTHER = 'other@example.com';

const entry = (description, amount, extra = {}) => ({
    id: `id-${description}`, type: 'expense', date: '2026-01-10', category: 'Shopping',
    subcategory: 'Other', amount, description, currency: 'USD',
    timestamp: '2026-01-10T10:00:00.000Z', ...extra
});
const names = (list) => list.map(e => e.description).sort();

export async function runAppTests({ tAsync, assert, assertEq }) {
    /** One signed-in-before phone + one Google, cleaned up afterwards. */
    const t = (name, fn) => tAsync(name, async () => {
        const google = new FakeGoogle();
        const devices = [];
        const phone = () => { const d = new Device(google); devices.push(d); return d; };
        try { await fn({ google, phone }); }
        finally { devices.forEach(d => [...d.tabs].forEach(tab => tab.close())); }
    });
    const sheetHas = (google, email, expected) =>
        until(() => JSON.stringify(names(google.rows(email))) === JSON.stringify([...expected].sort()),
            `sheet to hold [${expected}]; it holds [${names(google.rows(email))}]`)
            .catch(() => assertEq(names(google.rows(email)), [...expected].sort(), 'rows in the sheet'));

    // ===== Sync: nothing the user typed may disappear ========================

    t.sync = (name, fn) => t(`sync: ${name}`, fn);

    await t.sync('a save cut off by closing the tab is still there next time', async ({ google, phone }) => {
        google.seed(ME, [entry('old', 1)]);
        const p = phone().signedInBefore(ME, [entry('old', 1)]);
        let tab = await p.open();
        await tab.synced();
        const stop = google.interfere({ on: /:append/, hang: true });
        await tab.add('coffee', 5);
        await sleep(20);
        tab.close();
        stop();
        tab = await p.open();
        await tab.synced();
        assertEq(names(tab.expenses()), ['coffee', 'old']);
        await sheetHas(google, ME, ['coffee', 'old']);
    });

    await t.sync('an entry made while the app is still signing in is kept', async ({ google, phone }) => {
        google.seed(ME, [entry('old', 1)]);
        const p = phone().signedInBefore(ME, [entry('old', 1)]);
        let signedIn;
        p.signInDelay = new Promise(r => { signedIn = r; });
        const tab = await p.open();
        await tab.add('coffee', 5);
        signedIn();
        await tab.synced();
        assertEq(names(tab.expenses()), ['coffee', 'old']);
        await sheetHas(google, ME, ['coffee', 'old']);
    });

    await t.sync('an entry made after starting offline is kept', async ({ google, phone }) => {
        google.seed(ME, [entry('old', 1)]);
        const p = phone().signedInBefore(ME, [entry('old', 1)]);
        google.online = false;
        p.gisLoads = false;
        let tab = await p.open();
        await tab.add('coffee', 5);
        tab.close();
        google.online = true;
        p.gisLoads = true;
        tab = await p.open();
        await tab.synced();
        assertEq(names(tab.expenses()), ['coffee', 'old']);
        await sheetHas(google, ME, ['coffee', 'old']);
    });

    await t.sync('entries made after the Google session ran out survive signing in again', async ({ google, phone }) => {
        google.seed(ME, [entry('old', 1)]);
        const p = phone().signedInBefore(ME, [entry('old', 1)]);
        p.googleUser = null;
        const tab = await p.open();
        await tab.ready();
        tab.click('#landing-guest-btn');
        await tab.add('coffee', 5);
        await tab.signIn(ME);
        await tab.synced();
        assertEq(names(tab.expenses()), ['coffee', 'old']);
        await sheetHas(google, ME, ['coffee', 'old']);
    });

    await t.sync('an entry made in the middle of a pull is kept', async ({ google, phone }) => {
        google.seed(ME, [entry('old', 1)]);
        const p = phone().signedInBefore(ME, [entry('old', 1)]);
        const tab = await p.open();
        await tab.synced();
        // The sheet's answer is already on its way when the user hits save.
        const meta = google.interfere({ on: /GET .*Meta/, before: () => sleep(60) });
        const pulling = tab.pull();
        await sleep(20);
        await tab.add('coffee', 5);
        await pulling;
        meta();
        assertEq(names(tab.expenses()), ['coffee', 'old']);
        await sheetHas(google, ME, ['coffee', 'old']);
    });

    await t.sync('a save whose answer got lost is not stored twice', async ({ google, phone }) => {
        google.seed(ME, []);
        const p = phone().signedInBefore(ME, []);
        const tab = await p.open();
        await tab.synced();
        const stop = google.interfere({ on: /:append/, dropReply: true });
        await tab.add('coffee', 5);
        await sleep(50);
        stop();
        await tab.pull();
        assertEq(names(tab.expenses()), ['coffee']);
        assertEq(names(google.rows(ME)), ['coffee']);
    });

    await t.sync('a save waiting behind a sync that already sent it is not stored twice', async ({ google, phone }) => {
        google.seed(ME, []);
        const p = phone().signedInBefore(ME, []);
        const tab = await p.open();
        await tab.synced();
        const slow = google.interfere({ on: /GET .*Expenses!A2:I/, before: () => sleep(60) });
        const once = google.interfere({ on: /:append/, dropReply: true, before: () => once() });
        const pulling = tab.pull();
        await sleep(20);
        await tab.add('coffee', 5);   // waits its turn; the pull picks it up first
        await pulling;
        slow();
        await sleep(50);
        await tab.pull();
        assertEq(names(google.rows(ME)), ['coffee']);
    });

    await t.sync('a request that never answers does not block the next save', async ({ google, phone }) => {
        google.seed(ME, []);
        const p = phone().signedInBefore(ME, []);
        const tab = await p.open();
        await tab.synced();
        const realTimeout = AbortSignal.timeout.bind(AbortSignal);
        tab.win.AbortSignal.timeout = () => realTimeout(50);
        const stop = google.interfere({ on: /:append/, hang: true });
        await tab.add('coffee', 5);
        await sleep(20);
        stop();
        await tab.add('tea', 3);
        await sheetHas(google, ME, ['coffee', 'tea']);
    });

    await t.sync('"Upload" on a second phone adds to the sheet, never replaces it', async ({ google, phone }) => {
        google.seed(ME, [entry('rent', 900), entry('food', 50)]);
        const p = phone();
        p.put('expenses', [entry('guest coffee', 5)]);
        const tab = await p.open();
        await tab.signIn(ME);
        await tab.answer(/Upload local data/, 'ok');
        await tab.synced();
        await sheetHas(google, ME, ['food', 'guest coffee', 'rent']);
        assertEq(names(tab.expenses()), ['food', 'guest coffee', 'rent']);
    });

    await t.sync('"Upload" keeps custom categories from both sides', async ({ google, phone }) => {
        google.seed(ME, [], { categories: {
            Income: { icon: '💰', subcategories: ['Salary'] },
            Pets: { icon: '🐶', subcategories: ['Vet'] }
        } });
        const p = phone();
        p.put('expenses', [entry('swing', 5, { category: 'Baby' })]);
        p.put('categories', {
            Income: { icon: '💰', subcategories: ['Salary', 'Bonus'] },
            Baby: { icon: '🍼', subcategories: ['Toys'] }
        });
        const tab = await p.open();
        await tab.signIn(ME);
        await tab.answer(/Upload local data/, 'ok');
        await tab.synced();
        const cats = google.meta(ME, 'categories');
        assertEq(Object.keys(cats).sort(), ['Baby', 'Income', 'Pets']);
        assertEq(cats.Income.subcategories, ['Salary', 'Bonus']);
    });

    await t.sync('a failed first upload keeps the entries on the phone', async ({ google, phone }) => {
        google.seed(ME, []);
        const p = phone();
        p.put('expenses', [entry('guest coffee', 5)]);
        const tab = await p.open();
        google.interfere({ on: /^(PUT|POST) .*Expenses/, status: 503 });
        await tab.signIn(ME);
        await tab.answer(/Upload local data/, 'ok');
        await until(() => /failed|Synced/.test(tab.pill()), 'sync to settle');
        await sleep(50);
        await tab.pull();
        assertEq(names(tab.expenses()), ['guest coffee']);
        assertEq(names(p.get('expenses')), ['guest coffee']);
    });

    await t.sync('entries made as a guest after signing out are offered for upload', async ({ google, phone }) => {
        google.seed(ME, [entry('old', 1)]);
        const p = phone().signedInBefore(ME, [entry('old', 1)]);
        const tab = await p.open();
        await tab.synced();
        tab.click('#signout-btn');
        await tab.answer(/Sign out/, 'ok');
        tab.click('#landing-guest-btn');
        await tab.add('coffee', 5);
        await tab.signIn(ME);
        await tab.answer(/Upload local data/, 'ok');
        await tab.synced();
        await sheetHas(google, ME, ['coffee', 'old']);
    });

    await t.sync('a CSV import that could not reach the sheet survives the next pull', async ({ google, phone }) => {
        google.seed(ME, [entry('old', 1)]);
        const p = phone().signedInBefore(ME, [entry('old', 1)]);
        const tab = await p.open();
        await tab.synced();
        google.online = false;
        await tab.importCSV('Date,Category,Amount,Description\n2026-01-11,Shopping,7,imported\n');
        await tab.answer(/Import 1 entries/, 'ok');
        await sleep(50);
        google.online = true;
        await tab.pull();
        assertEq(names(tab.expenses()), ['imported', 'old']);
        await sheetHas(google, ME, ['imported', 'old']);
    });

    await t.sync('a CSV import does not wipe what another phone just added', async ({ google, phone }) => {
        google.seed(ME, [entry('old', 1)]);
        const p = phone().signedInBefore(ME, [entry('old', 1)]);
        const other = phone().signedInBefore(ME, [entry('old', 1)]);
        const tab = await p.open();
        await tab.synced();
        const tab2 = await other.open();
        await tab2.synced();
        await tab2.add('from phone 2', 9);
        await sheetHas(google, ME, ['from phone 2', 'old']);
        await tab.importCSV('Date,Category,Amount,Description\n2026-01-11,Shopping,7,imported\n');
        await tab.answer(/Import 1 entries/, 'ok');
        await sheetHas(google, ME, ['from phone 2', 'imported', 'old']);
    });

    await t.sync('renaming a category offline keeps its entries renamed', async ({ google, phone }) => {
        google.seed(ME, [entry('old', 1)]);
        const p = phone().signedInBefore(ME, [entry('old', 1)]);
        const tab = await p.open();
        await tab.synced();
        google.online = false;
        const cats = await tab.module('js/features/categories/actions.js');
        assert(cats.renameCategory('Shopping', 'Bazar', '🛒').ok, 'rename accepted');
        await sleep(50);
        google.online = true;
        await tab.pull();
        assertEq(tab.expenses().map(e => e.category), ['Bazar']);
        assert(tab.win.__store.getState().categories.Bazar, 'renamed category exists');
        await until(() => google.rows(ME)[0].category === 'Bazar', 'sheet row to be renamed');
        assert(google.meta(ME, 'categories').Bazar, 'renamed category reached the sheet');
    });

    await t.sync('a setting changed offline survives the next pull', async ({ google, phone }) => {
        google.seed(ME, [], { settings: { currency: 'USD' } });
        const p = phone().signedInBefore(ME, []);
        const tab = await p.open();
        await tab.synced();
        google.online = false;
        const sel = tab.doc.querySelector('#currency-select');
        sel.value = 'BDT';
        sel.dispatchEvent(new tab.win.Event('change'));
        await sleep(50);
        google.online = true;
        await tab.pull();
        assertEq(tab.win.__store.getState().settings.currency, 'BDT');
        assertEq(google.meta(ME, 'settings').currency, 'BDT');
    });

    await t.sync('signing out warns when entries have not reached the sheet', async ({ google, phone }) => {
        google.seed(ME, []);
        const p = phone().signedInBefore(ME, []);
        const tab = await p.open();
        await tab.synced();
        google.online = false;
        await tab.add('coffee', 5);
        tab.click('#signout-btn');
        await tab.answer(/1 change .*not reached your Google Sheet/, 'cancel');
        assertEq(names(tab.expenses()), ['coffee']);
        google.online = true;
        await tab.pull();
        await sheetHas(google, ME, ['coffee']);
    });

    await t.sync('switching account asks before dropping unsynced entries', async ({ google, phone }) => {
        google.seed(ME, []);
        google.seed(OTHER, [entry('theirs', 3)]);
        const p = phone().signedInBefore(ME, []);
        p.googleUser = null;
        const tab = await p.open();
        await tab.ready();
        tab.click('#landing-guest-btn');
        await tab.add('mine', 5);

        await tab.signIn(OTHER);
        await tab.answer(/me@example.com/, 'cancel');
        await sleep(50);
        assertEq(names(tab.expenses()), ['mine'], 'after choosing to keep them');
        assertEq(names(google.rows(OTHER)), ['theirs']);

        await tab.signIn(OTHER);
        await tab.answer(/me@example.com/, 'ok');
        await tab.synced();
        assertEq(names(tab.expenses()), ['theirs'], 'after choosing to switch');
        await sleep(50);
        assertEq(names(google.rows(OTHER)), ['theirs'], 'nothing leaked into the other account');
    });

    await t.sync('a hiccup while finding the sheet does not start a new empty one', async ({ google, phone }) => {
        const id = google.seed(ME, [entry('old', 1)]);
        const p = phone().signedInBefore(ME, [entry('old', 1)]);
        p.put(`expenseSheetId:${ME}`, id);
        google.interfere({ on: /GET .*(fields=spreadsheetId|drive\/v3)/, status: 503 });
        const tab = await p.open();
        await tab.ready();
        await sleep(50);
        assertEq(google.files.size, 1, 'number of spreadsheets');
        assertEq(names(tab.expenses()), ['old']);
    });

    await t.sync('a sheet deleted from Drive is refilled from this phone', async ({ google, phone }) => {
        const p = phone().signedInBefore(ME, [entry('old', 1), entry('older', 2)]);
        p.put(`expenseSheetId:${ME}`, 'deleted-sheet');
        const tab = await p.open();
        await tab.synced();
        assertEq(names(tab.expenses()), ['old', 'older']);
        await sheetHas(google, ME, ['old', 'older']);
    });

    await t.sync('a sheet left half-created is repaired on the next sign-in', async ({ google, phone }) => {
        const p = phone();
        const tab = await p.open();
        const stop = google.interfere({ on: /^PUT .*Expenses!A1/, status: 503 });
        await tab.signIn(ME);
        await until(() => /failed/.test(tab.pill()) || tab.win.auth.isSignedIn(), 'first attempt to end');
        await sleep(50);
        stop();
        await tab.signIn(ME);
        await tab.synced();
        await tab.add('coffee', 5);
        await until(() => google.requests.some(r => /:append/.test(r)), 'coffee to be sent');
        await sleep(20);
        await tab.pull();
        assertEq(names(tab.expenses()), ['coffee']);
    });

    await t.sync('two open tabs keep each other\'s entries', async ({ phone }) => {
        const p = phone();
        p.put('authMode', 'guest');
        const a = await p.open();
        const b = await p.open();
        await a.add('from tab A', 1);
        await sleep(20);
        await b.add('from tab B', 2);
        await sleep(20);
        assertEq(names(p.get('expenses')), ['from tab A', 'from tab B']);
        assertEq(names(a.expenses()), ['from tab A', 'from tab B']);
    });

    await t.sync('an entry another phone adds while a conflict question is open is kept', async ({ google, phone }) => {
        google.seed(ME, [entry('lunch', 10)]);
        const p = phone().signedInBefore(ME, [entry('lunch', 10)]);
        const other = phone().signedInBefore(ME, [entry('lunch', 10)]);
        const tab = await p.open();
        await tab.synced();
        const tab2 = await other.open();
        await tab2.synced();
        const edit = async (tb, amount) => (await tb.module('js/features/expenses/actions.js')).update({ ...entry('lunch', amount) });

        const stop = google.interfere({ on: /(GET|PUT) .*Expenses!A2:A$/, status: 503 });
        const stop2 = google.interfere({ on: /GET .*Expenses!A2:I/, status: 503 });
        await edit(tab, 11);              // stuck on this phone
        await sleep(50);
        stop(); stop2();
        await edit(tab2, 12);             // same entry edited on the other phone
        await until(() => String(google.rows(ME)[0].amount) === '12', 'phone 2 edit to land');

        const pulling = tab.pull();
        await until(() => tab.dialog(/edited on both/), 'conflict question');
        await tab2.add('from phone 2', 9);
        await sheetHas(google, ME, ['from phone 2', 'lunch']);
        await tab.answer(/edited on both/, 'ok');
        await pulling;
        await sheetHas(google, ME, ['from phone 2', 'lunch']);
        assertEq(Number(google.rows(ME).find(r => r.description === 'lunch').amount), 11, 'kept local edit');
    });

    await t.sync('adding then editing an entry offline is not called a conflict', async ({ google, phone }) => {
        google.seed(ME, []);
        const p = phone().signedInBefore(ME, []);
        const tab = await p.open();
        await tab.synced();
        google.online = false;
        const added = await tab.add('coffee', 5);
        (await tab.module('js/features/expenses/actions.js')).update({ ...added, amount: 6 });
        await sleep(50);
        google.online = true;
        const pulling = tab.pull();
        await sleep(100);
        assertEq(tab.dialog()?.textContent.trim() ?? null, null, 'question shown');
        await pulling;
        assertEq(google.rows(ME).map(r => Number(r.amount)), [6]);
    });

    await t.sync('"Delete everything" also drops entries still waiting to sync', async ({ google, phone }) => {
        google.seed(ME, [entry('old', 1)]);
        const p = phone().signedInBefore(ME, [entry('old', 1)]);
        const tab = await p.open();
        await tab.synced();
        google.online = false;
        await tab.add('coffee', 5);
        await sleep(50);
        google.online = true;
        tab.click('#delete-all');
        const dlg = await until(() => tab.dialog(/Reset data/), 'reset dialog');
        dlg.querySelector('input').value = '1';
        await tab.answer(/Reset data/, 'ok');
        await tab.answer(/Final confirmation/, 'ok');
        await sleep(50);
        await tab.pull();
        assertEq(names(tab.expenses()), []);
        await sheetHas(google, ME, []);
    });

    await t.sync('a sheet re-creation that was cut off still refills it next time', async ({ google, phone }) => {
        const p = phone().signedInBefore(ME, [entry('old', 1), entry('older', 2)]);
        const stop = google.interfere({ on: /^PUT .*Expenses!A1/, status: 503 });
        let tab = await p.open();
        await tab.ready();
        assertEq(google.files.size, 1, 'the new sheet exists, half made');
        tab.close();
        stop();
        tab = await p.open();
        await tab.synced();
        assertEq(names(tab.expenses()), ['old', 'older']);
        await sheetHas(google, ME, ['old', 'older']);
    });

    await t.sync('a full phone storage does not stop entries reaching the sheet', async ({ google, phone }) => {
        google.seed(ME, [entry('old', 1)]);
        const p = phone().signedInBefore(ME, [entry('old', 1)]);
        const tab = await p.open();
        await tab.synced();
        p.local.full = true;
        await tab.add('coffee', 5);
        await sheetHas(google, ME, ['coffee', 'old']);
        await tab.importCSV('Date,Category,Amount,Description\n2026-01-11,Shopping,7,imported\n');
        await tab.answer(/Import 1 entries/, 'ok');
        await sheetHas(google, ME, ['coffee', 'imported', 'old']);
        await tab.pull();
        assertEq(names(tab.expenses()), ['coffee', 'imported', 'old']);
        assertEq((await tab.module('js/features/sync/queue.js')).getQueue(), [], 'still waiting');
    });

    /** Two tabs signed in as ME; then one of them switches to OTHER. */
    const switchedInOneTab = async (google, p) => {
        const stale = await p.open();
        await stale.synced();
        p.googleUser = null;
        const tab = await p.open();
        await tab.signIn(OTHER);
        await until(() => p.get('expenses').length === 1 && /Synced/.test(tab.pill()), 'the switch');
        return { stale, tab };
    };

    await t.sync('a tab left on another account never sends this one\'s entries', async ({ google, phone }) => {
        google.seed(ME, [entry('mine', 1)]);
        google.seed(OTHER, [entry('theirs', 3)]);
        const p = phone().signedInBefore(ME, [entry('mine', 1)]);
        const { stale, tab } = await switchedInOneTab(google, p);
        const stop = google.interfere({ on: /:append/, status: 503 });
        await tab.add('for OTHER', 5);
        await sleep(50);
        stop();
        await stale.pull();
        assertEq(names(google.rows(ME)), ['mine'], 'sheet of the old account');
        await tab.pull();
        await sheetHas(google, OTHER, ['for OTHER', 'theirs']);
        assertEq(names(tab.expenses()), ['for OTHER', 'theirs']);
    });

    await t.sync('reloading a tab left on another account does not mix the two', async ({ google, phone }) => {
        google.seed(ME, [entry('mine', 1)]);
        google.seed(OTHER, [entry('theirs', 3)]);
        const p = phone().signedInBefore(ME, [entry('mine', 1)]);
        const { stale } = await switchedInOneTab(google, p);
        stale.close();
        const tab = await p.open(stale.session);
        await tab.ready();
        await sleep(50);
        assertEq(google.files.size, 2, 'number of spreadsheets');
        assertEq(names(tab.expenses()), ['theirs']);
    });

    await t.sync('"Delete all" after the session ran out drops unsent entries and says what stays', async ({ google, phone }) => {
        google.seed(ME, [entry('old', 1)]);
        const p = phone().signedInBefore(ME, [entry('old', 1)]);
        p.googleUser = null;
        const tab = await p.open();
        await tab.ready();
        tab.click('#landing-guest-btn');
        await tab.add('coffee', 5);
        tab.click('#delete-all');
        const dlg = await until(() => tab.dialog(/Delete all 2 entries/), 'delete question');
        const said = dlg.textContent;
        await tab.answer(/Delete all 2 entries/, 'ok');
        await tab.signIn(ME);
        await tab.synced();
        assertEq(names(tab.expenses()), ['old']);
        assertEq(names(google.rows(ME)), ['old']);
        assert(/Google Sheet/.test(said), `the question mentions the sheet; it said: ${said}`);
    });

    /** Leave `p` with an edit of 'lunch' that clashes with another device's. */
    const makeConflict = async (google, tab) => {
        const actions = await tab.module('js/features/expenses/actions.js');
        google.online = false;
        actions.update({ ...entry('lunch', 11) });
        await sleep(50);
        [...google.files.values()][0].tabs.Expenses[1][4] = 12;
        google.online = true;
    };

    await t.sync('a conflict question in one tab does not freeze the others', async ({ google, phone }) => {
        google.seed(ME, [entry('lunch', 10)]);
        const p = phone().signedInBefore(ME, [entry('lunch', 10)]);
        const a = await p.open();
        await a.synced();
        const b = await p.open();
        await b.synced();
        await makeConflict(google, a);
        const pulling = a.pull();
        await until(() => a.dialog(/edited on both/), 'question in tab A');
        b.click('#signout-btn');
        await b.answer(/edited on both/, 'ok');
        await b.answer(/Sign out/, 'cancel');
        await a.answer(/edited on both/, 'cancel');
        await pulling;
        assertEq(google.rows(ME).map(r => Number(r.amount)), [11], 'first answer counts');
        assertEq(a.expenses().map(e => Number(e.amount)), [11]);
    });

    await t.sync('another sync does not answer an open conflict question', async ({ google, phone }) => {
        google.seed(ME, [entry('lunch', 10)]);
        const p = phone().signedInBefore(ME, [entry('lunch', 10)]);
        const tab = await p.open();
        await tab.synced();
        await makeConflict(google, tab);
        const first = tab.pull();
        const dlg = await until(() => tab.dialog(/edited on both/), 'question');
        const second = tab.pull();
        await tab.add('coffee', 5);
        await sleep(50);
        assert(tab.dialog(/edited on both/) === dlg, 'same question still open');
        await tab.answer(/edited on both/, 'ok');
        await Promise.all([first, second]);
        await sheetHas(google, ME, ['coffee', 'lunch']);
        assertEq(Number(google.rows(ME).find(r => r.description === 'lunch').amount), 11);
    });

    await t.sync('a sync still running at sign-out does not bring the entries back', async ({ google, phone }) => {
        google.seed(ME, [entry('private', 1)]);
        const p = phone().signedInBefore(ME, [entry('private', 1)]);
        const tab = await p.open();
        await tab.synced();
        const other = await p.open();
        await other.synced();
        google.interfere({ on: /GET .*Expenses!A2:I/, before: () => sleep(200) });
        const pulls = [tab.pull(), other.pull()];
        await sleep(20);
        tab.click('#signout-btn');
        await tab.answer(/Sign out/, 'ok');
        await Promise.all(pulls);
        await sleep(20);
        assertEq(p.get('expenses'), [], 'saved on the device');
        assertEq(names(tab.expenses()), [], 'on screen');
        assertEq(names(other.expenses()), [], 'on screen in the other tab');
        assert(!/Synced|failed/.test(tab.pill()), `status after signing out: ${tab.pill()}`);
    });

    await t.sync('a full phone storage is reported, not swallowed', async ({ phone }) => {
        const p = phone();
        p.put('authMode', 'guest');
        const tab = await p.open();
        p.local.full = true;
        const fill = { '#expense-category': 'Shopping', '#expense-subcategory': 'Other', '#expense-date': '2026-01-10', '#expense-amount': '5' };
        for (const [sel, value] of Object.entries(fill)) tab.doc.querySelector(sel).value = value;
        tab.doc.querySelector('#expense-form').dispatchEvent(new tab.win.Event('submit', { cancelable: true }));
        await sleep(50); // the form's own "logged successfully" must not have the last word
        const toast = await until(() => tab.doc.querySelector('.toast-notification'), 'a message');
        assert(/not saved/i.test(toast.textContent), `message was: ${toast.textContent.trim()}`);
    });

    // ===== Security: saved text is text, never HTML ==========================

    await t('security: text from the sheet never becomes HTML, on any screen', async ({ google, phone }) => {
        const evil = (where) => `${where}"><img src=x onerror="window.__hacked=1">`;
        const today = new Date().toLocaleDateString('en-CA');
        google.seed(ME, [
            entry(evil('note'), 5, { id: evil('id'), date: today, category: evil('cat'), subcategory: evil('sub'), currency: evil('cur') }),
            entry(evil('note2'), 5, { id: '2', date: today, category: 'Gone', subcategory: evil('sub2') })
        ], { categories: {
            [evil('cat')]: { icon: evil('icon'), subcategories: [evil('sub')] },
            Income: { icon: evil('incomeicon'), subcategories: ['Salary'] }
        } });
        const p = phone().signedInBefore(ME, []);
        const tab = await p.open();
        await tab.synced();
        const injected = () => [...tab.doc.querySelectorAll('[onerror]')].map(n => {
            const host = n.closest('[id]');
            return host ? `#${host.id}` : n.parentElement.className;
        });
        assertEq([...new Set(injected())], [], 'injected into');
        tab.click('.nav-item[data-page="add"]');
        await sleep(50);
        assertEq([...new Set(injected())], [], 'injected into the add dialog');
        (await tab.module('js/features/expenses/edit-modal.js')).open('2');
        await sleep(50);
        assertEq([...new Set(injected())], [], 'injected into the edit dialog');
        assert(!tab.win.__hacked, 'script from the sheet ran');
        const cell = tab.doc.querySelector('#expense-tbody .description-text').textContent;
        assert(/^note2?"><img src=x/.test(cell), `text is shown as typed, got: ${cell}`);
    });

    // ===== Charts: "spending" means spending =================================

    await t('charts: income is not counted as spending', async ({ phone }) => {
        const p = phone();
        const today = new Date().toLocaleDateString('en-CA');
        p.put('authMode', 'guest');
        p.put('expenses', [
            entry('groceries', 300, { date: today }),
            entry('salary', 50000, { date: today, category: 'Income', subcategory: 'Salary', type: 'income' })
        ]);
        const tab = await p.open();
        const chart = (id) => tab.win.charts[id].data;
        const sum = (id) => chart(id).datasets[0].data.reduce((a, b) => a + b, 0);
        assertEq(sum('daily-chart'), 300, 'daily');
        assertEq(sum('monthly-chart'), 300, 'monthly');
        assertEq(chart('category-chart').labels, ['Shopping'], 'categories');
    });

    // ===== CSV: what goes out comes back in ==================================

    await t('csv: a stray quote mark in one row does not swallow the next rows', async ({ phone }) => {
        const p = phone();
        p.put('authMode', 'guest');
        const tab = await p.open();
        await tab.importCSV('Date,Category,Amount,Description\n2026-01-10,Shopping,5,5" pipe\n2026-01-11,Shopping,6,glue\n');
        await tab.answer(/Import 2 entries/, 'ok');
        assertEq(names(tab.expenses()), ['5" pipe', 'glue']);
    });

    await t('csv: a quote that is never closed only affects its own row', async ({ phone }) => {
        const p = phone();
        p.put('authMode', 'guest');
        const tab = await p.open();
        await tab.importCSV('Date,Category,Amount,Description\n2026-01-10,Shopping,5,"team lunch\n' +
            '2026-01-11,Shopping,6,glue\n2026-01-12,Shopping,7,"tape, blue"\n2026-01-13,Shopping,8,""\n');
        await tab.answer(/Import 4 entries/, 'ok');
        assertEq(names(tab.expenses()), ['', '"team lunch', 'glue', 'tape, blue']);
    });

    await t('csv: export then import gives back the same entries', async ({ phone }) => {
        const p = phone();
        p.put('authMode', 'guest');
        const original = [
            entry('two\nlines, with "quotes"', 12.5),
            entry('Say "hi"', 3),
            entry('"', 4),
            entry('চা, নাস্তা', 40, { currency: 'BDT', category: 'Food & Dining', subcategory: 'Coffee & Snacks' })
        ];
        p.put('expenses', original);
        const tab = await p.open();
        const csv = await tab.exportCSV();
        await tab.importCSV(csv);
        await tab.answer(/Import 4 entries/, 'cancel');
        await tab.answer(/Replace all entries/, 'ok');
        await until(() => tab.expenses()[0].id !== original[0].id, 'import to finish');
        const shape = ({ date, category, subcategory, amount, currency, description }) =>
            ({ date, category, subcategory, amount, currency, description });
        assertEq(tab.expenses().map(shape), original.map(shape));
    });

    // ===== Voice: speech fills the box, the user saves it ====================

    /** The app with a pretend mic and recogniser; `say` is what it "hears". */
    const voiceTab = async (phone, { downloaded = true, mic } = {}) => {
        const p = phone();
        p.put('authMode', 'guest');
        const tab = await p.open();
        const { win } = tab;
        const sent = [];
        let id = 0, tracksOn = 0;
        win.AudioContext = class {
            audioWorklet = { addModule: async () => {} };
            resume() {} close() {}
            createMediaStreamSource() { return { connect() {} }; }
        };
        win.AudioWorkletNode = class { port = {}; };
        Object.defineProperty(win.navigator, 'mediaDevices', { value: { getUserMedia: mic || (async () => {
            tracksOn++;
            return { getTracks: () => [{ stop() { tracksOn--; } }] };
        }) } });
        Object.defineProperty(win, 'caches', { value: { open: async () => ({ match: async () => downloaded || undefined }) } });
        let answer;
        win.Worker = class {
            constructor() { answer = (data) => this.onmessage({ data }); }
            postMessage(m) {
                sent.push(m.type);
                if (m.type === 'start') id = m.id;
                if (m.type === 'load') setTimeout(() => answer({ type: 'ready' }), 0);
            }
            terminate() {}
        };
        const box = tab.doc.querySelector('#capture-input');
        const micBtn = tab.doc.querySelector('#capture-mic');
        return {
            tab, box, micBtn, sent, micOn: () => tracksOn > 0,
            status: () => tab.doc.querySelector('#capture-voice-status').textContent,
            listen: async () => { micBtn.click(); await until(() => micBtn.classList.contains('is-listening'), 'mic to listen'); },
            hear: (type, text) => answer({ type, id, text }),
            worker: (m) => answer(m)
        };
    };

    await t('voice: speech is written in the box and saved only by Log it', async ({ phone }) => {
        const v = await voiceTab(phone);
        v.box.value = 'চা ২০';
        await v.listen();
        v.hear('text', 'বাজার সাড়ে');
        assertEq(v.box.value, 'চা ২০\nবাজার সাড়ে');
        v.box.dispatchEvent(new v.tab.win.KeyboardEvent('keydown', { key: 'Enter' }));
        assertEq(v.tab.expenses().length, 0, 'saved while still speaking');
        v.micBtn.click();
        assert(!v.micOn(), 'the mic should be off after tapping stop');
        v.hear('stopped', 'বাজার সাড়ে তিনশ টাকা। উবার দেড়শ টাকা।');
        assertEq(v.tab.expenses().length, 0, 'saved without the user');
        v.tab.click('#capture-submit');
        assertEq(v.tab.expenses().map(e => e.amount).sort((a, b) => a - b), [20, 150, 350]);
        assertEq(v.status(), '', 'message after saving');
    });

    await t('voice: the download is asked for first, and No leaves everything off', async ({ phone }) => {
        const v = await voiceTab(phone, { downloaded: false });
        v.micBtn.click();
        await v.tab.answer(/38 MB/, 'cancel');
        await until(() => !v.micBtn.disabled, 'mic button to come back');
        assertEq(v.sent, []);
        v.micBtn.click();
        await v.tab.answer(/38 MB/, 'ok');
        await until(() => /Voice is ready/.test(v.status()), 'download to finish');
        assertEq(v.sent, ['load']);
        assert(!v.micOn(), 'the mic should stay off until tapped again');
        await v.listen();
    });

    await t('voice: a blocked mic says so and the box still works', async ({ phone }) => {
        const v = await voiceTab(phone, { mic: async () => { throw new DOMException('no', 'NotAllowedError'); } });
        v.micBtn.click();
        await until(() => /blocked/.test(v.status()), 'the blocked message');
        assertEq([v.box.readOnly, v.micBtn.disabled], [false, false]);
    });

    await t('voice: a crash while speaking turns the mic off and keeps the text', async ({ phone }) => {
        const v = await voiceTab(phone);
        await v.listen();
        v.hear('text', 'চা ২০ টাকা');
        v.worker({ type: 'error', text: 'boom' });
        assertEq([v.box.value, v.box.readOnly, v.micOn()], ['চা ২০ টাকা', false, false]);
        await v.listen();
    });
}
