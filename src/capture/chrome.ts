import fs from 'fs';
import puppeteer, {Browser} from 'puppeteer';
import {closeWithTimeout, delay} from '../common/helpers';
import {killGroup, listProcesses} from '../common/processGroup';
import {findChromeGroups, WorkerRun} from '../workers/workerRun';

const LAUNCH_TIMEOUT_MS = 2 * 60 * 1000;
const CLOSE_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 100;

// One Chrome for one capture, with its own profile.
export class Chrome {
    static readonly #open = new Set<Chrome>();
    readonly #profilePath = WorkerRun.current.makeChromeProfile();
    #launch: Promise<Browser> | undefined;

    static async closeAll(): Promise<void> {
        await Promise.all([...this.#open].map(chrome => chrome.close()));
    }

    launch(): Promise<Browser> {
        Chrome.#open.add(this);
        this.#launch = puppeteer.launch({
            headless: true,
            args: ['--hide-scrollbars', '--enable-gpu', '--no-zygote', '--no-sandbox'],
            userDataDir: this.#profilePath,
            timeout: LAUNCH_TIMEOUT_MS,
            protocolTimeout: 0,
            handleSIGINT: false,
            handleSIGTERM: false,
            handleSIGHUP: false,
            acceptInsecureCerts: true,
        });
        // Closing also waits for this, so a failure is never left unhandled.
        this.#launch.catch(() => {});
        return this.#launch;
    }

    // Closes Chrome, or force-stops it and its child processes after 5 seconds, then removes its profile.
    async close(): Promise<'closed' | 'force-stopped'> {
        const deadline = Date.now() + CLOSE_TIMEOUT_MS;
        try {
            const browser = await this.#settled(deadline);
            if (browser) await closeWithTimeout(browser.close(), 'browser.close', Math.max(0, deadline - Date.now()));
        } catch {
            // Whatever went wrong, the process list below shows what is still running.
        }

        // Child processes can outlive the main one for a moment.
        let groups = await this.#findGroups();
        while (groups.length > 0 && Date.now() < deadline) {
            await delay(POLL_INTERVAL_MS);
            groups = await this.#findGroups();
        }
        for (const group of groups) await killGroup(group);
        fs.rmSync(this.#profilePath, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
        Chrome.#open.delete(this);
        return groups.length > 0 ? 'force-stopped' : 'closed';
    }

    // A capture can end while its Chrome is still opening.
    async #settled(deadline: number): Promise<Browser | undefined> {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<undefined>(resolve => {
            timer = setTimeout(() => resolve(undefined), Math.max(0, deadline - Date.now()));
        });
        try {
            return await Promise.race([this.#launch, timeout]);
        } finally {
            clearTimeout(timer);
        }
    }

    async #findGroups(): Promise<Array<number>> {
        return findChromeGroups(await listProcesses(), this.#profilePath);
    }
}
