import { expect, test } from 'bun:test';

import './dom-shim.js';

import Packet from '#/io/Packet.js';
import { ServerProt } from '#/io/ServerProt.js';

import type { LiteClient } from './LiteClient.js';
import { dispatch } from './protocol/incoming.js';

function hint(client: LiteClient, type: number, x = 0, z = 0, height = 0): void {
    const packet = Packet.alloc(0);
    packet.p1(type);
    packet.p2(x);
    packet.p2(z);
    packet.p1(height);
    packet.pos = 0;
    dispatch(client, ServerProt.HINT_ARROW, packet, 6);
}

test('coordinate hints follow the current tile and offset on each client', () => {
    const a = { activate() {}, hintType: 0 } as LiteClient;
    const b = { activate() {}, hintType: 0 } as LiteClient;
    for (const [type, dx, dz] of [[2, 64, 64], [3, 0, 64], [4, 128, 64], [5, 64, 0], [6, 64, 128]]) {
        hint(a, type, 2794, 9590, 60);
        expect(a).toMatchObject({ hintType: 2, hintTileX: 2794, hintTileZ: 9590, hintHeight: 60, hintOffsetX: dx, hintOffsetZ: dz });
        expect(b.hintType).toBe(0);
    }
    hint(a, 2, 2783, 9579, 32);
    expect(a).toMatchObject({ hintTileX: 2783, hintTileZ: 9579, hintHeight: 32 });
    hint(a, -1);
    expect(a.hintType).toBe(0);
});

test('actor hints replace a tile hint and retain the full slot', () => {
    const client = { activate() {}, hintType: 0 } as LiteClient;
    hint(client, 2, 2794, 9590, 60);
    hint(client, 1, 1234);
    expect(client).toMatchObject({ hintType: 1, hintNpc: 1234 });
    hint(client, 10, 1025);
    expect(client).toMatchObject({ hintType: 10, hintPlayer: 1025 });
});
