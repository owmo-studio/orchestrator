import fs from 'fs';
import http from 'http';
import type {AddressInfo} from 'net';
import path from 'path';
import {pipeline} from 'stream';
import {getHostedFile} from '../common/hostedFiles';

// Chrome only runs a module or a stylesheet that has the right type. It works out most others by itself.
const TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json',
    '.txt': 'text/plain; charset=utf-8',
    '.wasm': 'application/wasm',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
};

export interface FileServer {
    address: string;
    close: () => Promise<void>;
}

// Hosts a folder for the Chrome on this machine, on any free port. Other machines can't reach it.
// Chrome trusts pages from 127.0.0.1 like those over https, which WebGPU needs.
export async function hostFolder(root: string): Promise<FileServer> {
    const server = http.createServer((request, response) => {
        void answer(root, request, response).catch(() => {
            if (!response.headersSent) response.writeHead(500);
            response.end();
        });
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject).listen(0, '127.0.0.1', () => resolve());
    });
    const {port} = server.address() as AddressInfo;
    return {
        address: `http://127.0.0.1:${port}`,
        close: () =>
            new Promise(resolve => {
                server.close(() => resolve());
                server.closeAllConnections();
            }),
    };
}

async function answer(root: string, {method, url = '/', headers}: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    if (method !== 'GET' && method !== 'HEAD') return void response.writeHead(405).end();
    // Read as text, because an address that starts with "//" would otherwise count as another server.
    const [pathname, ...query] = url.split('?');
    const name = getHostedFile(pathname);
    const file = name === undefined ? undefined : path.join(root, name);
    const stats = file && (await fs.promises.stat(file).catch(() => undefined));
    if (!file || !stats) return void response.writeHead(404).end();
    // A page finds the files next to it only if the address of its folder ends with a slash.
    if (stats.isDirectory()) return void response.writeHead(301, {location: `/${encodeURI(name!)}/${query.length ? `?${query.join('?')}` : ''}`}).end();

    const {size} = stats;
    const common = {
        'content-type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
        'accept-ranges': 'bytes',
        'cache-control': 'no-store',
    };
    // Chrome asks for parts of a video to move around in it.
    const range = /^bytes=(\d+)-(\d*)$/.exec(headers.range ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (range && start > end) return void response.writeHead(416, {'content-range': `bytes */${size}`}).end();
    response.writeHead(range ? 206 : 200, {
        ...common,
        'content-length': end - start + 1,
        ...(range && {'content-range': `bytes ${start}-${end}/${size}`}),
    });
    if (method === 'HEAD' || size === 0) return void response.end();
    // An error can only be that Chrome has gone, or that the file has. Either way it ends the answer.
    pipeline(fs.createReadStream(file, {start, end}), response, () => {});
}
