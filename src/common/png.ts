import {crc32} from 'zlib';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const HEADER_LENGTH = 13;
// Every chunk has a 4 byte length, a 4 byte type and a 4 byte checksum around its data.
const CHUNK_OVERHEAD = 12;

// Checks the file's structure and checksums, without the cost of decoding its pixels.
export function assertCompletePng(png: Buffer, width: number, height: number): void {
    const canvas = `${width} × ${height} px canvas`;
    if (png.length === 0) {
        throw new Error(`Chrome returned no image for the ${canvas}. It may be too large for Chrome to save`);
    }

    const incomplete = (reason: string) => new Error(`Chrome returned an incomplete PNG for the ${canvas}: ${reason}`);
    if (!png.subarray(0, SIGNATURE.length).equals(SIGNATURE)) throw incomplete('it is not a PNG file');

    let offset = SIGNATURE.length;
    let hasPixels = false;
    for (let index = 0; ; index++) {
        if (offset + CHUNK_OVERHEAD > png.length) throw incomplete('the file ends early');
        const length = png.readUInt32BE(offset);
        const end = offset + CHUNK_OVERHEAD + length;
        if (end > png.length) throw incomplete('the file ends early');

        const type = png.toString('latin1', offset + 4, offset + 8);
        if (crc32(png.subarray(offset + 4, end - 4)) !== png.readUInt32BE(end - 4)) throw incomplete(`its ${type} data is damaged`);

        if (index === 0) {
            if (type !== 'IHDR' || length !== HEADER_LENGTH) throw incomplete('its header is missing');
            const pngWidth = png.readUInt32BE(offset + 8);
            const pngHeight = png.readUInt32BE(offset + 12);
            if (pngWidth !== width || pngHeight !== height) {
                throw new Error(`The PNG is ${pngWidth} × ${pngHeight} px, which doesn't match the ${canvas}`);
            }
        }
        if (type === 'IDAT') hasPixels = true;
        if (type === 'IEND') {
            if (!hasPixels) throw incomplete('it has no image data');
            return;
        }
        offset = end;
    }
}
