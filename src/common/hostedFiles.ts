// The file that a page's address stands for, by its path from the hosted folder. Undefined if the address isn't valid.
export function getHostedFile(pathname: string): string | undefined {
    let decoded: string;
    try {
        decoded = decodeURIComponent(pathname);
    } catch {
        return undefined;
    }
    const parts = decoded.split('/').filter(part => part !== '' && part !== '.');
    if (parts.includes('..') || /[\0\\]/.test(decoded)) return undefined;
    if (decoded.endsWith('/')) parts.push('index.html');
    return parts.join('/');
}
