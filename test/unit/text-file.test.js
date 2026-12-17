'use strict';

// Opening and saving a file keeps its bytes, whatever encoding it has (server/utils/text-file.js).

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { decodeText, encodeText, detectEncoding } = require('../../server/utils/text-file');

const FILES = {
  utf8: Buffer.from('café ☕\r\n', 'utf8'),
  utf8bom: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('café', 'utf8')]),
  utf16le: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('café', 'utf16le')]),
  utf16be: Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('café', 'utf16le').swap16()]),
  'windows-1252': Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x80]),
};

test('each encoding is recognised, read as text and written back byte for byte', () => {
  for (const [name, bytes] of Object.entries(FILES)) {
    const file = decodeText(bytes);
    assert.ok(file, name);
    assert.equal(file.encoding, name);
    assert.ok(file.text.startsWith('café'), `${name}: ${JSON.stringify(file.text)}`);
    assert.deepEqual(encodeText(file.text, file.encoding), bytes, name);
  }
});

test('every windows-1252 byte survives a round trip', () => {
  const bytes = Buffer.from(Array.from({ length: 255 }, (_, i) => i + 1));
  const file = decodeText(bytes);
  assert.ok(file);
  assert.deepEqual(encodeText(file.text, file.encoding), bytes);
});

test('a character windows-1252 does not have turns the file into UTF-8 instead of being lost', () => {
  assert.equal(encodeText('né 日本', 'windows-1252').toString('utf8'), 'né 日本');
});

test('a file that is not text is not decoded', () => {
  assert.equal(detectEncoding(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13])), null);
  assert.equal(decodeText(Buffer.from('a\0b')), null);
});
