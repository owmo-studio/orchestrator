import {Menu, type BrowserWindow, type MenuItemConstructorOptions} from 'electron';
import type {MenuItem} from '../shared/api';

export function showMenu(window: BrowserWindow, items: Array<MenuItem>): Promise<string | null> {
    return new Promise(resolve => {
        const build = (item: MenuItem): MenuItemConstructorOptions => {
            if (item.type === 'separator') return {type: 'separator'};
            if (item.type === 'text') return {label: item.label, enabled: false};
            if (item.type === 'submenu') return {label: item.label, submenu: item.items.map(build)};
            return {label: item.label, click: () => resolve(item.id), ...(item.checked !== undefined && {type: 'checkbox', checked: item.checked})};
        };
        // The menu can close just before it says what was chosen.
        Menu.buildFromTemplate(items.map(build)).popup({window, callback: () => setTimeout(() => resolve(null), 200)});
    });
}

// `changeServer` is left out when the address comes from .env or the test server's is fixed.
export function setAppMenu(changeServer: (() => void) | undefined): void {
    Menu.setApplicationMenu(
        Menu.buildFromTemplate([
            {
                role: 'appMenu',
                submenu: [
                    {role: 'about'},
                    {type: 'separator'},
                    ...(changeServer ? [{label: 'Change server…', accelerator: 'Command+,', click: changeServer}, {type: 'separator' as const}] : []),
                    {role: 'hide'},
                    {role: 'hideOthers'},
                    {role: 'unhide'},
                    {type: 'separator'},
                    {role: 'quit'},
                ],
            },
            {role: 'editMenu'},
            {role: 'viewMenu'},
            {role: 'windowMenu'},
        ]),
    );
}
