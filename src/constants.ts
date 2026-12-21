// Standard tool bodies use JS string lengths (UTF-16 code units), not bytes.
export const CHARACTER_LIMIT = 50_000;
export const SEARCH_MAX_COLUMNS = 500;
export const SEARCH_MAX_MATCHES = 500;
export const LIST_MAX_ENTRIES = 1_000;

// --- Image reading support ---

/** Maximum image file size (10MB). Base64 encoding adds ~33% overhead. */
export const IMAGE_SIZE_LIMIT = 10 * 1024 * 1024;

/** Number of leading bytes to read for magic-byte sniffing and binary detection. */
export const FILE_SNIFF_SIZE = 4096;

/** A supported extension requires an image signature; it is never proof of the format. */
export const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

/**
 * Sniff the MIME type of a file from its leading bytes (magic bytes).
 * Returns null if the bytes don't match any known image signature.
 */
export function sniffImageMime(bytes: Uint8Array): string | null {
  if ([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, i) => bytes[i] === byte)) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

// --- Binary file detection ---

/**
 * Determine whether a file is binary (should not be read as text).
 * Uses content-based detection only (no extension reliance):
 * 1. Contains a null byte (0x00) → true
 * 2. Ratio of non-printable bytes > 30% → true
 *
 * @param filepath - File path (reserved for future use, not currently used)
 * @param bytes    - Leading bytes of the file (recommend 4096 bytes)
 */
export function isBinaryFile(filepath: string, bytes: Uint8Array): boolean {
  if (bytes.length === 0) {
    return false;
  }

  // 1. Null byte detection - text files almost never contain 0x00
  let nonPrintableCount = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x00) {
      return true;
    }
    // Count non-printable bytes (excluding common whitespace: \t=9, \n=10, \r=13)
    if (b < 9 || (b > 13 && b < 32)) {
      nonPrintableCount++;
    }
  }

  // 2. Non-printable ratio threshold
  return nonPrintableCount / bytes.length > 0.3;
}
