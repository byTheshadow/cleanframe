import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  inspectImage,
  stripMetadata,
  detectFormat,
  formatBytes,
  extensionForMime,
} from '../js/metadata.js';
import { createZip, crc32, sanitizeFileName, uniqueName } from '../js/zip.js';
import { deflateSync, gzipSync, inflateSync } from 'node:zlib';

const root = new URL('../', import.meta.url);

async function fixture(name, type) {
  const bytes = await readFile(new URL(`tests/fixtures/${name}`, root));
  return new File([bytes], name, { type });
}

async function sample(name) {
  const bytes = await readFile(new URL(`assets/samples/${name}`, root));
  return new File([bytes], name, { type: 'image/jpeg' });
}

function allRows(analysis) {
  return analysis.groupList.flatMap((group) => group.rows);
}

function readZipEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let offset = bytes.length - 22; offset >= 0; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  assert.notEqual(eocd, -1, 'EOCD exists');
  const count = view.getUint16(eocd + 10, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  const entries = [];
  let cursor = centralOffset;
  for (let index = 0; index < count; index += 1) {
    assert.equal(view.getUint32(cursor, true), 0x02014b50);
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const crc = view.getUint32(cursor + 16, true);
    const size = view.getUint32(cursor + 20, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength);
    const name = new TextDecoder().decode(nameBytes);
    assert.equal(view.getUint32(localOffset, true), 0x04034b50);
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const data = bytes.subarray(dataStart, dataStart + size);
    entries.push({ name, flags, method, crc, size, data });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

test('sample JPEG exposes camera, GPS, XMP and IPTC metadata', async () => {
  const file = await sample('sample-01.jpg');
  const analysis = await inspectImage(file);
  assert.equal(analysis.format, 'jpeg');
  assert.equal(analysis.width, 1800);
  assert.equal(analysis.height, 1200);
  assert.equal(analysis.orientation, 1);
  assert.ok(analysis.metadataBytes > 1000);
  assert.equal(analysis.hasExif, true);
  assert.equal(analysis.hasXmp, true);
  assert.equal(analysis.hasIptc, true);
  assert.equal(analysis.hasGps, true);
  assert.ok(Math.abs(analysis.gps.latitude - 31.2401) < 0.00001);
  assert.ok(Math.abs(analysis.gps.longitude - 121.4904) < 0.00001);
  const rows = allRows(analysis);
  assert.ok(rows.some((row) => row.label === '相机型号' && row.value.includes('X-T5')));
  assert.ok(rows.some((row) => row.label === '作者' && row.value.includes('林屿')));
  assert.ok(rows.some((row) => row.label === '关键词' && row.value.includes('外滩')));
  assert.ok(analysis.risks.some((risk) => risk.id === 'gps'));
  assert.ok(analysis.risks.some((risk) => risk.id === 'serial'));
});

test('JPEG metadata is removed without changing dimensions', async () => {
  const file = await sample('sample-01.jpg');
  const before = await inspectImage(file);
  const output = await stripMetadata(file, before, { keepColorProfile: true });
  const after = await inspectImage(output.blob, 'clean.jpg');
  assert.equal(output.method, 'container-stripped');
  assert.equal(output.blob.type, 'image/jpeg');
  assert.equal(after.width, before.width);
  assert.equal(after.height, before.height);
  assert.equal(after.metadataBytes, 0);
  assert.equal(after.hasExif, false);
  assert.equal(after.hasXmp, false);
  assert.equal(after.hasIptc, false);
  assert.equal(after.gps, null);
  assert.ok(output.blob.size < file.size);
  const signature = new Uint8Array(await output.blob.arrayBuffer()).subarray(0, 3);
  assert.deepEqual([...signature], [0xff, 0xd8, 0xff]);
});

test('PNG text, iTXt and eXIf metadata is parsed and stripped', async () => {
  const file = await fixture('metadata.png', 'image/png');
  const before = await inspectImage(file, 'metadata.png');
  assert.equal(before.format, 'png');
  assert.equal(before.width, 720);
  assert.equal(before.hasExif, true);
  const rows = allRows(before);
  assert.ok(rows.some((row) => row.label === '标题' && row.value.includes('PNG 元数据测试')));
  assert.ok(rows.some((row) => row.label === '注释' && row.value.includes('Unicode iTXt')));
  assert.ok(before.metadataBytes > 0);

  const output = await stripMetadata(file, before);
  const after = await inspectImage(output.blob, 'clean.png');
  assert.equal(after.format, 'png');
  assert.equal(after.width, 720);
  assert.equal(after.height, 480);
  assert.equal(after.metadataBytes, 0);
  assert.equal(after.hasExif, false);
  assert.equal(after.groupList.length, 1, 'only the file group remains');
  const signature = new Uint8Array(await output.blob.arrayBuffer()).subarray(0, 8);
  assert.deepEqual([...signature], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
});

test('WebP EXIF and XMP metadata is parsed and stripped', async () => {
  const file = await fixture('metadata.webp', 'image/webp');
  const before = await inspectImage(file, 'metadata.webp');
  assert.equal(before.format, 'webp');
  assert.equal(before.width, 720);
  assert.equal(before.hasExif, true);
  assert.equal(before.hasXmp, true);
  const rows = allRows(before);
  assert.ok(rows.some((row) => row.label === '作者（XMP）' && row.value.includes('WebP Author')));
  assert.ok(before.metadataBytes > 0);

  const output = await stripMetadata(file, before);
  const after = await inspectImage(output.blob, 'clean.webp');
  assert.equal(after.format, 'webp');
  assert.equal(after.width, 720);
  assert.equal(after.height, 480);
  assert.equal(after.metadataBytes, 0);
  assert.equal(after.hasExif, false);
  assert.equal(after.hasXmp, false);
  const bytes = new Uint8Array(await output.blob.arrayBuffer());
  assert.equal(String.fromCharCode(...bytes.subarray(0, 4)), 'RIFF');
  assert.equal(String.fromCharCode(...bytes.subarray(8, 12)), 'WEBP');
});

test('EXIF orientation is reported for rotated files', async () => {
  const file = await fixture('orientation-6.jpg', 'image/jpeg');
  const analysis = await inspectImage(file);
  assert.equal(analysis.orientation, 6);
  assert.ok(allRows(analysis).some((row) => row.label === '方向' && row.value.includes('90°')));
});

test('format helpers are predictable', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(extensionForMime('image/jpeg'), 'jpg');
  assert.equal(extensionForMime('image/png'), 'png');
  assert.equal(extensionForMime('image/webp'), 'webp');
  const jpegHeader = new Uint8Array(12);
  jpegHeader.set([0xff, 0xd8, 0xff, 0xe0]);
  assert.equal(detectFormat(jpegHeader), 'jpeg');
  assert.equal(detectFormat(new Uint8Array(12)), null);
});

test('CRC32 and ZIP32 store entries are valid', async () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  assert.equal(sanitizeFileName('  坏/名字?.jpg  '), '坏-名字-.jpg');
  const used = new Set();
  assert.equal(uniqueName('photo.jpg', used), 'photo.jpg');
  assert.equal(uniqueName('photo.jpg', used), 'photo-2.jpg');

  const first = new Blob(['hello ']);
  const second = new Blob(['世界']);
  const zip = await createZip([
    { name: 'photo.jpg', blob: first },
    { name: 'photo.jpg', blob: second },
  ]);
  const bytes = new Uint8Array(await zip.arrayBuffer());
  const entries = readZipEntries(bytes);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].name, 'photo.jpg');
  assert.equal(entries[1].name, 'photo-2.jpg');
  assert.equal(entries[0].method, 0);
  assert.equal(entries[0].crc, crc32(new TextEncoder().encode('hello ')));
  assert.equal(new TextDecoder().decode(entries[0].data), 'hello ');
  assert.equal(new TextDecoder().decode(entries[1].data), '世界');
  assert.equal(entries[0].flags & 0x0800, 0x0800);
  assert.equal(entries[1].flags & 0x0800, 0x0800);
});

/* 像素隐写（NovelAI / stealth pnginfo）回归测试 ------------------------------ */

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

// 造一张 alpha 通道最低位携带 payload 的 RGBA PNG
function rgbaPngWithLsbPayload(size, payload) {
  const bits = [];
  for (const byte of payload) for (let k = 7; k >= 0; k -= 1) bits.push((byte >> k) & 1);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const raw = Buffer.alloc(size * (1 + size * 4));
  let bit = 0;
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (1 + size * 4);
    for (let x = 0; x < size; x += 1) {
      const p = rowStart + 1 + x * 4;
      raw[p] = 120;
      raw[p + 1] = 80;
      raw[p + 2] = 40;
      raw[p + 3] = 0xfe | (bit < bits.length ? bits[bit] : 0);
      bit += 1;
    }
  }

  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', deflateSync(raw)),
      pngChunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

// NovelAI's official alpha carrier: alpha.T.reshape() means pixels are read
// top-to-bottom in the first column, then top-to-bottom in the next column.
function novelAiPngWithAlphaPayload(size, metadata) {
  const compressed = gzipSync(Buffer.from(metadata, 'utf8'));
  const lengthBits = Buffer.alloc(4);
  lengthBits.writeUInt32BE(compressed.length * 8);
  const payload = Buffer.concat([
    Buffer.from('stealth_pngcomp', 'ascii'),
    lengthBits,
    compressed,
  ]);
  const bits = [];
  for (const byte of payload) for (let k = 7; k >= 0; k -= 1) bits.push((byte >> k) & 1);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const raw = Buffer.alloc(size * (1 + size * 4));
  let bit = 0;
  for (let x = 0; x < size; x += 1) {
    for (let y = 0; y < size; y += 1) {
      const p = y * (1 + size * 4) + 1 + x * 4;
      raw[p] = 120;
      raw[p + 1] = 80;
      raw[p + 2] = 40;
      raw[p + 3] = 0xfe | (bit < bits.length ? bits[bit] : 0);
      bit += 1;
    }
  }

  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', deflateSync(raw)),
      pngChunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

test('official NovelAI alpha-LSB layout is detected and removed', async () => {
  const hidden = JSON.stringify({ Comment: JSON.stringify({ prompt: 'NovelAI hidden prompt', seed: 42 }) });
  const input = novelAiPngWithAlphaPayload(40, hidden);
  const file = new File([input], 'novelai.png', { type: 'image/png' });

  const analysis = await inspectImage(file);
  assert.equal(analysis.stealth.found, true);
  assert.equal(analysis.stealth.signature, 'stealth_pngcomp');
  assert.equal(analysis.stealth.carrier, 'Alpha 通道');
  assert.equal(analysis.stealth.layout, 'NovelAI alpha LSB');
  assert.match(allRows(analysis).find((row) => row.label === '像素隐写').value, /NovelAI alpha LSB/);

  const result = await stripMetadata(file, analysis);
  assert.equal(result.method, 'pixels-rewritten');
  assert.equal(result.stealthRemoved, true);

  const cleaned = new Uint8Array(await result.blob.arrayBuffer());
  const recheck = await inspectImage(new File([cleaned], 'clean.png', { type: 'image/png' }));
  assert.equal(recheck.stealth.found, false, '清理后不应再检测到 NovelAI 隐写');

  const before = decodeRgba(input);
  const after = decodeRgba(cleaned);
  let rgbDiff = 0;
  let alphaMax = 0;
  for (let i = 0; i < before.width * before.height; i += 1) {
    const base = i * 4;
    for (const channel of [0, 1, 2]) {
      if (before.pixels[base + channel] !== after.pixels[base + channel]) rgbDiff += 1;
    }
    alphaMax = Math.max(alphaMax, Math.abs(before.pixels[base + 3] - after.pixels[base + 3]));
  }
  assert.equal(rgbDiff, 0, '清理 NovelAI alpha LSB 不应改动颜色通道');
  assert.ok(alphaMax <= 1, `alpha 最多只应差最低位，实测 ${alphaMax}`);
});

test('NovelAI alpha cleanup also removes PNG text metadata', async () => {
  const hidden = JSON.stringify({ Comment: JSON.stringify({ prompt: 'secret alpha prompt' }) });
  const png = Buffer.from(novelAiPngWithAlphaPayload(40, hidden));
  const textChunk = pngChunk('tEXt', Buffer.from('Comment\0secret text prompt'));
  const input = Buffer.concat([png.subarray(0, -12), textChunk, png.subarray(-12)]);
  const file = new File([input], 'both.png', { type: 'image/png' });
  const before = await inspectImage(file);
  assert.equal(before.stealth.found, true);
  assert.ok(before.metadataBytes > 0);
  const result = await stripMetadata(file, before);
  const bytes = Buffer.from(await result.blob.arrayBuffer());
  const after = await inspectImage(result.blob, 'clean.png');
  assert.equal(result.stealthRemoved, true);
  assert.equal(after.stealth.found, false);
  assert.equal(after.metadataBytes, 0);
  assert.equal(bytes.includes(Buffer.from('secret text prompt')), false);
  const pixels = decodeRgba(bytes).pixels;
  for (let i = 3; i < pixels.length; i += 4) assert.equal(pixels[i] & 1, 0);
});

test('pixel LSB steganography is reported instead of silently ignored', async () => {
  const hidden = JSON.stringify({ prompt: 'hidden prompt', seed: 42 });
  const payload = Buffer.concat([
    Buffer.from('stealth_pngcomp', 'ascii'),
    deflateSync(Buffer.from(hidden, 'utf8')),
  ]);

  const file = new File([rgbaPngWithLsbPayload(40, payload)], 'stealth.png', { type: 'image/png' });
  const analysis = await inspectImage(file);

  const field = allRows(analysis).find((row) => row.label === '像素隐写');
  assert.ok(field, '清单一栏应报告像素隐写');
  assert.match(field.value, /stealth_pngcomp/);
  assert.match(field.value, /hidden prompt/, '应能读出隐藏内容的一部分');
  assert.equal(analysis.stealth.found, true);
  assert.equal(analysis.stealth.carrier, 'Alpha 通道');
  assert.ok(
    analysis.risks.some((risk) => risk.id === 'stealth' && risk.severity === 'high'),
    '应作为高危项出现',
  );
});

// 造一张 RGB（无 alpha）的 PNG，载荷藏在 R/G/B 三个通道的最低位
function rgbPngWithLsbPayload(size, payload) {
  const bits = [];
  for (const byte of payload) for (let k = 7; k >= 0; k -= 1) bits.push((byte >> k) & 1);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB

  const raw = Buffer.alloc(size * (1 + size * 3));
  let bit = 0;
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (1 + size * 3);
    for (let x = 0; x < size; x += 1) {
      const p = rowStart + 1 + x * 3;
      raw[p] = (0xf0 | (bit < bits.length ? bits[bit] : 0)) & 0xff;
      bit += 1;
      raw[p + 1] = (0xa0 | (bit < bits.length ? bits[bit] : 0)) & 0xff;
      bit += 1;
      raw[p + 2] = (0x50 | (bit < bits.length ? bits[bit] : 0)) & 0xff;
      bit += 1;
    }
  }

  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', deflateSync(raw)),
      pngChunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

test('RGB-carrier steganography is detected and removed too', async () => {
  const json = JSON.stringify({ prompt: 'rgb carrier', seed: 7 });
  const payload = Buffer.concat([
    Buffer.from('stealth_rgbinfo', 'ascii'),
    Buffer.from(json, 'utf8'),
  ]);
  const input = rgbPngWithLsbPayload(48, payload);
  const file = new File([input], 'rgb.png', { type: 'image/png' });

  const analysis = await inspectImage(file);
  assert.equal(analysis.stealth.found, true);
  assert.equal(analysis.stealth.carrier, 'RGB 通道');

  const result = await stripMetadata(file, analysis);
  assert.equal(result.method, 'pixels-rewritten');
  assert.equal(result.stealthRemoved, true);

  const cleaned = new Uint8Array(await result.blob.arrayBuffer());
  const recheck = await inspectImage(new File([cleaned], 'clean.png', { type: 'image/png' }));
  assert.equal(recheck.stealth.found, false);

  // 颜色通道的最低位被清零，其它位不动
  const before = decodeRgba(input);
  const after = decodeRgba(cleaned);
  let maxDiff = 0;
  for (let i = 0; i < before.width * before.height; i += 1) {
    for (let channel = 0; channel < 3; channel += 1) {
      const delta = Math.abs(before.pixels[i * 3 + channel] - after.pixels[i * 3 + channel]);
      maxDiff = Math.max(maxDiff, delta);
    }
  }
  assert.ok(maxDiff <= 1, `颜色最多只应变一级，实测 ${maxDiff}`);
});

test('ordinary PNG without steganography is not flagged', async () => {
  const plain = new File([rgbaPngWithLsbPayload(40, Buffer.from('nothing hidden here'))], 'plain.png', {
    type: 'image/png',
  });
  const analysis = await inspectImage(plain);
  assert.equal(analysis.stealth.checked, true);
  assert.equal(analysis.stealth.found, false);
  assert.ok(!analysis.risks.some((risk) => risk.id === 'stealth'));
});

// 把 PNG 还原成 RGBA 像素，用来比对清理前后到底动了什么
function decodeRgba(bytes) {
  const buf = Buffer.from(bytes);
  let off = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat = [];
  while (off + 12 <= buf.length) {
    const length = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    if (type === 'IHDR') {
      width = buf.readUInt32BE(off + 8);
      height = buf.readUInt32BE(off + 12);
      colorType = buf[off + 17];
    }
    if (type === 'IDAT') idat.push(buf.subarray(off + 8, off + 8 + length));
    if (type === 'IEND') break;
    off += 12 + length;
  }

  const bpp = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const pixels = Buffer.alloc(stride * height);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos];
    pos += 1;
    const rowStart = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[pos];
      pos += 1;
      const a = x >= bpp ? pixels[rowStart + x - bpp] : 0;
      const b = y > 0 ? pixels[rowStart - stride + x] : 0;
      const c = x >= bpp && y > 0 ? pixels[rowStart - stride + x - bpp] : 0;
      let decoded = value;
      if (filter === 1) decoded = value + a;
      else if (filter === 2) decoded = value + b;
      else if (filter === 3) decoded = value + ((a + b) >> 1);
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        decoded = value + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
      pixels[rowStart + x] = decoded & 0xff;
    }
  }
  return { width, height, pixels };
}

test('stealth payload is removed from the pixels, not just from the chunks', async () => {
  const json = JSON.stringify({ prompt: 'hidden prompt', seed: 42 });
  const payload = Buffer.concat([
    Buffer.from('stealth_pngcomp', 'ascii'),
    deflateSync(Buffer.from(json, 'utf8')),
  ]);
  const input = rgbaPngWithLsbPayload(40, payload);
  const file = new File([input], 'stealth.png', { type: 'image/png' });

  const analysis = await inspectImage(file);
  assert.equal(analysis.stealth.found, true);

  const result = await stripMetadata(file, analysis);
  assert.equal(result.method, 'pixels-rewritten');
  assert.equal(result.stealthRemoved, true);

  const cleaned = new Uint8Array(await result.blob.arrayBuffer());
  const recheck = await inspectImage(new File([cleaned], 'clean.png', { type: 'image/png' }));
  assert.equal(recheck.stealth.found, false, '清理后不应再检测到隐写');

  const before = decodeRgba(input);
  const after = decodeRgba(cleaned);
  assert.equal(after.width, before.width);
  assert.equal(after.height, before.height);

  let rgbDiff = 0;
  let alphaMax = 0;
  for (let i = 0; i < before.width * before.height; i += 1) {
    const base = i * 4;
    for (const channel of [0, 1, 2]) {
      if (before.pixels[base + channel] !== after.pixels[base + channel]) rgbDiff += 1;
    }
    alphaMax = Math.max(alphaMax, Math.abs(before.pixels[base + 3] - after.pixels[base + 3]));
  }
  assert.equal(rgbDiff, 0, '颜色通道不应有任何改动');
  assert.ok(alphaMax <= 1, `alpha 最多只应差最低位，实测 ${alphaMax}`);
});

test('PNG without stealth data stays byte-for-byte identical after cleaning', async () => {
  const input = rgbaPngWithLsbPayload(40, Buffer.from('ordinary pixels, no signature'));
  const file = new File([input], 'plain.png', { type: 'image/png' });
  const analysis = await inspectImage(file);

  const result = await stripMetadata(file, analysis);
  assert.equal(result.method, 'container-stripped');
  assert.equal(result.stealthRemoved, false);
  assert.ok(
    Buffer.from(await result.blob.arrayBuffer()).equals(Buffer.from(input)),
    '没有隐写的图不应被重写',
  );
});
