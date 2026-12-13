'use strict';

// ─── Look inside a zip before unpacking it ───────────────────────────────────
// A .vsix is a zip. The 50 MB limit on the file says little about what it unpacks to: a few KB
// of deflated zeros can become gigabytes (V-03). inspectZip reads the zip's index, adds up what
// every entry says it holds, refuses a total over the limit, and then checks each entry by
// inflating it with a hard output limit, so an entry that lies about its size is caught too.
// Nothing is written to disk. The unpacking itself is still done by tar or unzip.

const zlib = require('zlib');

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

const refuse = (message) => Object.assign(new Error(message), { status: 400 });

/**
 * @param {Buffer} buf the whole .vsix
 * @param {{ maxBytes: number, maxFiles: number }} limits
 * @returns {{ files: number, bytes: number }}
 */
function inspectZip(buf, { maxBytes, maxFiles }) {
  const damaged = () => refuse('That is not a usable .vsix: its zip index is missing or damaged.');
  const tooBig = () => refuse(`That file unpacks to more than ${Math.round(maxBytes / 1048576)} MB or ${maxFiles.toLocaleString('en-US')} files, so it was not unpacked.`);

  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw damaged();
  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  // Zip64 is for archives past 4 GB or 65,535 entries: far over the limit for an extension.
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw tooBig();
  if (total > maxFiles) throw tooBig();
  if (cdOffset + cdSize > eocd) throw damaged();

  /** @type {{ name: string, method: number, flags: number, comp: number, size: number, local: number }[]} */
  const entries = [];
  let pos = cdOffset;
  let bytes = 0;
  for (let n = 0; n < total; n++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== CENTRAL) throw damaged();
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const entry = {
      name: buf.toString('utf8', pos + 46, pos + 46 + nameLen),
      flags: buf.readUInt16LE(pos + 8), method: buf.readUInt16LE(pos + 10),
      comp: buf.readUInt32LE(pos + 20), size: buf.readUInt32LE(pos + 24), local: buf.readUInt32LE(pos + 42),
    };
    bytes += entry.size;
    if (bytes > maxBytes) throw tooBig();
    entries.push(entry);
    pos += 46 + nameLen + extraLen + commentLen;
  }

  // The index says the total is fine. Check that each entry really holds what it says.
  for (const e of entries) {
    if (e.name.endsWith('/') && e.size === 0) continue;
    if (e.flags & 1) throw refuse('That .vsix holds encrypted files, so it was not unpacked.');
    if (e.local + 30 > buf.length || buf.readUInt32LE(e.local) !== LOCAL) throw damaged();
    const start = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
    if (start + e.comp > buf.length) throw damaged();
    const data = buf.subarray(start, start + e.comp);
    if (e.method === 0) {
      if (e.comp !== e.size) throw refuse('That .vsix has an entry whose size does not match, so it was not unpacked.');
    } else if (e.method === 8) {
      let out;
      try { out = zlib.inflateRawSync(data, { maxOutputLength: e.size + 1 }); } catch { throw refuse('That .vsix has an entry that unpacks larger than it says, or is damaged, so it was not unpacked.'); }
      if (out.length !== e.size) throw refuse('That .vsix has an entry whose size does not match, so it was not unpacked.');
    } else {
      throw refuse('That .vsix uses a compression Swarm does not accept.');
    }
  }
  return { files: entries.length, bytes };
}

module.exports = { inspectZip };
