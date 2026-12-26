import fs from 'fs';
import path from 'path';

interface Settings {
    address?: string;
}

// An installed app has no .env, so it keeps the server's address itself.
export class SettingsFile {
    constructor(readonly path: string) {}

    read(): Settings {
        try {
            const {address} = JSON.parse(fs.readFileSync(this.path, 'utf-8')) as Settings;
            return typeof address === 'string' && address ? {address} : {};
        } catch {
            return {};
        }
    }

    write(settings: Settings): void {
        fs.mkdirSync(path.dirname(this.path), {recursive: true});
        fs.writeFileSync(this.path, JSON.stringify(settings, null, 4));
    }
}

// Such as "my-server.local:7233". The port can be left out.
export function parseAddress(text: string): string {
    const match = text.trim().match(/^([a-z0-9.-]+|\[[0-9a-f:]+\])(?::(\d{1,5}))?$/i);
    if (!match || Number(match[2] ?? 7233) > 65535) throw new Error('Write the address like my-server.local:7233');
    return `${match[1]}:${match[2] ?? 7233}`;
}
