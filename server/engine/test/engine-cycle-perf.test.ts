import { expect, test } from 'bun:test';
import { join } from 'node:path';
import CollisionEngine from '../src/engine/routefinder/CollisionEngine';
import { canTravel } from '../src/engine/routefinder/StepValidator';
import { CollisionFlag, CollisionType } from '../src/engine/routefinder/flags';
import * as rsbuf from '../src/network/rsbuf/index';

test('large NPC steps restore shared occupancy after a player leaves an overlapping tile', () => {
    const x = 3534, z = 3534;
    for (const size of [3, 4]) {
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
            const engine = new CollisionEngine();
            engine.changeNpc(x, z, 0, size, true);
            // PathingEntity clears NPC_OCC when a player leaves a tile inside this footprint.
            engine.changeNpc(x + 1, z + 1, 0, 1, false);
            engine.moveSquare(x, z, 0, x + dx, z + dz, 0, size, CollisionFlag.NPC_OCC);
            for (let i = -1; i <= size; i++) {
                for (let j = -1; j <= size; j++) {
                    const inside = i >= dx && i < dx + size && j >= dz && j < dz + size;
                    expect(engine.get(x + i, z + j, 0) & CollisionFlag.NPC_OCC).toBe(inside ? CollisionFlag.NPC_OCC : 0);
                }
            }
        }
    }
});

function refStep1x1NormalAndOcc(
    flags: CollisionEngine,
    y: number,
    srcX: number,
    srcZ: number,
    dx: number,
    dz: number,
    extraFlag: number,
    occMask: number
): number {
    let stepX = 0;
    let stepZ = 0;
    if (canTravel(flags, y, srcX, srcZ, dx, dz, 1, extraFlag, CollisionType.NORMAL)) {
        stepX = dx;
        stepZ = dz;
    } else if (dx !== 0 && canTravel(flags, y, srcX, srcZ, dx, 0, 1, extraFlag, CollisionType.NORMAL)) {
        stepX = dx;
    } else if (dz !== 0 && canTravel(flags, y, srcX, srcZ, 0, dz, 1, extraFlag, CollisionType.NORMAL)) {
        stepZ = dz;
    }
    if (occMask !== 0) {
        if (stepX !== 0 || stepZ !== 0) {
            flags.moveSquare(srcX, srcZ, y, srcX + stepX, srcZ + stepZ, y, 1, occMask);
        } else {
            flags.ensureSquare(srcX, srcZ, y, 1, occMask);
        }
    }
    return (stepX + 1) | ((stepZ + 1) << 2);
}

test('step1x1NormalAndOcc matches reference canTravel + occupancy across interior, borders, walls and unallocated zones', () => {
    const dirs: [number, number][] = [
        [-1, -1], [-1, 0], [-1, 1],
        [0, -1],           [0, 1],
        [1, -1],  [1, 0],  [1, 1],
    ];
    // Test interior (3220,3220) and all zone borders (3216..3223 => local 0..7)
    const origins: [number, number][] = [
        [3220, 3220], // interior
        [3216, 3220], // west border (lx=0)
        [3223, 3220], // east border (lx=7)
        [3220, 3216], // south border (lz=0)
        [3220, 3223], // north border (lz=7)
        [3216, 3216], // SW corner
        [3223, 3223], // NE corner
    ];
    const extraFlag = CollisionFlag.BLOCK_NPC_AND_PLAYERS | CollisionFlag.NPC_OCC | CollisionFlag.PLAYER_OCC;
    const occMasks = [0, CollisionFlag.NPC_OCC, CollisionFlag.NPC_OCC | CollisionFlag.BLOCK_NPC_AND_PLAYERS];

    // Pattern bitmasks for blocking the 3 neighbor tiles (x-step, z-step, diag-step)
    const blockChoices = [
        CollisionFlag.OPEN,
        CollisionFlag.LOC,
        CollisionFlag.NPC_OCC,
        CollisionFlag.WALL_NORTH,
        CollisionFlag.WALL_EAST,
        CollisionFlag.WALL_SOUTH,
        CollisionFlag.WALL_WEST,
    ];

    for (const [sx, sz] of origins) {
        for (const [dx, dz] of dirs) {
            for (const occMask of occMasks) {
                for (let bIdx = 0; bIdx < blockChoices.length; bIdx++) {
                    const fRef = new CollisionEngine();
                    const fOpt = new CollisionEngine();

                    // Allocate surrounding zones for both engines (except bIdx === 0 on one case where dest zone stays unallocated)
                    for (let ox = -1; ox <= 1; ox++) {
                        for (let oz = -1; oz <= 1; oz++) {
                            fRef.allocateIfAbsent(sx + ox, sz + oz, 0);
                            fOpt.allocateIfAbsent(sx + ox, sz + oz, 0);
                        }
                    }
                    if (occMask !== 0) {
                        fRef.add(sx, sz, 0, occMask);
                        fOpt.add(sx, sz, 0, occMask);
                    }
                    const blk = blockChoices[bIdx]!;
                    // Block diagonal, or X, or Z depending on index
                    if (bIdx % 3 === 1) {
                        fRef.add(sx + dx, sz + dz, 0, blk);
                        fOpt.add(sx + dx, sz + dz, 0, blk);
                    } else if (bIdx % 3 === 2) {
                        fRef.add(sx + dx, sz, 0, blk);
                        fOpt.add(sx + dx, sz, 0, blk);
                    } else if (blk !== CollisionFlag.OPEN) {
                        fRef.add(sx, sz + dz, 0, blk);
                        fOpt.add(sx, sz + dz, 0, blk);
                    }

                    fRef.freezeBaseline();
                    fOpt.freezeBaseline();

                    const rRef = refStep1x1NormalAndOcc(fRef, 0, sx, sz, dx, dz, extraFlag, occMask);
                    const rOpt = fOpt.step1x1NormalAndOcc(0, sx, sz, dx, dz, extraFlag, occMask);
                    expect(rOpt).toBe(rRef);

                    for (let ox = -1; ox <= 1; ox++) {
                        for (let oz = -1; oz <= 1; oz++) {
                            expect(fOpt.get(sx + ox, sz + oz, 0)).toBe(fRef.get(sx + ox, sz + oz, 0));
                        }
                    }

                    // Verify dirty bitmap restores baseline cleanly
                    expect(fOpt.restoreBaseline()).toBe(true);
                    expect(fRef.restoreBaseline()).toBe(true);
                    for (let ox = -1; ox <= 1; ox++) {
                        for (let oz = -1; oz <= 1; oz++) {
                            expect(fOpt.get(sx + ox, sz + oz, 0)).toBe(fRef.get(sx + ox, sz + oz, 0));
                        }
                    }
                }
            }
        }
    }

    // Also verify unallocated destination zone blocks movement and restores cleanly
    const fUnallocRef = new CollisionEngine();
    const fUnallocOpt = new CollisionEngine();
    fUnallocRef.allocateIfAbsent(3223, 3220, 0);
    fUnallocOpt.allocateIfAbsent(3223, 3220, 0);
    fUnallocRef.add(3223, 3220, 0, CollisionFlag.NPC_OCC);
    fUnallocOpt.add(3223, 3220, 0, CollisionFlag.NPC_OCC);
    fUnallocRef.freezeBaseline();
    fUnallocOpt.freezeBaseline();
    expect(fUnallocOpt.step1x1NormalAndOcc(0, 3223, 3220, 1, 0, extraFlag, CollisionFlag.NPC_OCC)).toBe(
        refStep1x1NormalAndOcc(fUnallocRef, 0, 3223, 3220, 1, 0, extraFlag, CollisionFlag.NPC_OCC)
    );
    expect(fUnallocOpt.zoneCount()).toBe(fUnallocRef.zoneCount());
});

test('CollisionEngine dirty bitmap restores across multiple warm resets including size-2 moves and ensureSquare', () => {
    const engine = new CollisionEngine();
    engine.allocateIfAbsent(3218, 3218, 0);
    engine.add(3218, 3218, 0, CollisionFlag.LOC);
    engine.freezeBaseline();
    const baseZones = engine.zoneCount();

    for (let round = 0; round < 3; round++) {
        // Interior size-2 move
        engine.ensureSquare(3219, 3219, 0, 2, CollisionFlag.NPC_OCC);
        engine.moveSquare(3219, 3219, 0, 3220, 3220, 0, 2, CollisionFlag.NPC_OCC);
        expect(engine.get(3219, 3219, 0) & CollisionFlag.NPC_OCC).toBe(0);
        expect(engine.get(3221, 3221, 0) & CollisionFlag.NPC_OCC).toBe(CollisionFlag.NPC_OCC);
        // Touch a fresh unallocated zone
        engine.add(3300 + round * 16, 3300, 0, CollisionFlag.NPC_OCC);
        expect(engine.zoneCount()).toBe(baseZones + 1);
        // Restore baseline must revert all modified tiles and deallocate new zone
        expect(engine.restoreBaseline()).toBe(true);
        expect(engine.zoneCount()).toBe(baseZones);
        expect(engine.get(3218, 3218, 0)).toBe(CollisionFlag.LOC);
        expect(engine.get(3220, 3220, 0)).toBe(0);
        expect(engine.get(3221, 3221, 0)).toBe(0);
        expect(engine.isZoneAllocated(3300 + round * 16, 3300, 0)).toBe(false);
    }
});

test('rsbuf.moveNpcZone keeps zone membership and NPC_OBSERVERS consistent with full computeNpc', () => {
    const pid = 2001;
    const nid = 15001;
    rsbuf.addPlayer(pid);
    rsbuf.addNpc(nid, 42);
    try {
        expect(rsbuf.NPC_OBSERVERS[nid]).toBe(0);
        // Place NPC far away via moveNpcZone and cross multiple zones
        rsbuf.moveNpcZone(nid, 3100, 0, 3100);
        rsbuf.moveNpcZone(nid, 3224, 0, 3224);
        // Sync full state before a player enters the same zone (simulating near-player sync in World.processInfo)
        rsbuf.computeNpc(3224, 0, 3224, nid, 42, false, false, -1, -1, true, 0, -1, -1, -1, 6449, 6448, -1, -1, -1, -1, 10, 10, -1, -1, null, -1, -1, -1);
        rsbuf.computePlayer(3222, 0, 3222, 3222, 3222, pid, true, true, -1, -1, rsbuf.Visibility.DEFAULT, true, 0, new Uint8Array(0), -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, 10, 10, -1, -1, null, null, -1, -1, 0, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);

        const packet = rsbuf.npcInfo(0, pid, 0, 0, true);
        expect(packet.length).toBeGreaterThan(2);
        expect(rsbuf.hasNpc(pid, nid)).toBe(true);
        expect(rsbuf.getNpcObservers(nid)).toBe(1);
        expect(rsbuf.NPC_OBSERVERS[nid]).toBe(1);
        expect(rsbuf.getObservedNpcIds()).toContain(nid);

        rsbuf.cleanup();
        rsbuf.removePlayer(pid);
        expect(rsbuf.getNpcObservers(nid)).toBe(0);
        expect(rsbuf.NPC_OBSERVERS[nid]).toBe(0);
    } finally {
        rsbuf.removePlayer(pid);
        rsbuf.removeNpc(nid);
        rsbuf.cleanup();
    }
});

test('step1x1NormalAndOcc handles (0, 0) safely without moving', () => {
    const engine = new CollisionEngine();
    engine.allocateIfAbsent(3220, 3220, 0);
    expect(engine.step1x1NormalAndOcc(0, 3220, 3220, 0, 0, 0, CollisionFlag.NPC_OCC)).toBe(5);
    expect(engine.get(3220, 3220, 0) & CollisionFlag.NPC_OCC).toBe(CollisionFlag.NPC_OCC);
});

test('rsbuf.moveNpcZone followed by computeNpc produces byte-identical npcInfo to eager computeNpc across zone cross-and-return', () => {
    // Regression guard: NPC moves across a zone boundary via moveNpcZone, crosses back, then walks inside
    // its original zone before a player arrives. Resyncing via computeNpc must emit identical wire bytes.
    const pid = 2002;
    const nid = 15002;
    const runScenario = (useLazy: boolean): Uint8Array => {
        rsbuf.addPlayer(pid);
        rsbuf.addNpc(nid, 77);
        try {
            const steps: [number, number][] = [
                [3215, 3220], // zone 401
                [3214, 3220], // same zone 401
                [3216, 3220], // crosses into zone 402
                [3214, 3220], // crosses back into zone 401
                [3215, 3220], // walks inside zone 401 back to 3215
            ];
            for (let i = 0; i < steps.length; i++) {
                const [x, z] = steps[i]!;
                if (useLazy) {
                    if (i === 0 || i === 2 || i === 3) {
                        rsbuf.moveNpcZone(nid, x, 0, z);
                    }
                } else {
                    rsbuf.computeNpc(x, 0, z, nid, 77, false, false, -1, -1, true, 0, -1, -1, -1, 6431, 6441, -1, -1, -1, -1, 10, 10, -1, -1, null, -1, -1, -1);
                }
                rsbuf.cleanup();
            }
            // Player arrives near (3215, 3220): full computeNpc runs before npcInfo
            rsbuf.computeNpc(3215, 0, 3220, nid, 77, false, false, -1, -1, true, 0, -1, -1, -1, 6431, 6441, -1, -1, -1, -1, 10, 10, -1, -1, null, -1, -1, -1);
            rsbuf.computePlayer(3216, 0, 3220, 3216, 3220, pid, true, true, -1, -1, rsbuf.Visibility.DEFAULT, true, 0, new Uint8Array(0), -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, 10, 10, -1, -1, null, null, -1, -1, 0, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
            return rsbuf.npcInfo(0, pid, 0, 0, true);
        } finally {
            rsbuf.removePlayer(pid);
            rsbuf.removeNpc(nid);
            rsbuf.cleanup();
        }
    };
    const eager = runScenario(false);
    const lazy = runScenario(true);
    expect(lazy.length).toBeGreaterThan(2);
    expect(Buffer.from(lazy).equals(Buffer.from(eager))).toBe(true);
});

test('rsbuf.npcInfo rebuild and teleport decrement NPC_OBSERVERS and clean getObservedNpcIds', () => {
    const pid = 2003;
    const nidNear = 15003;
    const nidFar = 15004;
    rsbuf.addPlayer(pid);
    rsbuf.addNpc(nidNear, 42);
    rsbuf.addNpc(nidFar, 43);
    try {
        // Place player and nidNear at (3220, 3220), nidFar at (2600, 3300).
        rsbuf.computeNpc(3220, 0, 3220, nidNear, 42, false, false, -1, -1, true, 0, -1, -1, -1, 6441, 6441, -1, -1, -1, -1, 10, 10, -1, -1, null, -1, -1, -1);
        rsbuf.computeNpc(2600, 0, 3300, nidFar, 43, false, false, -1, -1, true, 0, -1, -1, -1, 5201, 6601, -1, -1, -1, -1, 10, 10, -1, -1, null, -1, -1, -1);
        rsbuf.computePlayer(3220, 0, 3220, 3220, 3220, pid, true, true, -1, -1, rsbuf.Visibility.DEFAULT, true, 0, new Uint8Array(0), -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, 10, 10, -1, -1, null, null, -1, -1, 0, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);

        rsbuf.npcInfo(0, pid, 0, 0, true);
        expect(rsbuf.NPC_OBSERVERS[nidNear]).toBe(1);
        expect(rsbuf.NPC_OBSERVERS[nidFar]).toBe(0);
        expect(rsbuf.getObservedNpcIds()).toContain(nidNear);
        expect(rsbuf.getObservedNpcIds()).not.toContain(nidFar);

        // Same-area rebuild must NOT double-count observers (previously leaked 1 -> 2).
        rsbuf.npcInfo(0, pid, 0, 0, true);
        expect(rsbuf.NPC_OBSERVERS[nidNear]).toBe(1);

        // Teleport far away (dx > 15) must decrement nidNear to 0 and observe nidFar.
        rsbuf.computePlayer(2600, 0, 3300, 2600, 3300, pid, true, true, -1, -1, rsbuf.Visibility.DEFAULT, true, 0, new Uint8Array(0), -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, 10, 10, -1, -1, null, null, -1, -1, 0, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
        rsbuf.npcInfo(0, pid, 620, 80, true);
        expect(rsbuf.NPC_OBSERVERS[nidNear]).toBe(0);
        expect(rsbuf.NPC_OBSERVERS[nidFar]).toBe(1);
        expect(rsbuf.getObservedNpcIds()).not.toContain(nidNear);
        expect(rsbuf.getObservedNpcIds()).toContain(nidFar);

        // Teleport to empty coords: both dropped cleanly and cached list stays sorted/empty of these ids.
        rsbuf.computePlayer(2000, 0, 2000, 2000, 2000, pid, true, true, -1, -1, rsbuf.Visibility.DEFAULT, true, 0, new Uint8Array(0), -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, 10, 10, -1, -1, null, null, -1, -1, 0, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
        rsbuf.npcInfo(0, pid, 600, 1300, true);
        expect(rsbuf.NPC_OBSERVERS[nidNear]).toBe(0);
        expect(rsbuf.NPC_OBSERVERS[nidFar]).toBe(0);
        expect(rsbuf.getObservedNpcIds()).not.toContain(nidNear);
        expect(rsbuf.getObservedNpcIds()).not.toContain(nidFar);
    } finally {
        rsbuf.removePlayer(pid);
        rsbuf.removeNpc(nidNear);
        rsbuf.removeNpc(nidFar);
        rsbuf.cleanup();
    }
});

function refStep1x1StrategyAndOcc(
    flags: CollisionEngine,
    y: number,
    srcX: number,
    srcZ: number,
    dx: number,
    dz: number,
    extraFlag: number,
    occMask: number,
    collision: CollisionType
): number {
    let stepX = 0;
    let stepZ = 0;
    if (dx !== 0 && dz !== 0 && canTravel(flags, y, srcX, srcZ, dx, dz, 1, extraFlag, collision)) {
        stepX = dx;
        stepZ = dz;
    } else if (dx !== 0 && canTravel(flags, y, srcX, srcZ, dx, 0, 1, extraFlag, collision)) {
        stepX = dx;
    } else if (dz !== 0 && canTravel(flags, y, srcX, srcZ, 0, dz, 1, extraFlag, collision)) {
        stepZ = dz;
    }
    if (occMask !== 0) {
        if (stepX !== 0 || stepZ !== 0) {
            flags.moveSquare(srcX, srcZ, y, srcX + stepX, srcZ + stepZ, y, 1, occMask);
        } else {
            flags.ensureSquare(srcX, srcZ, y, 1, occMask);
        }
    }
    return (stepX + 1) | ((stepZ + 1) << 2);
}

function refStep2x2NormalAndOcc(
    flags: CollisionEngine,
    y: number,
    srcX: number,
    srcZ: number,
    dx: number,
    dz: number,
    extraFlag: number,
    occMask: number
): number {
    let stepX = 0;
    let stepZ = 0;
    if (dx !== 0 && canTravel(flags, y, srcX, srcZ, dx, 0, 2, extraFlag, CollisionType.NORMAL)) {
        stepX = dx;
    } else if (dz !== 0 && canTravel(flags, y, srcX, srcZ, 0, dz, 2, extraFlag, CollisionType.NORMAL)) {
        stepZ = dz;
    }
    if (occMask !== 0) {
        if (stepX !== 0 || stepZ !== 0) {
            flags.moveSquare(srcX, srcZ, y, srcX + stepX, srcZ + stepZ, y, 2, occMask);
        } else {
            flags.ensureSquare(srcX, srcZ, y, 2, occMask);
        }
    }
    return (stepX + 1) | ((stepZ + 1) << 2);
}

test('step1x1StrategyAndOcc matches reference canTravel + occupancy across BLOCKED, INDOORS, OUTDOORS and LINE_OF_SIGHT', () => {
    const dirs: [number, number][] = [
        [-1, -1], [-1, 0], [-1, 1],
        [0, -1],           [0, 1],
        [1, -1],  [1, 0],  [1, 1],
    ];
    const origins: [number, number][] = [
        [3220, 3220], // interior
        [3216, 3220], // west border
        [3223, 3223], // NE corner
    ];
    const strategies: CollisionType[] = [
        CollisionType.BLOCKED,
        CollisionType.INDOORS,
        CollisionType.OUTDOORS,
        CollisionType.LINE_OF_SIGHT,
    ];
    const extraFlag = CollisionFlag.BLOCK_NPC_AND_PLAYERS | CollisionFlag.NPC_OCC | CollisionFlag.PLAYER_OCC;
    const occMask = CollisionFlag.NPC_OCC;
    const baseFlags = [
        CollisionFlag.OPEN,
        CollisionFlag.FLOOR,
        CollisionFlag.ROOF,
        CollisionFlag.LOC_PROJ_BLOCKER,
    ];

    for (const collision of strategies) {
        for (const [sx, sz] of origins) {
            for (const [dx, dz] of dirs) {
                for (let b = 0; b < baseFlags.length; b++) {
                    const fRef = new CollisionEngine();
                    const fOpt = new CollisionEngine();
                    const bg = baseFlags[b]!;
                    for (let ox = -1; ox <= 1; ox++) {
                        for (let oz = -1; oz <= 1; oz++) {
                            fRef.allocateIfAbsent(sx + ox, sz + oz, 0);
                            fOpt.allocateIfAbsent(sx + ox, sz + oz, 0);
                            if (bg !== CollisionFlag.OPEN) {
                                fRef.add(sx + ox, sz + oz, 0, bg);
                                fOpt.add(sx + ox, sz + oz, 0, bg);
                            }
                        }
                    }
                    fRef.add(sx, sz, 0, occMask);
                    fOpt.add(sx, sz, 0, occMask);
                    // Block diagonal on odd rounds to exercise cardinal fallback
                    if (b & 1) {
                        const blk = collision === CollisionType.LINE_OF_SIGHT ? CollisionFlag.LOC_PROJ_BLOCKER : CollisionFlag.LOC;
                        fRef.add(sx + dx, sz + dz, 0, blk);
                        fOpt.add(sx + dx, sz + dz, 0, blk);
                    }
                    fRef.freezeBaseline();
                    fOpt.freezeBaseline();

                    const rRef = refStep1x1StrategyAndOcc(fRef, 0, sx, sz, dx, dz, extraFlag, occMask, collision);
                    const rOpt = fOpt.step1x1StrategyAndOcc(0, sx, sz, dx, dz, extraFlag, occMask, collision);
                    expect(rOpt).toBe(rRef);
                    for (let ox = -1; ox <= 1; ox++) {
                        for (let oz = -1; oz <= 1; oz++) {
                            expect(fOpt.get(sx + ox, sz + oz, 0)).toBe(fRef.get(sx + ox, sz + oz, 0));
                        }
                    }
                    expect(fOpt.restoreBaseline()).toBe(true);
                    expect(fRef.restoreBaseline()).toBe(true);
                    for (let ox = -1; ox <= 1; ox++) {
                        for (let oz = -1; oz <= 1; oz++) {
                            expect(fOpt.get(sx + ox, sz + oz, 0)).toBe(fRef.get(sx + ox, sz + oz, 0));
                        }
                    }
                }
            }
        }
    }
});

test('step2x2NormalAndOcc matches reference size-2 cardinal canTravel + occupancy across interior, borders, and blocked tiles', () => {
    const dirs: [number, number][] = [
        [-1, -1], [-1, 0], [-1, 1],
        [0, -1],           [0, 1],
        [1, -1],  [1, 0],  [1, 1],
    ];
    const origins: [number, number][] = [
        [3219, 3219], // interior (lx=3, lz=3)
        [3216, 3219], // west border (lx=0)
        [3222, 3219], // east border (lx=6, footprint spans 6..7)
        [3223, 3223], // straddling NE corner across 4 zones
    ];
    const extraFlag = CollisionFlag.BLOCK_NPC_AND_PLAYERS | CollisionFlag.NPC_OCC | CollisionFlag.PLAYER_OCC;
    const occMasks = [0, CollisionFlag.NPC_OCC, CollisionFlag.NPC_OCC | CollisionFlag.BLOCK_NPC_AND_PLAYERS];

    for (const [sx, sz] of origins) {
        for (const [dx, dz] of dirs) {
            for (const occMask of occMasks) {
                for (let blockMode = 0; blockMode < 4; blockMode++) {
                    const fRef = new CollisionEngine();
                    const fOpt = new CollisionEngine();
                    for (let ox = -1; ox <= 2; ox++) {
                        for (let oz = -1; oz <= 2; oz++) {
                            fRef.allocateIfAbsent(sx + ox, sz + oz, 0);
                            fOpt.allocateIfAbsent(sx + ox, sz + oz, 0);
                        }
                    }
                    if (occMask !== 0) {
                        for (let ox = 0; ox < 2; ox++) {
                            for (let oz = 0; oz < 2; oz++) {
                                fRef.add(sx + ox, sz + oz, 0, occMask);
                                fOpt.add(sx + ox, sz + oz, 0, occMask);
                            }
                        }
                    }
                    // Block one edge tile on X or Z to exercise cardinal fallback and stuck path
                    if (blockMode === 1 && dx !== 0) {
                        const bx = dx < 0 ? sx - 1 : sx + 2;
                        fRef.add(bx, sz + 1, 0, CollisionFlag.LOC);
                        fOpt.add(bx, sz + 1, 0, CollisionFlag.LOC);
                    } else if (blockMode === 2 && dz !== 0) {
                        const bz = dz < 0 ? sz - 1 : sz + 2;
                        fRef.add(sx + 1, bz, 0, CollisionFlag.LOC);
                        fOpt.add(sx + 1, bz, 0, CollisionFlag.LOC);
                    } else if (blockMode === 3) {
                        if (dx !== 0) {
                            const bx = dx < 0 ? sx - 1 : sx + 2;
                            fRef.add(bx, sz, 0, CollisionFlag.LOC);
                            fOpt.add(bx, sz, 0, CollisionFlag.LOC);
                        }
                        if (dz !== 0) {
                            const bz = dz < 0 ? sz - 1 : sz + 2;
                            fRef.add(sx, bz, 0, CollisionFlag.LOC);
                            fOpt.add(sx, bz, 0, CollisionFlag.LOC);
                        }
                    }
                    fRef.freezeBaseline();
                    fOpt.freezeBaseline();

                    const rRef = refStep2x2NormalAndOcc(fRef, 0, sx, sz, dx, dz, extraFlag, occMask);
                    const rOpt = fOpt.step2x2NormalAndOcc(0, sx, sz, dx, dz, extraFlag, occMask);
                    expect(rOpt).toBe(rRef);
                    for (let ox = -1; ox <= 2; ox++) {
                        for (let oz = -1; oz <= 2; oz++) {
                            expect(fOpt.get(sx + ox, sz + oz, 0)).toBe(fRef.get(sx + ox, sz + oz, 0));
                        }
                    }
                    expect(fOpt.restoreBaseline()).toBe(true);
                    expect(fRef.restoreBaseline()).toBe(true);
                    for (let ox = -1; ox <= 2; ox++) {
                        for (let oz = -1; oz <= 2; oz++) {
                            expect(fOpt.get(sx + ox, sz + oz, 0)).toBe(fRef.get(sx + ox, sz + oz, 0));
                        }
                    }
                }
            }
        }
    }
});

test('rsbuf.evictNpcZone prevents ghost visibility at old zone and re-syncs byte-identically on re-entry', () => {
    const pid = 2004;
    const nid = 15005;
    rsbuf.addPlayer(pid);
    rsbuf.addNpc(nid, 88);
    try {
        // Sync NPC at zone A (3220, 3220), then evict it (simulating leaving player view zones).
        rsbuf.computeNpc(3220, 0, 3220, nid, 88, false, false, -1, -1, true, 0, -1, -1, -1, 6441, 6441, -1, -1, -1, -1, 10, 10, -1, -1, null, -1, -1, -1);
        rsbuf.evictNpcZone(nid);
        rsbuf.cleanup();

        // Player arrives at zone A: evicted NPC must NOT appear as a ghost.
        rsbuf.computePlayer(3220, 0, 3220, 3220, 3220, pid, true, true, -1, -1, rsbuf.Visibility.DEFAULT, true, 0, new Uint8Array(0), -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, 10, 10, -1, -1, null, null, -1, -1, 0, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
        rsbuf.npcInfo(0, pid, 0, 0, true);
        expect(rsbuf.hasNpc(pid, nid)).toBe(false);
        expect(rsbuf.NPC_OBSERVERS[nid]).toBe(0);

        // NPC re-enters zone A via computeNpc: player immediately observes it again.
        rsbuf.computeNpc(3221, 0, 3220, nid, 88, false, false, -1, -1, true, 0, -1, -1, -1, 6443, 6441, -1, -1, -1, -1, 10, 10, -1, -1, null, -1, -1, -1);
        rsbuf.npcInfo(0, pid, 0, 0, false);
        expect(rsbuf.hasNpc(pid, nid)).toBe(true);
        expect(rsbuf.NPC_OBSERVERS[nid]).toBe(1);
    } finally {
        rsbuf.removePlayer(pid);
        rsbuf.removeNpc(nid);
        rsbuf.cleanup();
    }
});

test('step1x1NormalAndOcc and step1x1StrategyAndOcc border paths match reference with unallocated source or neighbor zones', () => {
    const dirs: [number, number][] = [
        [-1, -1], [-1, 0], [-1, 1],
        [0, -1],           [0, 1],
        [1, -1],  [1, 0],  [1, 1],
    ];
    // Corner tiles where dx/dz cross 1 or 2 zone boundaries
    const origins: [number, number][] = [
        [3216, 3216], // SW corner (lx=0, lz=0)
        [3223, 3223], // NE corner (lx=7, lz=7)
        [3216, 3223], // NW corner (lx=0, lz=7)
        [3223, 3216], // SE corner (lx=7, lz=0)
    ];
    const extraFlag = CollisionFlag.BLOCK_NPC_AND_PLAYERS | CollisionFlag.NPC_OCC | CollisionFlag.PLAYER_OCC;
    const occMask = CollisionFlag.NPC_OCC;
    const strategies: CollisionType[] = [
        CollisionType.NORMAL,
        CollisionType.BLOCKED,
        CollisionType.INDOORS,
        CollisionType.OUTDOORS,
        CollisionType.LINE_OF_SIGHT,
    ];

    for (const collision of strategies) {
        for (const [sx, sz] of origins) {
            for (const [dx, dz] of dirs) {
                // Bitmask of which zones to pre-allocate: bit 0 = src, bit 1 = x-neighbor, bit 2 = z-neighbor, bit 3 = diag-neighbor
                for (let allocMask = 0; allocMask < 16; allocMask += 3) {
                    const fRef = new CollisionEngine();
                    const fOpt = new CollisionEngine();
                    const bg = collision === CollisionType.BLOCKED ? CollisionFlag.FLOOR : collision === CollisionType.INDOORS ? CollisionFlag.ROOF : CollisionFlag.OPEN;
                    const maybeAlloc = (bit: number, x: number, z: number) => {
                        if ((allocMask & (1 << bit)) === 0) return;
                        fRef.allocateIfAbsent(x, z, 0);
                        fOpt.allocateIfAbsent(x, z, 0);
                        if (bg !== CollisionFlag.OPEN) {
                            fRef.add(x, z, 0, bg);
                            fOpt.add(x, z, 0, bg);
                        }
                    };
                    maybeAlloc(0, sx, sz);
                    maybeAlloc(1, sx + dx, sz);
                    maybeAlloc(2, sx, sz + dz);
                    maybeAlloc(3, sx + dx, sz + dz);

                    fRef.freezeBaseline();
                    fOpt.freezeBaseline();

                    const rRef =
                        collision === CollisionType.NORMAL
                            ? refStep1x1NormalAndOcc(fRef, 0, sx, sz, dx, dz, extraFlag, occMask)
                            : refStep1x1StrategyAndOcc(fRef, 0, sx, sz, dx, dz, extraFlag, occMask, collision);
                    const rOpt =
                        collision === CollisionType.NORMAL
                            ? fOpt.step1x1NormalAndOcc(0, sx, sz, dx, dz, extraFlag, occMask)
                            : fOpt.step1x1StrategyAndOcc(0, sx, sz, dx, dz, extraFlag, occMask, collision);
                    expect(rOpt).toBe(rRef);
                    for (let ox = -1; ox <= 1; ox++) {
                        for (let oz = -1; oz <= 1; oz++) {
                            expect(fOpt.get(sx + ox, sz + oz, 0)).toBe(fRef.get(sx + ox, sz + oz, 0));
                        }
                    }
                    expect(fOpt.restoreBaseline()).toBe(true);
                    expect(fRef.restoreBaseline()).toBe(true);
                    for (let ox = -1; ox <= 1; ox++) {
                        for (let oz = -1; oz <= 1; oz++) {
                            expect(fOpt.get(sx + ox, sz + oz, 0)).toBe(fRef.get(sx + ox, sz + oz, 0));
                        }
                    }
                }
            }
        }
    }
});

test('step2x2StrategyAndOcc matches reference size-2 cardinal canTravel + occupancy across BLOCKED, INDOORS, OUTDOORS and LINE_OF_SIGHT', () => {
    const dirs: [number, number][] = [
        [-1, -1], [-1, 0], [-1, 1],
        [0, -1],           [0, 1],
        [1, -1],  [1, 0],  [1, 1],
    ];
    const origins: [number, number][] = [
        [3219, 3219], // interior
        [3216, 3219], // west border
        [3222, 3222], // NE border straddling 4 zones
    ];
    const strategies: CollisionType[] = [
        CollisionType.BLOCKED,
        CollisionType.INDOORS,
        CollisionType.OUTDOORS,
        CollisionType.LINE_OF_SIGHT,
    ];
    const extraFlag = CollisionFlag.BLOCK_NPC_AND_PLAYERS | CollisionFlag.NPC_OCC | CollisionFlag.PLAYER_OCC;
    const occMask = CollisionFlag.NPC_OCC;
    const baseFlags = [CollisionFlag.OPEN, CollisionFlag.FLOOR, CollisionFlag.ROOF, CollisionFlag.LOC_PROJ_BLOCKER];

    for (const collision of strategies) {
        for (const [sx, sz] of origins) {
            for (const [dx, dz] of dirs) {
                for (let b = 0; b < baseFlags.length; b++) {
                    const fRef = new CollisionEngine();
                    const fOpt = new CollisionEngine();
                    const bg = baseFlags[b]!;
                    for (let ox = -1; ox <= 2; ox++) {
                        for (let oz = -1; oz <= 2; oz++) {
                            fRef.allocateIfAbsent(sx + ox, sz + oz, 0);
                            fOpt.allocateIfAbsent(sx + ox, sz + oz, 0);
                            if (bg !== CollisionFlag.OPEN) {
                                fRef.add(sx + ox, sz + oz, 0, bg);
                                fOpt.add(sx + ox, sz + oz, 0, bg);
                            }
                        }
                    }
                    for (let ox = 0; ox < 2; ox++) {
                        for (let oz = 0; oz < 2; oz++) {
                            fRef.add(sx + ox, sz + oz, 0, occMask);
                            fOpt.add(sx + ox, sz + oz, 0, occMask);
                        }
                    }
                    if ((b & 1) !== 0 && dx !== 0) {
                        const bx = dx < 0 ? sx - 1 : sx + 2;
                        const blk = collision === CollisionType.LINE_OF_SIGHT ? CollisionFlag.LOC_PROJ_BLOCKER : CollisionFlag.LOC;
                        fRef.add(bx, sz + 1, 0, blk);
                        fOpt.add(bx, sz + 1, 0, blk);
                    }
                    fRef.freezeBaseline();
                    fOpt.freezeBaseline();

                    let rStepX = 0;
                    let rStepZ = 0;
                    if (dx !== 0 && canTravel(fRef, 0, sx, sz, dx, 0, 2, extraFlag, collision)) {
                        rStepX = dx;
                    } else if (dz !== 0 && canTravel(fRef, 0, sx, sz, 0, dz, 2, extraFlag, collision)) {
                        rStepZ = dz;
                    }
                    if (rStepX !== 0 || rStepZ !== 0) {
                        fRef.moveSquare(sx, sz, 0, sx + rStepX, sz + rStepZ, 0, 2, occMask);
                    } else {
                        fRef.ensureSquare(sx, sz, 0, 2, occMask);
                    }
                    const rRef = (rStepX + 1) | ((rStepZ + 1) << 2);
                    const rOpt = fOpt.step2x2StrategyAndOcc(0, sx, sz, dx, dz, extraFlag, occMask, collision);
                    expect(rOpt).toBe(rRef);
                    for (let ox = -1; ox <= 2; ox++) {
                        for (let oz = -1; oz <= 2; oz++) {
                            expect(fOpt.get(sx + ox, sz + oz, 0)).toBe(fRef.get(sx + ox, sz + oz, 0));
                        }
                    }
                    expect(fOpt.restoreBaseline()).toBe(true);
                    expect(fRef.restoreBaseline()).toBe(true);
                    for (let ox = -1; ox <= 2; ox++) {
                        for (let oz = -1; oz <= 2; oz++) {
                            expect(fOpt.get(sx + ox, sz + oz, 0)).toBe(fRef.get(sx + ox, sz + oz, 0));
                        }
                    }
                }
            }
        }
    }
});

test('CollisionEngine zoneEpochs, step*InZone, dirtyBits/dirtyOverflow, and layout/dirty versions track mutations accurately', () => {
    const engine = new CollisionEngine();
    const zIdx = CollisionEngine.zoneIndex(3220, 3220, 0);
    const epSlot = CollisionEngine.zoneEpochSlot(zIdx);
    expect(engine.getZoneEpoch(zIdx)).toBe(0);

    engine.allocateIfAbsent(3220, 3220, 0);
    const epAfterAlloc = engine.getZoneEpoch(zIdx);
    expect(epAfterAlloc).toBeGreaterThan(0);

    engine.add(3220, 3220, 0, CollisionFlag.NPC_OCC);
    engine.add(3221, 3220, 0, CollisionFlag.LOC);
    const epBeforeFreeze = engine.getZoneEpoch(zIdx);
    expect(epBeforeFreeze).toBeGreaterThan(epAfterAlloc);

    const dv0 = engine.dirtyVersion;
    const lv0 = engine.layoutVersion;
    engine.freezeBaseline();
    expect(engine.dirtyVersion).toBe(dv0 + 1);
    expect(engine.isDirtyTracking()).toBe(true);

    // Stuck interior 1x1 step when occMask is already present must NOT bump zoneEpoch or dirty-mark.
    const zone = engine.getZoneByIndex(zIdx)!;
    expect(zone).toBeDefined();
    const epStuck0 = engine.getZoneEpoch(zIdx);
    const resStuck = engine.step1x1NormalInZone(zone, 4, 4, 1, 0, CollisionFlag.NPC_OCC, CollisionFlag.NPC_OCC, zIdx, epSlot, false);
    expect(resStuck).toBe(5);
    expect(engine.getZoneEpoch(zIdx)).toBe(epStuck0);

    // Moving interior 1x1 step MUST bump zoneEpoch, return markedDirty bit (16) when zoneDirty=false, and update tiles.
    const resMove = engine.step1x1NormalInZone(zone, 4, 4, -1, 0, CollisionFlag.NPC_OCC, CollisionFlag.NPC_OCC, zIdx, epSlot, false);
    expect(resMove & 15).toBe((0) | (1 << 2)); // stepX=-1, stepZ=0
    expect(resMove & 16).toBe(16);
    expect(engine.getZoneEpoch(zIdx)).toBe(epStuck0 + 1);
    expect(engine.get(3220, 3220, 0) & CollisionFlag.NPC_OCC).toBe(0);
    expect(engine.get(3219, 3220, 0) & CollisionFlag.NPC_OCC).toBe(CollisionFlag.NPC_OCC);

    // Second step with zoneDirty=true must NOT set markedDirty bit (16) while still bumping zoneEpoch.
    const resMove2 = engine.step1x1NormalInZone(zone, 3, 4, 0, 1, CollisionFlag.NPC_OCC, CollisionFlag.NPC_OCC, zIdx, epSlot, true);
    expect(resMove2 & 15).toBe((1) | (2 << 2)); // stepX=0, stepZ=+1
    expect(resMove2 & 16).toBe(0);
    expect(engine.getZoneEpoch(zIdx)).toBe(epStuck0 + 2);

    // Test dirtyOverflow path for x >= 4096 (zx >= 512) and restoreBaseline clearing both dirtyBits and dirtyOverflow.
    engine.add(5000, 3220, 0, CollisionFlag.LOC);
    expect(engine.get(5000, 3220, 0)).toBe(CollisionFlag.LOC);
    const epBeforeRestore = engine.getZoneEpoch(zIdx);
    expect(engine.restoreBaseline()).toBe(true);
    expect(engine.layoutVersion).toBe(lv0 + 1);
    expect(engine.dirtyVersion).toBe(dv0 + 2);
    expect(engine.getZoneEpoch(zIdx)).toBeGreaterThan(epBeforeRestore);
    expect(engine.get(3220, 3220, 0) & CollisionFlag.NPC_OCC).toBe(CollisionFlag.NPC_OCC);
    expect(engine.get(3219, 3221, 0)).toBe(0);
    expect(engine.isZoneAllocated(5000, 3220, 0)).toBe(false);

    // Interior 2x2 step2x2NormalInZone parity with step2x2NormalAndOcc.
    engine.allocateIfAbsent(3219, 3219, 0);
    engine.add(3219, 3219, 0, CollisionFlag.NPC_OCC);
    engine.add(3220, 3219, 0, CollisionFlag.NPC_OCC);
    engine.add(3219, 3220, 0, CollisionFlag.NPC_OCC);
    engine.add(3220, 3220, 0, CollisionFlag.NPC_OCC);
    const z2 = engine.getZoneByIndex(zIdx)!;
    const ep2 = engine.getZoneEpoch(zIdx);
    const r2 = engine.step2x2NormalInZone(z2, 3, 3, 0, 1, CollisionFlag.NPC_OCC, CollisionFlag.NPC_OCC, zIdx, epSlot, false);
    expect(r2 & 15).toBe(1 | (2 << 2));
    expect(r2 & 16).toBe(16);
    expect(engine.getZoneEpoch(zIdx)).toBe(ep2 + 1);
    expect(engine.get(3219, 3219, 0) & CollisionFlag.NPC_OCC).toBe(0);
    expect(engine.get(3220, 3221, 0) & CollisionFlag.NPC_OCC).toBe(CollisionFlag.NPC_OCC);

    // deallocateIfPresent bumps layoutVersion and zoneEpoch.
    const lvBeforeDealloc = engine.layoutVersion;
    const epBeforeDealloc = engine.getZoneEpoch(zIdx);
    engine.deallocateIfPresent(3220, 3220, 0);
    expect(engine.layoutVersion).toBe(lvBeforeDealloc + 1);
    expect(engine.getZoneEpoch(zIdx)).toBe(epBeforeDealloc + 1);
});

test('ScriptRunner inlined opcodes, ScriptState pooling, World.hasPlayerNear/HUNTALL, and SoA NPC pass pass in engine fixture', () => {
    const result = Bun.spawnSync([process.execPath, 'test', join(import.meta.dir, 'fixtures/engine-script-perf.ts')], {
        cwd: join(import.meta.dir, '..'),
        stdout: 'pipe',
        stderr: 'pipe'
    });
    if (result.exitCode !== 0) {
        throw new Error(result.stdout.toString() + result.stderr.toString());
    }
    expect(result.exitCode).toBe(0);
    const nearResult = Bun.spawnSync([process.execPath, 'test', join(import.meta.dir, 'fixtures/engine-script-perf.ts')], {
        cwd: join(import.meta.dir, '..'),
        env: { ...process.env, SIM_LOCKSTEP: '1', SIM_NPC_NEAR: '16' },
        stdout: 'pipe',
        stderr: 'pipe'
    });
    if (nearResult.exitCode !== 0) {
        throw new Error(nearResult.stdout.toString() + nearResult.stderr.toString());
    }
    expect(nearResult.exitCode).toBe(0);
}, 15000);



