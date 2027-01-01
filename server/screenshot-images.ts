import { HttpError } from './http-error.ts';

export const MAX_SCREENSHOTS = 4;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_PIXELS = 24_000_000;
const MAX_SIDE = 8000;

export type ValidatedImage = {
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
  base64: string;
  width: number;
  height: number;
  bytes: number;
  detail: 'high' | 'original';
};

function parsePng(buf: Buffer): { width: number; height: number } | null {
  if (
    buf.length < 24 ||
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a ||
    buf.toString('ascii', 12, 16) !== 'IHDR'
  )
    return null;
  // Reject animated PNGs (acTL chunk).
  let off = 8;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    if (type === 'acTL') throw new HttpError(422, 'Use still JPG, PNG, or WebP screenshots.');
    if (type === 'IDAT' || type === 'IEND') break;
    off += 12 + len;
  }
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function parseJpeg(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null;
  let off = 2;
  while (off + 4 <= buf.length) {
    if (buf[off] !== 0xff) return null;
    while (off < buf.length && buf[off] === 0xff) off++;
    if (off >= buf.length) break;
    const marker = buf[off++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (off + 2 > buf.length) break;
    const len = buf.readUInt16BE(off);
    if (len < 2 || off + len > buf.length) break;
    // Start-of-frame markers carrying height and width (excluding DHT/DAC/JPG).
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc &&
      len >= 7
    ) {
      return { height: buf.readUInt16BE(off + 3), width: buf.readUInt16BE(off + 5) };
    }
    off += len;
  }
  return null;
}

function parseWebp(buf: Buffer): { width: number; height: number } | null {
  if (
    buf.length < 30 ||
    buf.toString('ascii', 0, 4) !== 'RIFF' ||
    buf.toString('ascii', 8, 12) !== 'WEBP'
  )
    return null;
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X') {
    const flags = buf[20];
    if (flags & 0x02) throw new HttpError(422, 'Use still JPG, PNG, or WebP screenshots.');
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return { width, height };
  }
  if (chunk === 'VP8 ' && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L' && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return null;
}

export function validateScreenshotImages(rawImages: unknown): ValidatedImage[] {
  if (!Array.isArray(rawImages) || rawImages.length < 1 || rawImages.length > MAX_SCREENSHOTS)
    throw new HttpError(400, `Upload between 1 and ${MAX_SCREENSHOTS} screenshots.`);
  let totalBytes = 0;
  const validated: ValidatedImage[] = [];
  for (const item of rawImages) {
    if (typeof item !== 'string')
      throw new HttpError(400, 'Each screenshot must be a base64-encoded image.');
    const stripped = item.trim().replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
    // Base64 expands 3 bytes to 4 characters; reject oversize strings before allocating a Buffer.
    if (
      !stripped ||
      stripped.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4 ||
      stripped.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(stripped)
    )
      throw new HttpError(422, 'Use JPG, PNG, or WebP screenshots up to 4 MB each.');
    const buf = Buffer.from(stripped, 'base64');
    if (!buf.length || buf.length > MAX_IMAGE_BYTES)
      throw new HttpError(413, 'Each screenshot must be 4 MB or smaller.');
    totalBytes += buf.length;
    if (totalBytes > MAX_TOTAL_IMAGE_BYTES)
      throw new HttpError(413, 'Total upload size must be 12 MB or smaller.');

    let mime: ValidatedImage['mime'] | null = null;
    let dims: { width: number; height: number } | null = null;
    if ((dims = parseJpeg(buf))) mime = 'image/jpeg';
    else if ((dims = parsePng(buf))) mime = 'image/png';
    else if ((dims = parseWebp(buf))) mime = 'image/webp';
    if (!mime || !dims)
      throw new HttpError(422, 'Unsupported image. Use still JPG, PNG, or WebP screenshots.');
    if (
      dims.width < 1 ||
      dims.height < 1 ||
      dims.width > MAX_SIDE ||
      dims.height > MAX_SIDE ||
      dims.width * dims.height > MAX_PIXELS
    )
      throw new HttpError(
        422,
        'Screenshot dimensions are too large. Crop or resize and try again.',
      );

    // GPT-5.4-mini high detail caps at 2000px; use original detail for tall phone screenshots so small text stays crisp.
    const tall = dims.height / dims.width > 1.8 || Math.max(dims.width, dims.height) > 2000;
    validated.push({
      mime,
      base64: stripped,
      width: dims.width,
      height: dims.height,
      bytes: buf.length,
      detail: tall ? 'original' : 'high',
    });
  }
  return validated;
}
