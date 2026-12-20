import { expect, test } from 'bun:test';
import World from '../../src/engine/World';
import DbTableIndex from '../../src/cache/config/DbTableIndex';
import ScriptFile from '../../src/engine/script/ScriptFile';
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
