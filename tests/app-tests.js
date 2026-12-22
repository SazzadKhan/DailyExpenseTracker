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
}
