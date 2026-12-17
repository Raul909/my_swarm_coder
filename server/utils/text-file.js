'use strict';

// ─── Text files as they are on disk ──────────────────────────────────────────
// Reading every file as UTF-8 and writing UTF-8 back damages the ones that are not: a Latin-1
// "é" became "�" on the next save, and a UTF-16 file (Windows PowerShell's `>` writes those)
// opened as garbage. The encoding is worked out from the bytes, and a save keeps it.

/** @typedef {'utf8' | 'utf8bom' | 'utf16le' | 'utf16be' | 'windows-1252'} Encoding */

const BOM = { utf8bom: Buffer.from([0xef, 0xbb, 0xbf]), utf16le: Buffer.from([0xff, 0xfe]), utf16be: Buffer.from([0xfe, 0xff]) };

/**
 * The encoding of a text file, or null when it is not text (a NUL byte near the start).
 * @param {Buffer} buf
 * @returns {Encoding | null}
 */
function detectEncoding(buf) {
  for (const [name, bom] of Object.entries(BOM)) if (buf.subarray(0, bom.length).equals(bom)) return /** @type {Encoding} */ (name);
  if (buf.subarray(0, 8192).includes(0)) return null;
  try { new TextDecoder('utf-8', { fatal: true }).decode(buf); return 'utf8'; } catch (e) { return 'windows-1252'; }
}

/**
 * @param {Buffer} buf
 * @returns {{ text: string, encoding: Encoding } | null} null for a file that is not text
 */
function decodeText(buf) {
  const encoding = detectEncoding(buf);
  if (!encoding) return null;
  const label = { utf8: 'utf-8', utf8bom: 'utf-8', utf16le: 'utf-16le', utf16be: 'utf-16be', 'windows-1252': 'windows-1252' }[encoding];
  return { text: new TextDecoder(label).decode(buf), encoding };   // TextDecoder drops the BOM
}

/** @type {Map<string, number> | null} */
let cp1252 = null;

/**
 * Text as bytes in an encoding. Text that windows-1252 cannot hold is written as UTF-8 instead
 * of losing the characters.
 * @param {string} text
 * @param {Encoding} [encoding]
 * @returns {Buffer}
 */
function encodeText(text, encoding = 'utf8') {
  if (encoding === 'utf8bom') return Buffer.concat([BOM.utf8bom, Buffer.from(text, 'utf8')]);
  if (encoding === 'utf16le') return Buffer.concat([BOM.utf16le, Buffer.from(text, 'utf16le')]);
  if (encoding === 'utf16be') return Buffer.concat([BOM.utf16be, Buffer.from(text, 'utf16le').swap16()]);
  if (encoding === 'windows-1252') {
    if (!cp1252) {
      const all = new TextDecoder('windows-1252').decode(Uint8Array.from({ length: 256 }, (_, i) => i));
      cp1252 = new Map([...all].map((c, i) => [c, i]));
    }
    const bytes = [];
    for (const c of text) {
      const b = cp1252.get(c);
      if (b === undefined) return Buffer.from(text, 'utf8');
      bytes.push(b);
    }
    return Buffer.from(bytes);
  }
  return Buffer.from(text, 'utf8');
}

module.exports = { detectEncoding, decodeText, encodeText };
