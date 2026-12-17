/**
 * Width and height of a PNG or JPEG from its header, without decoding the pixels. OCR decodes the whole image into
 * memory, so a small file that declares a huge image (a decompression bomb) must be refused before that.
 * Returns null when the bytes are neither a PNG nor a JPEG with a readable frame header.
 */
export function imageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  return pngDimensions(bytes) ?? jpegDimensions(bytes);
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function pngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24 || PNG_SIGNATURE.some((value, index) => bytes[index] !== value)) return null;
  // The first chunk must be IHDR: width and height are big-endian 32-bit integers right after its type.
  if (String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!) !== "IHDR") return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

/**
 * Checks PNG chunk framing (IHDR, at least one IDAT, valid chunk bounds, and IEND) before handing bytes to
 * Tesseract/Leptonica. Returns an error reason when a PNG is truncated or structurally corrupt, or null when valid
 * (or not a PNG). Catching broken PNGs here avoids libpng writing "libpng error: Read Error" directly to stderr.
 */
const CRC32_TABLE = Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  return crc >>> 0;
});

function pngCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function validatePngStructure(bytes: Uint8Array): string | null {
  if (bytes.length < PNG_SIGNATURE.length || PNG_SIGNATURE.some((value, index) => bytes[index] !== value)) return null;
  if (bytes.length < 33) return "truncated PNG header";
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13 || String.fromCharCode(...bytes.subarray(12, 16)) !== "IHDR") {
    return "invalid PNG header (IHDR must be first)";
  }
  if (bytes[26] !== 0 || bytes[27] !== 0 || (bytes[28] ?? 2) > 1) return "invalid PNG IHDR format";
  let offset = 8;
  let sawIdat = false;
  let idatBytes = 0;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    const nextOffset = offset + 12 + length;
    if (nextOffset > bytes.length) return `truncated PNG ${type} chunk`;
    const expectedCrc = view.getUint32(nextOffset - 4);
    if (pngCrc32(bytes.subarray(offset + 4, nextOffset - 4)) !== expectedCrc) {
      return `corrupt PNG ${type} chunk (CRC mismatch)`;
    }
    if (type === "IHDR" && offset !== 8) return "invalid PNG (duplicate IHDR)";
    if (type === "IDAT") {
      sawIdat = true;
      idatBytes += length;
    } else if (type === "IEND") {
      if (length !== 0) return "invalid PNG IEND chunk";
      if (!sawIdat || idatBytes === 0) return "incomplete PNG image data";
      return null;
    }
    offset = nextOffset;
  }
  return "truncated PNG image (missing IEND)";
}

/** Start-of-frame markers (baseline, progressive, lossless...); C4, C8 and CC are other segments. */
function isStartOfFrame(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1]!;
    // Fill bytes and markers without a length.
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = view.getUint16(offset + 2);
    if (length < 2) return null;
    if (isStartOfFrame(marker)) {
      if (offset + 9 > bytes.length) return null;
      const height = view.getUint16(offset + 5);
      const width = view.getUint16(offset + 7);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += 2 + length;
  }
  return null;
}
