import { expect, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { unpackOnDemand } from '#/io/unpackOnDemand.js';

test('map data excludes the cache version from the gzip size field', () => {
    const raw = new Uint8Array([3, 1, 4, 1, 5]);
    const compressed = gzipSync(raw);
    for (const version of [1, 289, 65535]) {
        const entry = new Uint8Array(compressed.length + 2);
        entry.set(compressed);
        new DataView(entry.buffer).setUint16(compressed.length, version);
        expect(unpackOnDemand(entry)).toEqual(raw);
    }
});

test('invalid compressed map data fails instead of returning an empty square', () => {
    expect(() => unpackOnDemand(new Uint8Array(24))).toThrow();
});
