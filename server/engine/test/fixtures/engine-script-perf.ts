import { expect, test } from 'bun:test';
import World from '../../src/engine/World';
import DbTableIndex from '../../src/cache/config/DbTableIndex';
import ScriptFile from '../../src/engine/script/ScriptFile';
import ScriptProvider from '../../src/engine/script/ScriptProvider';
import { ScriptOpcode } from '../../src/engine/script/ScriptOpcode';
import ScriptRunner from '../../src/engine/script/ScriptRunner';
import ScriptState from '../../src/engine/script/ScriptState';
import { CoordGrid } from '../../src/engine/CoordGrid';
import { BlockWalk } from '../../src/engine/entity/BlockWalk';
import { EntityLifeCycle } from '../../src/engine/entity/EntityLifeCycle';
import { HuntVis } from '../../src/engine/entity/hunt/HuntVis';
import Npc from '../../src/engine/entity/Npc';
import { NpcMode } from '../../src/engine/entity/NpcMode';
import Player from '../../src/engine/entity/Player';
import { collisionFlags } from '../../src/engine/GameMap';
import { CollisionFlag } from '../../src/engine/routefinder/index';
import NpcType from '../../src/cache/config/NpcType';
import FontType from '../../src/cache/config/FontType';
import WordEnc from '../../src/cache/wordenc/WordEnc';
import SeqType from '../../src/cache/config/SeqType';
import AnimFrame from '../../src/cache/graphics/AnimFrame';
import Midi from '../../src/cache/midi/Midi';
import Packet from '../../src/io/Packet';
import CollisionEngine from '../../src/engine/routefinder/CollisionEngine';
import { LocAngle, LocShape } from '../../src/engine/routefinder/flags';
import Zone from '../../src/engine/zone/Zone';
import ZoneMap from '../../src/engine/zone/ZoneMap';
import Loc from '../../src/engine/entity/Loc';
import Obj from '../../src/engine/entity/Obj';
import Environment from '../../src/util/Environment';
import { toBase37 } from '../../src/util/JString';
import { simRandState } from '../../src/simseed';

test('World trace counts random draws across unsigned counter wrap', () => {
    const trace = (World as unknown as { simTrace(): void }).simTrace;
    const sample = {
        players: [{ x: 0, z: 0, level: 0, slot: 1 }],
        npcs: { prepareActiveCache: () => [] },
        loginRequests: new Set(), logoutRequests: new Set(),
        currentTick: 10, simAnchorTick: 0, simLate: 0,
        simTraceDraws: 0xffffffff, simTraceLines: [] as string[],
    };
    const saved = simRandState[1];
    try {
        simRandState[1] = 0;
        trace.call(sample);
        sample.currentTick++;
        simRandState[1] = 3;
        trace.call(sample);
        expect(sample.simTraceLines.map(line => line.split(' r=')[1]?.split(' ')[0])).toEqual(['1', '3']);
        expect(simRandState[1]).toBe(3);
    } finally {
        simRandState[1] = saved;
    }
});

function makeSyntheticScript(
    id: number,
    opcodes: number[],
    intOperands: number[],
    intLocalCount = 4,
    intArgCount = 0
): ScriptFile {
    const sf = new ScriptFile(id);
    sf.info.scriptName = `[test,synth_${id}]`;
    sf.info.sourceFilePath = 'test/synth.rs2';
    sf.info.lookupKey = id;
    sf.intLocalCount = intLocalCount;
    sf.intArgCount = intArgCount;
    sf.stringLocalCount = 0;
    sf.stringArgCount = 0;
    sf.opcodes = opcodes;
    sf.intOperands = intOperands;
    sf.stringOperands = new Array(opcodes.length).fill('');
    return sf;
}

test('reusing a script state preserves indexed rows shared by other scripts', () => {
    const script = makeSyntheticScript(99005, [ScriptOpcode.RETURN], [0]);
    const index = DbTableIndex['rows'];
    const column = 0xffff0;
    const previous = index.get(column);
    index.set(column, new Map([[42, [17, 23]]]));
    try {
        const pending = ScriptRunner.init(script);
        pending.dbRowQuery = DbTableIndex.find(42, column);
        pending.execution = ScriptState.NPC_SUSPENDED;
        const finished = ScriptRunner.init(script);
        finished.dbRowQuery = DbTableIndex.find(42, column);
        expect(ScriptRunner.execute(finished)).toBe(ScriptState.FINISHED);
        ScriptRunner.release(finished);
        const next = ScriptRunner.init(script);
        expect(next).toBe(finished);
        expect(next.dbRowQuery).toEqual([]);
        expect(DbTableIndex.find(42, column)).toEqual([17, 23]);
        expect(pending.dbRowQuery).toEqual([17, 23]);
    } finally {
        if (previous) index.set(column, previous);
        else index.delete(column);
    }
});

test('ScriptRunner inlined opcodes and ScriptState pooling preserve arithmetic, branches, errors, and clean resets', () => {
    const loopScript = makeSyntheticScript(
        99001,
        [
            ScriptOpcode.PUSH_CONSTANT_INT,          // 0: push 10
            ScriptOpcode.POP_INT_LOCAL,              // 1: i = 10
            ScriptOpcode.PUSH_CONSTANT_INT,          // 2: push 0
            ScriptOpcode.POP_INT_LOCAL,              // 3: acc = 0
            ScriptOpcode.PUSH_INT_LOCAL,             // 4: push i
            ScriptOpcode.PUSH_CONSTANT_INT,          // 5: push 0
            ScriptOpcode.BRANCH_LESS_THAN_OR_EQUALS, // 6: if i <= 0 jump +9 -> pc 15 (next pc=16)
            ScriptOpcode.PUSH_INT_LOCAL,             // 7: push acc
            ScriptOpcode.PUSH_INT_LOCAL,             // 8: push i
            ScriptOpcode.ADD,                        // 9: acc + i
            ScriptOpcode.POP_INT_LOCAL,              // 10: acc = acc + i
            ScriptOpcode.PUSH_INT_LOCAL,             // 11: push i
            ScriptOpcode.PUSH_CONSTANT_INT,          // 12: push 1
            ScriptOpcode.SUB,                        // 13: i - 1
            ScriptOpcode.POP_INT_LOCAL,              // 14: i = i - 1
            ScriptOpcode.BRANCH,                     // 15: jump -12 -> pc 3 (next pc=4)
            ScriptOpcode.PUSH_INT_LOCAL,             // 16: push acc
            ScriptOpcode.RETURN,                     // 17: finish
        ],
        [10, 0, 0, 1, 0, 0, 9, 1, 0, 0, 1, 0, 1, 0, 0, -12, 1, 0],
        2,
        0
    );

    const s1 = ScriptRunner.init(loopScript);
    expect(ScriptRunner.execute(s1)).toBe(ScriptState.FINISHED);
    expect(s1.popInt()).toBe(55);
    expect(s1.isp).toBe(0);
    // Simulate DbOps.db_find aliasing a shared static DbTableIndex.rows array: release + reset must NOT mutate it!
    const sharedDbRows = [101, 202, 303];
    s1.dbRowQuery = sharedDbRows;
    ScriptRunner.release(s1);
    expect(sharedDbRows).toEqual([101, 202, 303]);
    expect(s1.dbRowQuery).not.toBe(sharedDbRows);
    expect(s1.dbRowQuery.length).toBe(0);

    // Double-release must be ignored so two init() calls never alias the same ScriptState.
    ScriptRunner.release(s1);

    // Re-acquiring from pool must reuse s1 cleanly with zero stale locals/stack/opcount and still not mutate sharedDbRows.
    const s2 = ScriptRunner.init(loopScript);
    expect(s2).toBe(s1);
    expect(sharedDbRows).toEqual([101, 202, 303]);
    expect(s2.opcount).toBe(0);
    const sOther = ScriptRunner.init(loopScript);
    expect(sOther).not.toBe(s2);
    expect(ScriptRunner.execute(s2)).toBe(ScriptState.FINISHED);
    expect(s2.popInt()).toBe(55);
    expect(ScriptRunner.execute(sOther)).toBe(ScriptState.FINISHED);
    expect(sOther.popInt()).toBe(55);
    ScriptRunner.release(s2);
    ScriptRunner.release(sOther);

    // Suspended state must NOT be pooled by release().
    const sSusp = ScriptRunner.init(loopScript);
    sSusp.execution = ScriptState.NPC_SUSPENDED;
    ScriptRunner.release(sSusp);
    const sFresh = ScriptRunner.init(loopScript);
    expect(sFresh).not.toBe(sSusp);
    expect(ScriptRunner.execute(sFresh)).toBe(ScriptState.FINISHED);
    ScriptRunner.release(sFresh);

    // Unhandled opcode must report exact failing pc and abort cleanly.
    const badScript = makeSyntheticScript(
        99002,
        [ScriptOpcode.PUSH_CONSTANT_INT, ScriptOpcode.POP_INT_DISCARD, 999999],
        [42, 0, 0],
        0,
        0
    );
    const origError = console.error;
    console.error = () => {};
    try {
        const sBad = ScriptRunner.init(badScript);
        expect(ScriptRunner.execute(sBad)).toBe(ScriptState.ABORTED);
        expect(sBad.pc).toBe(2);
        ScriptRunner.release(sBad);
    } finally {
        console.error = origError;
    }
});

test('World.hasPlayerNear and HUNTALL/HUNTNEXT match proximity bounds and validator errors', () => {
    const p = new Player('huntperf', toBase37('huntperf'), 0n);
    p.x = 3222;
    p.z = 3222;
    p.level = 0;
    p.slot = 2005;
    p.isActive = true;
    const prevSlot = World.players[p.slot];
    World.players[p.slot] = p;
    World.playerLoop.add(2005n, p);
    const zone = World.gameMap.getZone(p.x, p.z, p.level);
    zone.enter(p);

    const huntScript = makeSyntheticScript(
        99003,
        [
            ScriptOpcode.PUSH_INT_LOCAL, // 0: coord
            ScriptOpcode.PUSH_INT_LOCAL, // 1: distance
            ScriptOpcode.PUSH_INT_LOCAL, // 2: checkVis
            ScriptOpcode.HUNTALL,        // 3
            ScriptOpcode.HUNTNEXT,       // 4
            ScriptOpcode.RETURN,         // 5
        ],
        [0, 1, 2, 0, 0, 0],
        3,
        3
    );

    try {
        expect(World.hasPlayerNear(0, 3222, 3222, 0)).toBe(true);
        expect(World.hasPlayerNear(0, 3225, 3219, 3)).toBe(true);
        expect(World.hasPlayerNear(0, 3226, 3222, 3)).toBe(false);
        expect(World.hasPlayerNear(1, 3222, 3222, 10)).toBe(false);
        expect(World.hasPlayerNear(0, 3222, 3222, -1)).toBe(false);

        const farCoord = CoordGrid.packCoord(0, 2800, 10000);
        const sFar = ScriptRunner.init(huntScript, null, null, [farCoord, 2, HuntVis.OFF]);
        expect(ScriptRunner.execute(sFar)).toBe(ScriptState.FINISHED);
        expect(sFar.popInt()).toBe(0);
        ScriptRunner.release(sFar);

        const nearCoord = CoordGrid.packCoord(0, 3222, 3222);
        const sNear = ScriptRunner.init(huntScript, null, null, [nearCoord, 0, HuntVis.OFF]);
        expect(ScriptRunner.execute(sNear)).toBe(ScriptState.FINISHED);
        expect(sNear.popInt()).toBe(1);
        expect(sNear._activePlayer).toBe(p);
        ScriptRunner.release(sNear);

        const origError = console.error;
        console.error = () => {};
        try {
            const sInvalid = ScriptRunner.init(huntScript, null, null, [nearCoord, -1, HuntVis.OFF]);
            expect(ScriptRunner.execute(sInvalid)).toBe(ScriptState.ABORTED);
            ScriptRunner.release(sInvalid);
        } finally {
            console.error = origError;
        }
    } finally {
        zone.leave(p);
        p.unlink();
        if (prevSlot === undefined) delete World.players[p.slot];
        else World.players[p.slot] = prevSlot;
    }
});

test('World SoA NPC pass preserves lazy clocks, stuck-epoch invalidation, waypoint sync, and demotion on external mutations', () => {
    // Load NPC configs once via World.reload if not already loaded.
    if (NpcType.count === 0) {
        World.reload();
    }
    // Pick a standard 1x1 wandering NPC type (type 0 = Hans or first 1x1 normal wanderer).
    let wanderTypeId = -1;
    for (let id = 0; id < NpcType.count; id++) {
        const t = NpcType.get(id);
        if (t && t.size === 1 && t.moverestrict === 0 && t.defaultmode === NpcMode.WANDER && t.wanderrange > 0 && t.timer <= 0 && t.huntmode === -1) {
            wanderTypeId = id;
            break;
        }
    }
    expect(wanderTypeId).toBeGreaterThanOrEqual(0);

    // Allocate an isolated 8x8 collision zone at (3520, 3520, 0) and place a wall east of (3524, 3524).
    const sx = 3524;
    const sz = 3524;
    collisionFlags.allocateIfAbsent(sx, sz, 0);
    collisionFlags.add(sx + 1, sz, 0, CollisionFlag.LOC);

    const nid = 15900;
    const npc = new Npc(0, sx, sz, 1, 1, EntityLifeCycle.RESPAWN, nid, wanderTypeId, BlockWalk.NPC);
    const w = World as unknown as {
        processNpcs(): void;
        processCleanup(): void;
        npcProcessCursor: number;
    };

    try {
        World.addNpc(npc, -1, true);
        if (process.env.SIM_LOCKSTEP === '1' && Number(process.env.SIM_NPC_NEAR) > 0) {
            // With SIM_NPC_NEAR>0, proximity filtering can skip turns, so promoteNpcFast must be disabled
            // to avoid advancing lazy clocks over skipped ticks.
            const origRandNear = Math.random;
            Math.random = () => 0.99;
            try {
                World.currentTick = 100;
                w.npcProcessCursor = -1;
                npc.turn();
                w.processCleanup();
                World.currentTick = 101;
                w.npcProcessCursor = -1;
                npc.turn();
                expect(World.isNpcFastPromoted(nid)).toBe(false);
                const stuckAt101 = npc.stuckCounter;
                const lcAt101 = npc.lifecycleTick;
                // Skip 505 ticks with no turns, then run one turn on tick 606 -> clocks must advance by 1, not 505.
                World.currentTick = 606;
                w.npcProcessCursor = -1;
                npc.turn();
                expect(World.isNpcFastPromoted(nid)).toBe(false);
                expect(npc.stuckCounter).toBe(stuckAt101 + 1);
                expect(npc.lifecycleTick).toBe(lcAt101 - 1);
            } finally {
                Math.random = origRandNear;
            }
            return;
        }
        // The spawn tick can queue a random waypoint before the first fast turn.
        const origRand = Math.random;
        Math.random = () => 0.99;
        try {
            World.currentTick = 100;
            w.npcProcessCursor = -1;
            w.processNpcs();
            w.processCleanup();
            expect(World.isNpcFastPromoted(nid)).toBe(false);
            expect(npc.x).toBe(sx);
            expect(npc.z).toBe(sz);

            // Tick 101: enters Npc.turn() fast path and promotes into SoA.
            World.currentTick = 101;
            w.npcProcessCursor = -1;
            w.processNpcs();
            w.processCleanup();
            expect(World.isNpcFastPromoted(nid)).toBe(true);
            const lcAt101 = npc.lifecycleTick;
            const scAt101 = npc.stuckCounter;

            // Queue east waypoint (blocked by LOC at sx+1,sz), re-promote on tick 102, then run ticks 103 & 104 via SoA.
            npc.queueWaypoint(sx + 1, sz);
            expect(World.isNpcFastPromoted(nid)).toBe(false);

            World.currentTick = 102;
            w.npcProcessCursor = -1;
            w.processNpcs();
            w.processCleanup();
            expect(World.isNpcFastPromoted(nid)).toBe(true);
            expect(npc.x).toBe(sx);
            expect(npc.z).toBe(sz);

            // Tick 103: stuck in SoA -> populates stuck-epoch cache.
            World.currentTick = 103;
            w.npcProcessCursor = -1;
            w.processNpcs();
            w.processCleanup();
            expect(npc.x).toBe(sx);
            expect(World.isNpcFastPromoted(nid)).toBe(true);

            // Tick 104: hits stuck-epoch cache.
            World.currentTick = 104;
            w.npcProcessCursor = -1;
            w.processNpcs();
            w.processCleanup();
            expect(npc.x).toBe(sx);

            // Waypoint sync must expose the queued waypoint without demoting.
            npc.waypointIndex = -1;
            World.syncNpcWaypoint(npc);
            expect(npc.waypointIndex).toBe(0);
            expect(npc.waypoints[0]).toBe(CoordGrid.packCoord(0, sx + 1, sz));
            expect(World.isNpcFastPromoted(nid)).toBe(true);

            // Remove the east wall -> bumps zoneEpoch -> tick 105 MUST immediately invalidate stuck cache and move east!
            collisionFlags.remove(sx + 1, sz, 0, CollisionFlag.LOC);
            World.currentTick = 105;
            w.npcProcessCursor = -1;
            w.processNpcs();
            // Distant SoA move stays lazy (no dirtyCleanup push until synced) and same-tick sync materializes walkDir/stepsTaken!
            expect(w.dirtyCleanupNpcsA.length).toBe(0);
            World.syncNpcFromSoa(npc);
            expect(npc.x).toBe(sx + 1);
            expect(npc.z).toBe(sz);
            expect(npc.lastTickX).toBe(sx);
            expect(npc.stepsTaken).toBe(1);
            expect(npc.walkDir).not.toBe(-1);
            expect(w.dirtyCleanupNpcsA.length).toBe(1);
            w.processCleanup();
            expect(npc.walkDir).toBe(-1);
            expect(npc.stepsTaken).toBe(0);
            expect(npc.lastTickX).toBe(sx + 1);
            expect(World.isNpcFastPromoted(nid)).toBe(true);

            // After moving on tick 105 (and cleanup), demoting before tick 106 must restore exact lazy clocks:
            // lifecycleTick decremented 4 times (102, 103, 104, 105), stuckCounter reset on move + post-inc = 1, waypoint cleared.
            World.currentTick = 106;
            w.npcProcessCursor = -1;
            World.demoteNpcFast(npc);
            expect(World.isNpcFastPromoted(nid)).toBe(false);
            expect(npc.lifecycleTick).toBe(lcAt101 - 4);
            expect(npc.stuckCounter).toBe(1);
            expect(npc.waypointIndex).toBe(-1);
            expect(scAt101).toBeGreaterThanOrEqual(0);

            // Verify setLifeCycle on a promoted NPC demotes FIRST so the new lifecycleTick is NOT overwritten!
            World.currentTick = 106;
            w.npcProcessCursor = -1;
            w.processNpcs();
            w.processCleanup();
            expect(World.isNpcFastPromoted(nid)).toBe(true);
            npc.setLifeCycle(12);
            expect(World.isNpcFastPromoted(nid)).toBe(false);
            expect(npc.lifecycleTick).toBe(12);

            // Unallocated interior zone: when step*AndOcc allocates the zone and returns 5 (blocked on
            // unallocated zone), stuck-epoch must NOT cache the post-alloc epoch and freeze the NPC on tick +1.
            npc.lifecycleTick = -1;
            npc.timerClock = 0;
            npc.regenClock = 0;
            npc.x = sx;
            npc.z = sz;
            npc.lastTickX = sx;
            npc.lastTickZ = sz;
            npc.lastStepX = sx;
            npc.lastStepZ = sz;
            npc.startX = sx;
            npc.startZ = sz;
            npc.clearWaypoints();
            World.currentTick = 107;
            w.npcProcessCursor = -1;
            w.processNpcs();
            w.processCleanup();
            expect(World.isNpcFastPromoted(nid)).toBe(true);

            // Deallocate the NPC's interior zone while promoted, then trigger a 1-tile east wander step via SoA.
            collisionFlags.deallocateIfPresent(sx, sz, 0);
            expect(collisionFlags.isZoneAllocated(sx, sz, 0)).toBe(false);
            let randCalls = 0;
            Math.random = () => {
                // First tick: <0.125 triggers wander; dx=+1 (0.5 + 1/(2*range)), dz=0 (0.5); next ticks: 0.99 (no wander).
                const c = randCalls++;
                if (c === 0) return 0.01;
                if (c === 1) return 1.0; // destX = startX + range (> sx, interior if clamped; use sx=3220, range>=1)
                if (c === 2) return 0.5; // destZ = startZ
                return 0.99;
            };
            World.currentTick = 108;
            w.npcProcessCursor = -1;
            w.processNpcs();
            w.processCleanup();
            // Tick 108 allocated the zone and stayed at sx; tick 109 MUST move east off sx (not stay frozen!).
            expect(collisionFlags.isZoneAllocated(sx, sz, 0)).toBe(true);
            World.syncNpcFromSoa(npc);
            expect(npc.x).toBe(sx);

            World.currentTick = 109;
            w.npcProcessCursor = -1;
            w.processNpcs();
            w.processCleanup();
            // Sync via World.getNpc(nid) after cleanup: must materialize post-cleanup idle state (walkDir=-1, stepsTaken=0).
            expect(World.getNpc(nid)).toBe(npc);
            expect(npc.x).toBe(sx + 1);
            expect(npc.lastTickX).toBe(sx + 1);
            expect(npc.walkDir).toBe(-1);
            expect(npc.stepsTaken).toBe(0);

            // NONE inherits WANDER's counter until its first successful step, even if blocked at promotion.
            npc.clearInteraction();
            expect(npc.targetOp).toBe(NpcMode.NONE);
            expect(npc.stuckCounter).toBe(1);
            npc.queueWaypoint(sx + 2, sz);
            collisionFlags.add(sx + 2, sz, 0, CollisionFlag.LOC);
            World.currentTick = 110;
            w.npcProcessCursor = -1;
            w.processNpcs();
            w.processCleanup();
            expect(World.isNpcFastPromoted(nid)).toBe(true);
            World.syncNpcFromSoa(npc);
            expect(npc.x).toBe(sx + 1);
            expect(npc.stuckCounter).toBe(1);

            // Occupancy safety: if another entity clears NPC_OCC on this tile while the NPC is blocked,
            // the next tick MUST detect missing occMask and re-apply NPC_OCC on (sx + 1, sz)!
            collisionFlags.add(sx + 1, sz, 0, CollisionFlag.NPC_OCC);
            World.currentTick = 111;
            w.npcProcessCursor = -1;
            w.processNpcs(); // stuck on (sx+1, sz) -> east LOC at (sx+2, sz)
            w.processCleanup();
            collisionFlags.remove(sx + 1, sz, 0, CollisionFlag.NPC_OCC);
            expect(collisionFlags.get(sx + 1, sz, 0) & CollisionFlag.NPC_OCC).toBe(0);
            World.currentTick = 112;
            w.npcProcessCursor = -1;
            w.processNpcs();
            w.processCleanup();
            expect(collisionFlags.get(sx + 1, sz, 0) & CollisionFlag.NPC_OCC).toBe(CollisionFlag.NPC_OCC);

            // Removing the static LOC bumps zoneEpoch -> tick 113 MUST immediately move east and clear stuckCounter on demote!
            collisionFlags.remove(sx + 2, sz, 0, CollisionFlag.LOC);
            World.currentTick = 113;
            w.npcProcessCursor = -1;
            w.processNpcs();
            w.processCleanup();
            expect(World.isNpcFastPromoted(nid)).toBe(true);
            World.demoteNpcFast(npc);
            expect(npc.x).toBe(sx + 2);
            expect(npc.stuckCounter).toBe(0);

            // Border stuck test: place NPC on zone east border (lx = 7) facing static LOC at (bx + 1, sz) in next zone.
            const bx = (sx & ~7) + 7; // lx === 7
            collisionFlags.allocateIfAbsent(bx, sz, 0);
            collisionFlags.allocateIfAbsent(bx + 1, sz, 0);
            collisionFlags.add(bx + 1, sz, 0, CollisionFlag.LOC);
            npc.x = bx;
            npc.z = sz;
            npc.lastTickX = bx;
            npc.lastTickZ = sz;
            npc.lastStepX = bx;
            npc.lastStepZ = sz;
            npc.queueWaypoint(bx + 1, sz);
            World.currentTick = 114;
            w.npcProcessCursor = -1;
            w.processNpcs(); // promotes at border
            w.processCleanup();
            expect(World.isNpcFastPromoted(nid)).toBe(true);
            World.currentTick = 115;
            w.npcProcessCursor = -1;
            w.processNpcs(); // hits border static wall
            w.processCleanup();
            // Unrelated NPC_OCC churn in the zone must NOT move the NPC.
            collisionFlags.add(bx - 1, sz, 0, CollisionFlag.NPC_OCC);
            collisionFlags.remove(bx - 1, sz, 0, CollisionFlag.NPC_OCC);
            World.currentTick = 116;
            w.npcProcessCursor = -1;
            w.processNpcs();
            w.processCleanup();
            World.syncNpcFromSoa(npc);
            expect(npc.x).toBe(bx);
            // Opening the border static wall -> tick 117 crosses the zone border immediately!
            collisionFlags.remove(bx + 1, sz, 0, CollisionFlag.LOC);
            World.currentTick = 117;
            w.npcProcessCursor = -1;
            w.processNpcs();
            w.processCleanup();
            World.demoteNpcFast(npc);
            expect(npc.x).toBe(bx + 1);
            collisionFlags.deallocateIfPresent(bx + 1, sz, 0);
        } finally {
            Math.random = origRand;
        }
    } finally {
        World.removeNpc(npc, -1);
        World.npcs.remove(nid);
        npc.cleanup();
        collisionFlags.deallocateIfPresent(sx, sz, 0);
    }
});

test('World SoA promotes 3x3 and 4x4 NPCs with exact faceAngle, moveSquare occupancy, stuck-epoch invalidation, and animMap proximity skip', () => {
    if (NpcType.count === 0) {
        World.reload();
    }
    let type3Id = -1;
    let type4Id = -1;
    for (let id = 0; id < NpcType.count; id++) {
        const t = NpcType.get(id);
        if (!t || t.moverestrict !== 0 || t.defaultmode !== NpcMode.WANDER || t.wanderrange <= 0 || t.timer > 0) continue;
        if (type3Id === -1 && t.size === 3) type3Id = id;
        if (type4Id === -1 && t.size === 4) type4Id = id;
        if (type3Id !== -1 && type4Id !== -1) break;
    }
    expect(type3Id).toBeGreaterThanOrEqual(0);
    expect(type4Id).toBeGreaterThanOrEqual(0);

    const w = World as unknown as {
        processNpcs(): void;
        processCleanup(): void;
        processZones(): void;
        npcProcessCursor: number;
        zonesTracking: Set<unknown>;
    };
    const sx = 3528; // lx = 0
    const sz = 3528; // lz = 0
    collisionFlags.allocateIfAbsent(sx, sz, 0);
    collisionFlags.allocateIfAbsent(sx + 8, sz, 0);
    // Block east edge of 3x3 at (sx+3, sz..sz+2) first, then open it.
    collisionFlags.add(sx + 3, sz, 0, CollisionFlag.LOC);

    const nid3 = 15901;
    const nid4 = 15902;
    const npc3 = new Npc(0, sx, sz, 3, 3, EntityLifeCycle.RESPAWN, nid3, type3Id, BlockWalk.NPC);
    const npc4 = new Npc(0, sx + 8, sz, 4, 4, EntityLifeCycle.RESPAWN, nid4, type4Id, BlockWalk.NPC);

    const origRand = Math.random;
    try {
        World.addNpc(npc3, -1, true);
        World.addNpc(npc4, -1, true);
        Math.random = () => 0.99;

        // Tick 199 clears spawn tele flag; tick 200 promotes both 3x3 and 4x4 NPCs into SoA while idle (when SIM_NPC_NEAR is off).
        const nearMode = Number(process.env.SIM_NPC_NEAR ?? 0) > 0;
        if (!nearMode) {
            World.currentTick = 199;
            w.npcProcessCursor = -1;
            w.processNpcs();
            w.processCleanup();
            expect(World.isNpcFastPromoted(nid3)).toBe(false);
            expect(World.isNpcFastPromoted(nid4)).toBe(false);

            World.currentTick = 200;
            w.npcProcessCursor = -1;
            w.processNpcs();
            w.processCleanup();
            expect(World.isNpcFastPromoted(nid3)).toBe(true);
            expect(World.isNpcFastPromoted(nid4)).toBe(true);

            // Tick 201: trigger SoA wander east for both npc3 (blocked by LOC at sx+3,sz -> caches interior stuck epoch)
            // and npc4 (steps east sx+8 -> sx+9 purely through stepSoaLargeNpc).
            let rCall = 0;
            Math.random = () => {
                const c = rCall++;
                if (c === 0 || c === 3) return 0.01; // < 0.125 triggers wander for npc3 then npc4
                if (c === 1 || c === 4) return 1.0;  // destX = startX + wanderRange (> x)
                if (c === 2 || c === 5) return 0.5;  // destZ = startZ
                return 0.99;
            };
            World.currentTick = 201;
            w.npcProcessCursor = -1;
            w.processNpcs();
            Math.random = () => 0.99;
            World.syncNpcFromSoa(npc4);
            expect(npc4.x).toBe(sx + 9);
            expect(npc4.faceAngleX).toBe(((sx + 10) << 1) + 4);
            expect(npc4.faceAngleZ).toBe((sz << 1) + 4);
            // Verify 4x4 occupancy moved cleanly: old west column cleared, new east column set.
            expect(collisionFlags.get(sx + 8, sz, 0) & CollisionFlag.NPC_OCC).toBe(0);
            expect(collisionFlags.get(sx + 12, sz + 3, 0) & CollisionFlag.NPC_OCC).toBe(CollisionFlag.NPC_OCC);
            w.processCleanup();
            World.syncNpcFromSoa(npc3);
            expect(npc3.x).toBe(sx);
            expect(World.isNpcFastPromoted(nid3)).toBe(true);
            expect(World.isNpcFastPromoted(nid4)).toBe(true);

            // Remove east LOC -> bumps zoneEpoch -> tick 202 MUST immediately step npc3 east (sx -> sx+1) with faceAngle + 3!
            collisionFlags.remove(sx + 3, sz, 0, CollisionFlag.LOC);
            World.currentTick = 202;
            w.npcProcessCursor = -1;
            w.processNpcs();
            World.syncNpcFromSoa(npc3);
            expect(npc3.x).toBe(sx + 1);
            expect(npc3.faceAngleX).toBe(((sx + 2) << 1) + 3);
            expect(collisionFlags.get(sx, sz, 0) & CollisionFlag.NPC_OCC).toBe(0);
            expect(collisionFlags.get(sx + 3, sz + 2, 0) & CollisionFlag.NPC_OCC).toBe(CollisionFlag.NPC_OCC);
            w.processCleanup();
        }

        // A distant animation defers tracking until the zone phase and needs no shared bytes without an arrival.
        const zone = World.gameMap.getZone(sx, sz, 0);
        w.zonesTracking.delete(zone);
        const output = zone as unknown as { shared: Uint8Array | null };
        World.animMap(0, sx, sz, 101, 0, 0);
        w.processZones();
        expect(output.shared).toBeNull();
        w.processCleanup();
        World.animMap(0, sx, sz, 100, 0, 0);
        World.mapProjAnim(0, sx, sz, sx + 2, sz, 0, 100, 30, 30, 0, 20, 10, 0);
        expect(w.zonesTracking.has(zone)).toBe(false);

        // Place a player inside the zone -> animMap & mapProjAnim MUST track the zone and queue events.
        const p = new Player('animtester', toBase37('animtester'), 0n);
        p.x = sx;
        p.z = sz;
        p.level = 0;
        p.slot = 2;
        p.isActive = true;
        const prevSlot = World.players[p.slot];
        World.players[p.slot] = p;
        World.playerLoop.add(2n, p);
        try {
            // The player arrived after the NPC phase. Both earlier events must reach this tick's zone output.
            w.processZones();
            expect(w.zonesTracking.has(zone)).toBe(true);
            const arrival = output.shared?.slice();
            expect(arrival?.length ?? 0).toBeGreaterThan(0);
            w.processCleanup();
            expect(output.shared).toBeNull();
            World.animMap(0, sx, sz, 100, 0, 0);
            expect(w.zonesTracking.has(zone)).toBe(true);
            w.zonesTracking.delete(zone);
            World.mapProjAnim(0, sx, sz, sx + 2, sz, 0, 100, 30, 30, 0, 20, 10, 0);
            expect(w.zonesTracking.has(zone)).toBe(true);
            w.processZones();
            expect(output.shared).toEqual(arrival);
            w.processCleanup();
            w.processZones();
            expect(output.shared).toBeNull();
            expect(w.zonesTracking.has(zone)).toBe(false);
        } finally {
            p.unlink();
            if (prevSlot === undefined) delete World.players[p.slot];
            else World.players[p.slot] = prevSlot;
            w.zonesTracking.delete(zone);
        }
    } finally {
        Math.random = origRand;
        World.removeNpc(npc3, -1);
        World.removeNpc(npc4, -1);
        World.npcs.remove(nid3);
        World.npcs.remove(nid4);
        npc3.cleanup();
        npc4.cleanup();
        collisionFlags.deallocateIfPresent(sx, sz, 0);
        collisionFlags.deallocateIfPresent(sx + 8, sz, 0);
    }
});

test('ScriptRunner recursive GOSUB_WITH_PARAMS, zero-alloc coord/NPC opcodes, and 1-tile-edge moveSquare(size>=3) preserve exact semantics', () => {
    if (NpcType.count === 0) {
        World.reload();
    }

    // 1. Recursive GOSUB_WITH_PARAMS (sum(n) = n + sum(n - 1)): verifies intLocals updates on same-script recursion
    // and stringLocalPool clears popped frames without retaining references.
    const recId = 99991;
    const recScript = makeSyntheticScript(
        recId,
        [
            ScriptOpcode.PUSH_INT_LOCAL,          // 0: n
            ScriptOpcode.PUSH_CONSTANT_INT,       // 1: 0
            ScriptOpcode.BRANCH_GREATER_THAN,     // 2: if n > 0 goto 5
            ScriptOpcode.PUSH_CONSTANT_INT,       // 3: 0
            ScriptOpcode.RETURN,                  // 4: return 0
            ScriptOpcode.PUSH_INT_LOCAL,          // 5: n
            ScriptOpcode.PUSH_INT_LOCAL,          // 6: n
            ScriptOpcode.PUSH_CONSTANT_INT,       // 7: 1
            ScriptOpcode.SUB,                     // 8: n - 1
            ScriptOpcode.GOSUB_WITH_PARAMS,       // 9: sum(n - 1)
            ScriptOpcode.ADD,                     // 10: n + sum(n - 1)
            ScriptOpcode.RETURN,                  // 11
        ],
        [0, 0, 2, 0, 0, 0, 0, 1, 0, recId, 0, 0],
        1,
        1
    );
    const scripts = (ScriptProvider as unknown as { scripts: ScriptFile[] }).scripts;
    const prevRec = scripts[recId];
    scripts[recId] = recScript;
    try {
        const s = ScriptRunner.init(recScript, null, null, [10]);
        expect(ScriptRunner.execute(s)).toBe(ScriptState.FINISHED);
        expect(s.popInt()).toBe(55);
        ScriptRunner.release(s);
    } finally {
        if (prevRec === undefined) delete scripts[recId];
        else scripts[recId] = prevRec;
    }

    // 2. Zero-alloc MOVECOORD / COORDX / COORDY / COORDZ / MAP_BLOCKED / NPC_TYPE + validator errors.
    const baseCoord = CoordGrid.packCoord(1, 3200, 3400);
    const coordScript = makeSyntheticScript(
        99992,
        [
            ScriptOpcode.PUSH_INT_LOCAL,     // 0: coord
            ScriptOpcode.PUSH_CONSTANT_INT,  // 1: dx = 5
            ScriptOpcode.PUSH_CONSTANT_INT,  // 2: dy = 1
            ScriptOpcode.PUSH_CONSTANT_INT,  // 3: dz = -3
            ScriptOpcode.MOVECOORD,          // 4
            ScriptOpcode.POP_INT_LOCAL,      // 5: local[1] = moved
            ScriptOpcode.PUSH_INT_LOCAL,     // 6
            ScriptOpcode.COORDX,             // 7
            ScriptOpcode.PUSH_INT_LOCAL,     // 8
            ScriptOpcode.COORDY,             // 9
            ScriptOpcode.PUSH_INT_LOCAL,     // 10
            ScriptOpcode.COORDZ,             // 11
            ScriptOpcode.PUSH_INT_LOCAL,     // 12
            ScriptOpcode.MAP_BLOCKED,        // 13
            ScriptOpcode.NPC_TYPE,           // 14
            ScriptOpcode.RETURN,             // 15
        ],
        [0, 5, 1, -3, 0, 1, 1, 0, 1, 0, 1, 0, 1, 0, 0, 0],
        2,
        1
    );
    collisionFlags.add(3205, 3397, 2, CollisionFlag.LOC);
    try {
        const probeNpc = new Npc(0, 3200, 3400, 1, 1, EntityLifeCycle.RESPAWN, 15905, 0, BlockWalk.NPC);
        const sCoord = ScriptRunner.init(coordScript, null, probeNpc, [baseCoord]);
        expect(ScriptRunner.execute(sCoord)).toBe(ScriptState.FINISHED);
        expect(sCoord.popInt()).toBe(0);    // NPC_TYPE
        expect(sCoord.popInt()).toBe(1);    // MAP_BLOCKED (LOC on level 2)
        expect(sCoord.popInt()).toBe(3397); // COORDZ
        expect(sCoord.popInt()).toBe(2);    // COORDY
        expect(sCoord.popInt()).toBe(3205); // COORDX
        ScriptRunner.release(sCoord);

        collisionFlags.remove(3205, 3397, 2, CollisionFlag.LOC);
        const sCoordOpen = ScriptRunner.init(coordScript, null, probeNpc, [baseCoord]);
        expect(ScriptRunner.execute(sCoordOpen)).toBe(ScriptState.FINISHED);
        expect(sCoordOpen.popInt()).toBe(0); // NPC_TYPE
        expect(sCoordOpen.popInt()).toBe(0); // MAP_BLOCKED (open)
        ScriptRunner.release(sCoordOpen);

        // Invalid coord (-1) must still abort cleanly via CoordValid.
        const origError = console.error;
        console.error = () => {};
        try {
            const sBad = ScriptRunner.init(coordScript, null, probeNpc, [-1]);
            expect(ScriptRunner.execute(sBad)).toBe(ScriptState.ABORTED);
            ScriptRunner.release(sBad);
        } finally {
            console.error = origError;
        }
    } finally {
        collisionFlags.deallocateIfPresent(3205, 3397, 2);
    }

    // 3. 1-tile-cardinal-edge moveSquare(size=3,4) across zone borders (+x, -x, +z, -z).
    const bx = 3534; // lx = 6, so 4x4 straddles east border into 3536..3537
    const bz = 3534; // lz = 6, so 4x4 straddles north border into 3536..3537
    const zones = [
        [bx, bz], [bx + 8, bz], [bx, bz + 8], [bx + 8, bz + 8]
    ] as const;
    try {
        for (const [zx, zz] of zones) collisionFlags.allocateIfAbsent(zx, zz, 0);
        collisionFlags.changeNpc(bx, bz, 0, 4, true);
        // Step +1 east (bx -> bx+1)
        collisionFlags.moveSquare(bx, bz, 0, bx + 1, bz, 0, 4, CollisionFlag.NPC_OCC);
        for (let dz = 0; dz < 4; dz++) {
            expect(collisionFlags.get(bx, bz + dz, 0) & CollisionFlag.NPC_OCC).toBe(0);
            expect(collisionFlags.get(bx + 1, bz + dz, 0) & CollisionFlag.NPC_OCC).toBe(CollisionFlag.NPC_OCC);
            expect(collisionFlags.get(bx + 4, bz + dz, 0) & CollisionFlag.NPC_OCC).toBe(CollisionFlag.NPC_OCC);
        }
        // Step +1 north (bz -> bz+1)
        collisionFlags.moveSquare(bx + 1, bz, 0, bx + 1, bz + 1, 0, 4, CollisionFlag.NPC_OCC);
        for (let dx = 0; dx < 4; dx++) {
            expect(collisionFlags.get(bx + 1 + dx, bz, 0) & CollisionFlag.NPC_OCC).toBe(0);
            expect(collisionFlags.get(bx + 1 + dx, bz + 1, 0) & CollisionFlag.NPC_OCC).toBe(CollisionFlag.NPC_OCC);
            expect(collisionFlags.get(bx + 1 + dx, bz + 4, 0) & CollisionFlag.NPC_OCC).toBe(CollisionFlag.NPC_OCC);
        }
        // Step -1 west (bx+1 -> bx) and -1 south (bz+1 -> bz)
        collisionFlags.moveSquare(bx + 1, bz + 1, 0, bx, bz + 1, 0, 4, CollisionFlag.NPC_OCC);
        collisionFlags.moveSquare(bx, bz + 1, 0, bx, bz, 0, 4, CollisionFlag.NPC_OCC);
        for (let dx = 0; dx < 4; dx++) {
            for (let dz = 0; dz < 4; dz++) {
                expect(collisionFlags.get(bx + dx, bz + dz, 0) & CollisionFlag.NPC_OCC).toBe(CollisionFlag.NPC_OCC);
            }
            expect(collisionFlags.get(bx + dx, bz + 4, 0) & CollisionFlag.NPC_OCC).toBe(0);
            expect(collisionFlags.get(bx + 4, bz + dx, 0) & CollisionFlag.NPC_OCC).toBe(0);
        }
    } finally {
        for (const [zx, zz] of zones) collisionFlags.deallocateIfPresent(zx, zz, 0);
    }
});

test('ScriptRunner inlined opcodes (RANDOM/RANDOMINC/ABS/MAP_CLOCK/NPC_COORD/HUNTNEXT/GOSUB), soaMovePacked, and border step2x2NormalAndOcc preserve exact semantics', () => {
    if (NpcType.count === 0) {
        World.reload();
    }

    // 1. ABS, MAP_CLOCK, RANDOM, RANDOMINC, NPC_COORD, HUNTNEXT(empty) + null-NPC / 50-frame stack-overflow throws.
    World.currentTick = 500_042;
    const probeNpc = new Npc(1, 3210, 3420, 1, 1, EntityLifeCycle.RESPAWN, 15906, 0, BlockWalk.NPC);
    const opScript = makeSyntheticScript(
        99993,
        [
            ScriptOpcode.PUSH_CONSTANT_INT, // 0: -17
            ScriptOpcode.ABS,               // 1: 17
            ScriptOpcode.MAP_CLOCK,         // 2: 500_042
            ScriptOpcode.NPC_COORD,         // 3: pack(1, 3210, 3420)
            ScriptOpcode.HUNTNEXT,          // 4: 0 (null iterator)
            ScriptOpcode.PUSH_CONSTANT_INT, // 5: 10
            ScriptOpcode.RANDOM,            // 6: [0..9]
            ScriptOpcode.PUSH_CONSTANT_INT, // 7: 5
            ScriptOpcode.RANDOMINC,         // 8: [0..5]
            ScriptOpcode.RETURN,            // 9
        ],
        [-17, 0, 0, 0, 0, 10, 0, 5, 0, 0],
        0,
        0
    );
    const s = ScriptRunner.init(opScript, null, probeNpc);
    expect(ScriptRunner.execute(s)).toBe(ScriptState.FINISHED);
    const rInc = s.popInt();
    const rExcl = s.popInt();
    expect(rInc).toBeGreaterThanOrEqual(0);
    expect(rInc).toBeLessThanOrEqual(5);
    expect(rExcl).toBeGreaterThanOrEqual(0);
    expect(rExcl).toBeLessThan(10);
    expect(s.popInt()).toBe(0); // HUNTNEXT(null)
    expect(s.popInt()).toBe(CoordGrid.packCoord(1, 3210, 3420)); // NPC_COORD
    expect(s.popInt()).toBe(500_042); // MAP_CLOCK
    expect(s.popInt()).toBe(17); // ABS(-17)
    ScriptRunner.release(s);

    // Null activeNpc on NPC_COORD & 50-frame GOSUB_WITH_PARAMS overflow must abort via standard handlers.
    const infId = 99994;
    const infScript = makeSyntheticScript(
        infId,
        [ScriptOpcode.GOSUB_WITH_PARAMS, ScriptOpcode.RETURN],
        [infId, 0],
        0,
        0
    );
    const scripts = (ScriptProvider as unknown as { scripts: ScriptFile[] }).scripts;
    const prevInf = scripts[infId];
    scripts[infId] = infScript;
    const origError = console.error;
    console.error = () => {};
    try {
        const sNull = ScriptRunner.init(opScript, null, null);
        expect(ScriptRunner.execute(sNull)).toBe(ScriptState.ABORTED);
        ScriptRunner.release(sNull);

        const sOv = ScriptRunner.init(infScript, null, null);
        expect(ScriptRunner.execute(sOv)).toBe(ScriptState.ABORTED);
        ScriptRunner.release(sOv);
    } finally {
        console.error = origError;
        if (prevInf === undefined) delete scripts[infId];
        else scripts[infId] = prevInf;
    }

    // 2. Border step2x2NormalAndOcc single-zone edge check & lx<=6,lz<=6 inline ensureSquare restore.
    const bx = 3542; // lx = 6 (2x2 footprint [6..7] in zone A; east step enters [8] in zone B)
    const bz = 3540; // lz = 4
    try {
        collisionFlags.allocateIfAbsent(bx, bz, 0);
        collisionFlags.allocateIfAbsent(bx + 8, bz, 0);
        collisionFlags.add(bx + 2, bz, 0, CollisionFlag.LOC);
        // Blocked east step with missing NPC_OCC on own 2x2 footprint must restore NPC_OCC and bump zoneEpoch.
        const zIdx = ((bx >> 3) & 0x7ff) | (((bz >> 3) & 0x7ff) << 11);
        const ep0 = collisionFlags.getZoneEpoch(zIdx);
        const packedBlocked = collisionFlags.step2x2NormalAndOcc(0, bx, bz, 1, 0, CollisionFlag.NPC_OCC, CollisionFlag.NPC_OCC);
        expect(packedBlocked).toBe(5);
        expect(collisionFlags.get(bx, bz, 0) & CollisionFlag.NPC_OCC).toBe(CollisionFlag.NPC_OCC);
        expect(collisionFlags.get(bx + 1, bz + 1, 0) & CollisionFlag.NPC_OCC).toBe(CollisionFlag.NPC_OCC);
        expect(collisionFlags.getZoneEpoch(zIdx)).toBe((ep0 + 1) >>> 0);

        // Remove east LOC -> border step2x2NormalAndOcc steps east (+1, 0) cleanly across zone boundary.
        collisionFlags.remove(bx + 2, bz, 0, CollisionFlag.LOC);
        const packedMoved = collisionFlags.step2x2NormalAndOcc(0, bx, bz, 1, 0, CollisionFlag.NPC_OCC, CollisionFlag.NPC_OCC);
        expect((packedMoved & 3) - 1).toBe(1);
        expect((packedMoved >> 2) - 1).toBe(0);
        expect(collisionFlags.get(bx, bz, 0) & CollisionFlag.NPC_OCC).toBe(0);
        expect(collisionFlags.get(bx + 2, bz + 1, 0) & CollisionFlag.NPC_OCC).toBe(CollisionFlag.NPC_OCC);
    } finally {
        collisionFlags.deallocateIfPresent(bx, bz, 0);
        collisionFlags.deallocateIfPresent(bx + 8, bz, 0);
    }
});

test('Wave 13 cold-startup lazy loaders (Midi, AnimFrame/SeqType, ScriptProvider) and Packet.gjstr preserve exact parity', () => {
    // 1. Packet.gjstr exact terminator, empty string, latin1 high bytes (0x80..0xff), and unterminated EOF edge cases.
    const raw = new Uint8Array([0x41, 0xe9, 0xff, 0x00, 0x00, 0x42, 0x43, 0x44]);
    const p = new Packet(raw);
    expect(p.gjstr(0)).toBe('A\u00e9\u00ff');
    expect(p.pos).toBe(4);
    expect(p.gjstr(0)).toBe('');
    expect(p.pos).toBe(5);
    // Unterminated tail: original loop consumes through byteLength and stops before appending the final byte.
    expect(p.gjstr(0)).toBe('BC');
    expect(p.pos).toBe(8);
    // Non-zero custom terminator (default 10 = '\n').
    const pNl = new Packet(new Uint8Array([0x68, 0x69, 10, 0x7a]));
    expect(pNl.gjstr()).toBe('hi');
    expect(pNl.pos).toBe(3);

    // 2. Midi lazy load: lengths initialized to -1 (not eagerly parsed), resolved & cached on first getLength/getTickLength.
    Midi.load();
    expect(Midi.lengths.length).toBeGreaterThan(0);
    expect(Midi.lengths[0]).toBe(-1);
    const len0 = Midi.getLength(0);
    expect(len0).toBeGreaterThan(0);
    expect(Midi.lengths[0]).toBe(len0);
    expect(Midi.getTickLength(0)).toBe(Math.ceil(len0 / 600) + 1);
    expect(Midi.getLength(-1)).toBe(0);
    expect(Midi.getLength(999999)).toBe(0);

    // 3. AnimFrame.loadDelays() + SeqType lazy duration exact parity against full AnimFrame.load().
    expect(SeqType.count).toBeGreaterThan(0);
    const lazyDurations: number[] = [];
    for (let i = 0; i < Math.min(SeqType.count, 500); i++) {
        lazyDurations.push(SeqType.get(i).duration);
    }
    AnimFrame.load();
    for (let i = 0; i < lazyDurations.length; i++) {
        const seq = SeqType.get(i);
        let expected = 0;
        if (seq.frames && seq.delay) {
            for (let f = 0; f < seq.frameCount; f++) {
                let d = seq.delay[f];
                if (d === 0) d = AnimFrame.instances[seq.frames[f]]?.delay ?? 0;
                if (d === 0) d = 1;
                expected += d;
            }
        }
        expect(lazyDurations[i]).toBe(expected);
    }

    // 4. ScriptProvider lazy decode resolves get(id), getByName, getByTrigger, and caches decoded ScriptFile.
    const loginScript = ScriptProvider.getByName('[login,_]');
    if (loginScript) {
        expect(ScriptProvider.get(loginScript.id)).toBe(loginScript);
        expect(loginScript.opcodes.length).toBeGreaterThan(0);
    }
    expect(ScriptProvider.get(-1)).toBeUndefined();
    expect(ScriptProvider.get(9999999)).toBeUndefined();
});

test('Wave 14 cold startup (lazy FontType/WordEnc, CoW freezeBaseline, addLocStatic, lazy Zone, direct Packet) preserves bit-exact parity', () => {
    // 1. FontType lazy load parity.
    FontType.load('data/pack');
    expect(FontType.instances.length).toBe(0);
    expect(FontType.count).toBe(4);
    for (let i = 0; i < 4; i++) {
        const ft = FontType.get(i);
        expect(ft.height).toBeGreaterThan(0);
        expect(ft.stringWidth('Hello World @red@Test')).toBeGreaterThan(0);
    }

    // 2. WordEnc lazy load parity with profanity filter toggled on.
    WordEnc.load('data/pack');
    const prevProf = Environment.NODE_PROFANITY_FILTER;
    try {
        Environment.NODE_PROFANITY_FILTER = true;
        expect(WordEnc.filter('Hello cook world')).toBe('Hello cook world');
    } finally {
        Environment.NODE_PROFANITY_FILTER = prevProf;
    }

    // 3. CollisionEngine true CoW freezeBaseline/restoreBaseline across mutated, newly allocated, and deallocated zones + repeated resets.
    const ce = new CollisionEngine();
    const mz: Uint32Array[] = new Array(256);
    ce.allocateMapsquarePlane(3200, 3200, 0, mz, 0);
    ce.add(3205, 3205, 0, CollisionFlag.FLOOR);
    ce.add(3210, 3210, 0, CollisionFlag.ROOF);
    const baseCount = ce.zoneCount();
    ce.freezeBaseline();
    for (let round = 0; round < 2; round++) {
        ce.add(3205, 3205, 0, CollisionFlag.LOC);
        ce.deallocateIfPresent(3210, 3210, 0);
        ce.add(3500, 3500, 0, CollisionFlag.NPC_OCC); // dynamically allocated outside baseline
        expect(ce.get(3205, 3205, 0)).toBe((CollisionFlag.FLOOR | CollisionFlag.LOC) >>> 0);
        expect(ce.isZoneAllocated(3210, 3210, 0)).toBe(false);
        expect(ce.isZoneAllocated(3500, 3500, 0)).toBe(true);
        expect(ce.restoreBaseline()).toBe(true);
        expect(ce.zoneCount()).toBe(baseCount);
        expect(ce.get(3205, 3205, 0)).toBe(CollisionFlag.FLOOR);
        expect(ce.isZoneAllocated(3210, 3210, 0)).toBe(true);
        expect(ce.get(3210, 3210, 0)).toBe(CollisionFlag.ROOF);
        expect(ce.isZoneAllocated(3500, 3500, 0)).toBe(false);
    }

    // 4. addLocStatic matches reference changeWall/changeLoc/changeFloor bit-for-bit across all 23 shapes, 4 angles, blockrange, interior & border tiles.
    const ref = new CollisionEngine();
    const fast = new CollisionEngine();
    const fastZones: Uint32Array[] = new Array(256);
    const msX = 3200;
    const msZ = 3200;
    for (let y = 0; y < 4; y++) {
        fast.allocateMapsquarePlane(msX, msZ, y, fastZones, y << 6);
        for (let zx = 0; zx < 8; zx++) {
            for (let zz = 0; zz < 8; zz++) {
                ref.allocateIfAbsent(msX + (zx << 3), msZ + (zz << 3), y);
            }
        }
    }
    const sampleCoords: Array<[number, number]> = [
        [0, 0], [0, 63], [63, 0], [63, 63], [15, 16], [31, 31]
    ];
    const angles = [LocAngle.WEST, LocAngle.NORTH, LocAngle.EAST, LocAngle.SOUTH];
    for (let shape = 0; shape <= 22; shape++) {
        for (const angle of angles) {
            for (const blockrange of [false, true]) {
                const [lx, lz] = sampleCoords[(shape + angle) % sampleCoords.length];
                const ax = msX + lx;
                const az = msZ + lz;
                const width = shape >= 9 && shape <= 21 ? 2 : 1;
                const length = shape >= 9 && shape <= 21 ? 3 : 1;
                const active = 1;
                fast.addLocStatic(fastZones, msX, msZ, lx, lz, 0, shape, angle, blockrange, length, width, active);
                if (shape <= 3) {
                    ref.changeWall(ax, az, 0, angle, shape, blockrange, true);
                } else if (shape >= 9 && shape <= 21) {
                    if (angle === LocAngle.NORTH || angle === LocAngle.SOUTH) {
                        ref.changeLoc(ax, az, 0, length, width, blockrange, true);
                    } else {
                        ref.changeLoc(ax, az, 0, width, length, blockrange, true);
                    }
                } else if (shape === LocShape.GROUND_DECOR && active === 1) {
                    ref.changeFloor(ax, az, 0, true);
                }
            }
        }
    }
    for (let x = msX - 1; x <= msX + 66; x++) {
        for (let z = msZ - 1; z <= msZ + 66; z++) {
            expect(fast.get(x, z, 0)).toBe(ref.get(x, z, 0));
        }
    }

    // 5. Direct-byte Packet encode/decode exact parity across signed/unsigned/smart/varint/bit/size ops.
    const pkt = new Packet(new Uint8Array(128));
    pkt.p1(0xfe);
    pkt.p1(0x81);
    pkt.p2(0xabcd);
    pkt.p2(0xfff0);
    pkt.ip2(0x1234);
    pkt.p3(0x123456);
    pkt.p4(0xdeadbeef);
    pkt.p4(-123456789);
    pkt.ip4(0x01020304);
    pkt.p8(0x0102030405060708n);
    pkt.pbool(true);
    pkt.pbool(false);
    pkt.psmart(42);
    pkt.psmart(20000);
    pkt.psmarts(-12);
    pkt.psmarts(12000);
    pkt.pVarInt(300);
    pkt.pVarInt(0x1234567);
    pkt.pjstr('Wave14');
    pkt.bitStart();
    pkt.pBit(5, 21);
    pkt.pBit(11, 1337);
    pkt.bitEnd();
    const s4Start = pkt.pos;
    pkt.p4(0);
    pkt.p2(0x55aa);
    pkt.psize4(2);
    expect(pkt.pos).toBe(s4Start + 6);

    pkt.pos = 0;
    expect(pkt.g1()).toBe(0xfe);
    expect(pkt.g1b()).toBe(-127);
    expect(pkt.g2()).toBe(0xabcd);
    expect(pkt.g2s()).toBe(-16);
    expect(pkt.ig2()).toBe(0x1234);
    expect(pkt.g3()).toBe(0x123456);
    expect(pkt.g4()).toBe(0xdeadbeef);
    expect(pkt.g4s()).toBe(-123456789);
    expect(pkt.g1()).toBe(0x04);
    expect(pkt.g1()).toBe(0x03);
    expect(pkt.g1()).toBe(0x02);
    expect(pkt.g1()).toBe(0x01);
    expect(pkt.g8()).toBe(0x0102030405060708n);
    expect(pkt.gbool()).toBe(true);
    expect(pkt.gbool()).toBe(false);
    expect(pkt.gsmarts()).toBe(42);
    expect(pkt.gsmarts()).toBe(20000);
    expect(pkt.gsmart()).toBe(-12);
    expect(pkt.gsmart()).toBe(12000);
    expect(pkt.gVarInt()).toBe(300);
    expect(pkt.gVarInt()).toBe(0x1234567);
    expect(pkt.gjstr()).toBe('Wave14');
    pkt.bitStart();
    expect(pkt.gBit(5)).toBe(21);
    expect(pkt.gBit(11)).toBe(1337);
    pkt.bitEnd();
    expect(pkt.g4()).toBe(2);
    expect(pkt.g2()).toBe(0x55aa);

    // 6. Lazy Zone collections preserve coordinates, empty iterators, static loc/obj inserts, and reset.
    const zIdx = ZoneMap.zoneIndex(3224, 3216, 2);
    const z = new Zone(zIdx);
    expect(z.x).toBe(3224 >> 3);
    expect(z.z).toBe(3216 >> 3);
    expect(z.level).toBe(2);
    expect(z.queuedEvents.size).toBe(0);
    expect([...z.getAllLocsUnsafe()]).toEqual([]);
    expect([...z.getAllObjsUnsafe()]).toEqual([]);
    expect([...z.getAllNpcsUnsafe()]).toEqual([]);
    expect([...z.getAllPlayersUnsafe()]).toEqual([]);
    const loc = new Loc(2, 3224, 3216, 1, 1, EntityLifeCycle.RESPAWN, 100, 10, 0);
    const obj = new Obj(2, 3224, 3216, EntityLifeCycle.RESPAWN, 995, 1);
    z.addStaticLoc(loc);
    z.addStaticObj(obj);
    expect(z.totalLocs).toBe(1);
    expect(z.totalObjs).toBe(1);
    expect([...z.getAllLocsUnsafe()]).toEqual([loc]);
    expect([...z.getAllObjsUnsafe()]).toEqual([obj]);
    z.reset();
    expect(z.queuedEvents.size).toBe(0);
});
