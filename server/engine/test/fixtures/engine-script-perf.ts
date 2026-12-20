import { expect, test } from 'bun:test';
import World from '../../src/engine/World';
import ScriptFile from '../../src/engine/script/ScriptFile';
import { ScriptOpcode } from '../../src/engine/script/ScriptOpcode';
import ScriptRunner from '../../src/engine/script/ScriptRunner';
import ScriptState from '../../src/engine/script/ScriptState';
import { CoordGrid } from '../../src/engine/CoordGrid';
import { HuntVis } from '../../src/engine/entity/hunt/HuntVis';
import Player from '../../src/engine/entity/Player';
import { toBase37 } from '../../src/util/JString';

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
