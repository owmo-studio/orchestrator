const path = require('node:path');
const {_electron} = require('playwright-core');

const APP = path.resolve(__dirname, '..');
const TIMEOUT_MS = 60_000;

// Opens the built app on a temporary server. It never gets an address from .env, because this one is set already.
async function openApp({address, userData}) {
    const app = await _electron.launch({
        executablePath: require('electron'),
        // Chromium's sandbox can't start in a container or on GitHub's Linux machines. The app itself always uses it.
        args: [...(process.platform === 'linux' ? ['--no-sandbox'] : []), `--user-data-dir=${userData}`, APP],
        env: {...process.env, NODE_ENV: 'production', TEMPORAL_ADDRESS: address},
    });
    const page = await app.firstWindow();
    page.setDefaultTimeout(TIMEOUT_MS);
    const problems = [];
    page.on('pageerror', err => problems.push(err));
    page.on('console', message => message.type() === 'error' && problems.push(new Error(message.text())));
    // A test can't click the system's own menus, so it reads what the app wanted to show and picks from that.
    await app.evaluate(({Menu}) => {
        Menu.prototype.popup = function ({callback}) {
            globalThis.shownMenu = {menu: this, callback};
        };
    });
    const row = name => page.locator('[role=row][id]').filter({has: page.getByText(name, {exact: true})});
    const readMenu = async () => {
        await waitForMenu(app);
        return app.evaluate(() => globalThis.shownMenu.menu.items.filter(({type}) => type !== 'separator').map(({label}) => label));
    };
    return {
        app,
        page,
        problems,
        row,
        // Right-clicks a row, and answers with the menu's labels.
        async openMenu(name) {
            await app.evaluate(() => (globalThis.shownMenu = undefined));
            await row(name).click({button: 'right'});
            return readMenu();
        },
        // Picks from the open menu. A second label is for a submenu.
        async pick(...labels) {
            await app.evaluate((_, wanted) => {
                let {items} = globalThis.shownMenu.menu;
                for (const label of wanted) {
                    const item = items.find(entry => entry.label === label);
                    if (!item) throw new Error(`No "${label}" in ${items.map(entry => entry.label).join(', ')}`);
                    if (item.submenu) items = item.submenu.items;
                    else item.click();
                }
                globalThis.shownMenu.callback();
            }, labels);
        },
        async open(name) {
            await row(name)
                .getByRole('button', {name: `Open ${name}`})
                .click();
        },
        async hasState(name, state) {
            await row(name).getByText(state, {exact: true}).waitFor();
        },
    };
}

async function waitForMenu(app) {
    const deadline = Date.now() + TIMEOUT_MS;
    while (!(await app.evaluate(() => Boolean(globalThis.shownMenu)))) {
        if (Date.now() > deadline) throw new Error('No menu was shown');
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

module.exports = {APP, openApp};
