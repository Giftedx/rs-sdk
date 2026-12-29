import { appendFileSync } from 'fs';

import NpcType from '#/cache/config/NpcType.js';
import Entity from '#/engine/entity/Entity.js';
import Loc from '#/engine/entity/Loc.js';
import Npc from '#/engine/entity/Npc.js';
import Obj from '#/engine/entity/Obj.js';
import Player from '#/engine/entity/Player.js';
import { ScriptArgument } from '#/engine/entity/PlayerQueueRequest.js';
import CoreOps from '#/engine/script/handlers/CoreOps.js';
import DbOps from '#/engine/script/handlers/DbOps.js';
import DebugOps from '#/engine/script/handlers/DebugOps.js';
import EnumOps from '#/engine/script/handlers/EnumOps.js';
import InvOps from '#/engine/script/handlers/InvOps.js';
import LocConfigOps from '#/engine/script/handlers/LocConfigOps.js';
import LocOps from '#/engine/script/handlers/LocOps.js';
import NpcConfigOps from '#/engine/script/handlers/NpcConfigOps.js';
import NpcOps from '#/engine/script/handlers/NpcOps.js';
import NumberOps from '#/engine/script/handlers/NumberOps.js';
import ObjConfigOps from '#/engine/script/handlers/ObjConfigOps.js';
import ObjOps from '#/engine/script/handlers/ObjOps.js';
import PlayerOps, { EMPTY_PLAYER_ITERATOR } from '#/engine/script/handlers/PlayerOps.js';
import ServerOps from '#/engine/script/handlers/ServerOps.js';
import StringOps from '#/engine/script/handlers/StringOps.js';
import StructOps from '#/engine/script/handlers/StructOps.js';
import ScriptFile from '#/engine/script/ScriptFile.js';
import ScriptProvider from '#/engine/script/ScriptProvider.js';
import { ScriptOpcode, ScriptOpcodeNameMap } from '#/engine/script/ScriptOpcode.js';
import ScriptPointer from '#/engine/script/ScriptPointer.js';
import ScriptState from '#/engine/script/ScriptState.js';
import World from '#/engine/World.js';
import Environment from '#/util/Environment.js';
import { scriptRandom } from '#/util/SecureRandom.js';
import { printError, printWarning } from '#/util/Logger.js';

// Practice only: ACTION_TRACE_FILE names a file that gets one line for the first run of each script in this process.
// A production engine never traces.
const ACTION_TRACE_FILE = Environment.node.production ? '' : (process.env.ACTION_TRACE_FILE ?? '');
const actionTraceSeen = new Set<string>();

export type CommandHandler = (state: ScriptState) => void;
export type CommandHandlers = {
    [opcode: number]: CommandHandler;
};

// script executor
export default class ScriptRunner {
    static readonly HANDLERS: CommandHandlers = {
        // Language required opcodes
        ...CoreOps,
        ...ServerOps,
        ...PlayerOps,
        ...NpcOps,
        ...LocOps,
        ...ObjOps,
        ...NpcConfigOps,
        ...LocConfigOps,
        ...ObjConfigOps,
        ...InvOps,
        ...EnumOps,
        ...StringOps,
        ...NumberOps,
        ...StructOps,
        ...DbOps,
        ...DebugOps
    };

    // Dense flat array for O(1) indexed opcode dispatch in the hot interpreter loop.
    private static readonly HANDLERS_TABLE: (CommandHandler | undefined)[] = (() => {
        const table: (CommandHandler | undefined)[] = [];
        for (const [key, handler] of Object.entries(ScriptRunner.HANDLERS)) {
            table[Number(key)] = handler;
        }
        return table;
    })();

    // Bounded pool of finished/aborted ScriptState instances for short-lived NPC/world triggers.
    private static readonly STATE_POOL: ScriptState[] = [];
    private static readonly MAX_POOL_SIZE = 16;

    static release(state: ScriptState): void {
        if (
            !state.pooled &&
            ScriptRunner.STATE_POOL.length < ScriptRunner.MAX_POOL_SIZE &&
            (state.execution === ScriptState.FINISHED || state.execution === ScriptState.ABORTED)
        ) {
            state.pooled = true;
            state.clearRefsForPool();
            ScriptRunner.STATE_POOL.push(state);
        }
    }

    /**
     *
     * @param script
     * @param self
     * @param target
     * @param on
     * @param args
     */
    static init(script: ScriptFile, self: Entity | null = null, target: Entity | null = null, args: ScriptArgument[] | null = null) {
        if (ACTION_TRACE_FILE && !actionTraceSeen.has(script.name)) {
            actionTraceSeen.add(script.name);
            appendFileSync(ACTION_TRACE_FILE, script.name + '\n');
        }

        const pooled = ScriptRunner.STATE_POOL.pop();
        let state: ScriptState;
        if (pooled !== undefined) {
            pooled.initFromPool(script, args);
            state = pooled;
        } else {
            state = new ScriptState(script, args);
        }
        state.self = self;

        if (self !== null) {
            if (self instanceof Player) {
                state._activePlayer = self;
                state.pointerAdd(ScriptPointer.ActivePlayer);
            } else if (self instanceof Npc) {
                state._activeNpc = self;
                state.pointerAdd(ScriptPointer.ActiveNpc);
            } else if (self instanceof Loc) {
                state._activeLoc = self;
                state.pointerAdd(ScriptPointer.ActiveLoc);
            } else if (self instanceof Obj) {
                state._activeObj = self;
                state.pointerAdd(ScriptPointer.ActiveObj);
            }
        }

        if (target !== null) {
            if (target instanceof Player) {
                if (self instanceof Player) {
                    state._activePlayer2 = target;
                    state.pointerAdd(ScriptPointer.ActivePlayer2);
                } else {
                    state._activePlayer = target;
                    state.pointerAdd(ScriptPointer.ActivePlayer);
                }
            } else if (target instanceof Npc) {
                if (self instanceof Npc) {
                    state._activeNpc2 = target;
                    state.pointerAdd(ScriptPointer.ActiveNpc2);
                } else {
                    state._activeNpc = target;
                    state.pointerAdd(ScriptPointer.ActiveNpc);
                }
            } else if (target instanceof Loc) {
                if (self instanceof Loc) {
                    state._activeLoc2 = target;
                    state.pointerAdd(ScriptPointer.ActiveLoc2);
                } else {
                    state._activeLoc = target;
                    state.pointerAdd(ScriptPointer.ActiveLoc);
                }
            } else if (target instanceof Obj) {
                if (self instanceof Obj) {
                    state._activeObj2 = target;
                    state.pointerAdd(ScriptPointer.ActiveObj2);
                } else {
                    state._activeObj = target;
                    state.pointerAdd(ScriptPointer.ActiveObj);
                }
            }
        }

        return state;
    }

    static execute(state: ScriptState) {
        if (!state || !state.script || !state.script.info) {
            return ScriptState.ABORTED;
        }
        if (state._activeNpc !== null) {
            World.syncNpcFromSoa(state._activeNpc);
        }
        if (state._activeNpc2 !== null) {
            World.syncNpcFromSoa(state._activeNpc2);
        }

        try {
            if (state.execution !== ScriptState.RUNNING) {
                state.executionHistory.push(state.execution);
            }
            state.execution = ScriptState.RUNNING;

            let start = 0;
            if (Environment.node.debugProfile) {
                start = performance.now() * 1000;
            }

            ScriptRunner.runLoop(state);

            if (Environment.node.debugProfile) {
                const time: number = (performance.now() * 1000 - start) | 0;
                if (time > 1000) {
                    const message: string = `Warning [cpu time]: Script: ${state.script.name}, time: ${time}us, opcount: ${state.opcount}`;
                    if (state.self instanceof Player) {
                        state.self.wrappedMessageGame(message);
                    } else {
                        printWarning(message);
                    }
                }
            }
        } catch (err: any) {
            // print the last opcode executed
            if (state.pc >= 0 && state.pc < state.script.opcodes.length) {
                const opcode = state.script.opcodes[state.pc];

                let secondary = state.intOperand;
                if (opcode === ScriptOpcode.POP_VARP || opcode === ScriptOpcode.POP_VARN || opcode === ScriptOpcode.PUSH_VARP || opcode === ScriptOpcode.PUSH_VARN) {
                    secondary = (state.intOperand >> 16) & 0x1;
                } else if (opcode <= ScriptOpcode.POP_ARRAY_INT) {
                    secondary = 0;
                }

                err.message = ScriptOpcodeNameMap.get(opcode)?.toLowerCase() + ' ' + err.message;
                if (secondary) {
                    err.message = '.' + err.message;
                }
            }

            if (state.self instanceof Player) {
                printError(`Player script error - username:${state.self.username}`);

                state.self.wrappedMessageGame(`script error: ${err.message}`);
                state.self.wrappedMessageGame(`file: ${state.script.fileName}`);

                state.self.wrappedMessageGame('stack backtrace:');
                state.self.wrappedMessageGame(`    1: ${state.script.name} - ${state.script.fileName}:${state.script.lineNumber(state.pc)}`);

                let trace = 1;
                for (let i = state.debugFp - 1; i >= 0; i--) {
                    const frame = state.debugFrames[i];
                    state.self.wrappedMessageGame(`    ${++trace}: ${frame.script.name} - ${frame.script.fileName}:${frame.script.lineNumber(frame.pc)}`);
                }

                // rs-sdk: not in the middle of a fight: they would stand there without a client until the ban is over
                if (Environment.node.production && World.currentTick >= state.self.preventLogoutUntil) {
                    console.warn(`[LOGOUT DEBUG] ScriptRunner: Script error caused logout for ${state.self.username} - script: ${state.script.name}`);
                    state.self.logout();
                    state.self.loggingOut = state.self.askedToLeave = true; // rs-sdk: whoever knows how to break a script does not get out of a fight with it
                }
            } else if (state.self instanceof Npc) {
                printError(`NPC script error - nid:${state.self.nid} type:${state.self.type}`);

                if (Environment.node.production) {
                    World.removeNpc(state.self, 0);
                }
            }

            console.error(`script error: ${err.message}`);
            console.error(`file: ${state.script.fileName}`);
            console.error('');

            console.error('stack backtrace:');
            console.error(`    1: ${state.script.name} - ${state.script.fileName}:${state.script.lineNumber(state.pc)}`);

            let trace = 1;
            for (let i = state.debugFp - 1; i >= 0; i--) {
                const frame = state.debugFrames[i];
                console.error(`    ${++trace}: ${frame.script.name} - ${frame.script.fileName}:${frame.script.lineNumber(frame.pc)}`);
            }

            state.execution = ScriptState.ABORTED;
        }

        return state.execution;
    }

    private static runLoop(state: ScriptState): void {
        const table = ScriptRunner.HANDLERS_TABLE;
        const intStack = state.intStack;
        let script = state.script;
        let opcodes = script.opcodes;
        let intOperands = script.intOperands;
        let intLocals = state.intLocals;
        let pc = state.pc;
        let isp = state.isp;
        let opcount = state.opcount;

        while (state.execution === ScriptState.RUNNING) {
            if (pc >= opcodes.length || pc < -1) {
                state.pc = pc;
                state.isp = isp;
                state.opcount = opcount;
                throw new Error('Invalid program counter: ' + pc + ', max expected: ' + opcodes.length);
            }

            if (opcount > 500_000) {
                state.pc = pc;
                state.isp = isp;
                state.opcount = opcount;
                throw new Error('Too many instructions');
            }

            opcount++;

            const opcode = opcodes[++pc];
            switch (opcode) {
                case ScriptOpcode.PUSH_CONSTANT_INT:
                    intStack[isp++] = intOperands[pc] | 0;
                    break;
                case ScriptOpcode.PUSH_INT_LOCAL:
                    intStack[isp++] = (intLocals[intOperands[pc]] ?? 0) | 0;
                    break;
                case ScriptOpcode.POP_INT_LOCAL: {
                    const v = intStack[--isp];
                    intLocals[intOperands[pc]] = v ? (v | 0) : 0;
                    break;
                }
                case ScriptOpcode.BRANCH:
                    pc += intOperands[pc];
                    break;
                case ScriptOpcode.BRANCH_EQUALS: {
                    const b = (intStack[--isp] ?? 0) | 0;
                    const a = (intStack[--isp] ?? 0) | 0;
                    if (a === b) pc += intOperands[pc];
                    break;
                }
                case ScriptOpcode.BRANCH_NOT: {
                    const b = (intStack[--isp] ?? 0) | 0;
                    const a = (intStack[--isp] ?? 0) | 0;
                    if (a !== b) pc += intOperands[pc];
                    break;
                }
                case ScriptOpcode.BRANCH_LESS_THAN: {
                    const b = (intStack[--isp] ?? 0) | 0;
                    const a = (intStack[--isp] ?? 0) | 0;
                    if (a < b) pc += intOperands[pc];
                    break;
                }
                case ScriptOpcode.BRANCH_GREATER_THAN: {
                    const b = (intStack[--isp] ?? 0) | 0;
                    const a = (intStack[--isp] ?? 0) | 0;
                    if (a > b) pc += intOperands[pc];
                    break;
                }
                case ScriptOpcode.BRANCH_LESS_THAN_OR_EQUALS: {
                    const b = (intStack[--isp] ?? 0) | 0;
                    const a = (intStack[--isp] ?? 0) | 0;
                    if (a <= b) pc += intOperands[pc];
                    break;
                }
                case ScriptOpcode.BRANCH_GREATER_THAN_OR_EQUALS: {
                    const b = (intStack[--isp] ?? 0) | 0;
                    const a = (intStack[--isp] ?? 0) | 0;
                    if (a >= b) pc += intOperands[pc];
                    break;
                }
                case ScriptOpcode.POP_INT_DISCARD:
                    isp--;
                    break;
                case ScriptOpcode.ADD: {
                    const b = (intStack[--isp] ?? 0) | 0;
                    const a = (intStack[--isp] ?? 0) | 0;
                    intStack[isp++] = (a + b) | 0;
                    break;
                }
                case ScriptOpcode.SUB: {
                    const b = (intStack[--isp] ?? 0) | 0;
                    const a = (intStack[--isp] ?? 0) | 0;
                    intStack[isp++] = (a - b) | 0;
                    break;
                }
                case ScriptOpcode.RANDOM: {
                    const n = (intStack[isp - 1] ?? 0) | 0;
                    intStack[isp - 1] = (scriptRandom() * n) | 0;
                    break;
                }
                case ScriptOpcode.RANDOMINC: {
                    const n = (intStack[isp - 1] ?? 0) | 0;
                    intStack[isp - 1] = (scriptRandom() * (n + 1)) | 0;
                    break;
                }
                case ScriptOpcode.ABS: {
                    const v = (intStack[isp - 1] ?? 0) | 0;
                    intStack[isp - 1] = v < 0 ? (-v | 0) : v;
                    break;
                }
                case ScriptOpcode.MAP_CLOCK:
                    intStack[isp++] = World.currentTick | 0;
                    break;
                case ScriptOpcode.NPC_TYPE: {
                    const npc = intOperands[pc] === 0 ? state._activeNpc : state._activeNpc2;
                    if (npc !== null && npc.type >= 0 && npc.type < NpcType.count) {
                        intStack[isp++] = npc.type;
                        break;
                    }
                    state.pc = pc;
                    state.isp = isp;
                    state.opcount = opcount;
                    table[opcode]!(state);
                    pc = state.pc;
                    isp = state.isp;
                    opcount = state.opcount;
                    intLocals = state.intLocals;
                    break;
                }
                case ScriptOpcode.NPC_COORD: {
                    const npc = intOperands[pc] === 0 ? state._activeNpc : state._activeNpc2;
                    if (npc !== null) {
                        intStack[isp++] = ((npc.z & 0x3fff) | ((npc.x & 0x3fff) << 14) | ((npc.level & 0x3) << 28)) | 0;
                        break;
                    }
                    state.pc = pc;
                    state.isp = isp;
                    state.opcount = opcount;
                    table[opcode]!(state);
                    pc = state.pc;
                    isp = state.isp;
                    opcount = state.opcount;
                    intLocals = state.intLocals;
                    break;
                }
                case ScriptOpcode.COORDX: {
                    const coord = (intStack[isp - 1] ?? 0) | 0;
                    if (coord >= 0 && coord <= 2147483647) {
                        intStack[isp - 1] = (coord >> 14) & 0x3fff;
                        break;
                    }
                    state.pc = pc;
                    state.isp = isp;
                    state.opcount = opcount;
                    table[opcode]!(state);
                    pc = state.pc;
                    isp = state.isp;
                    opcount = state.opcount;
                    intLocals = state.intLocals;
                    break;
                }
                case ScriptOpcode.COORDY: {
                    const coord = (intStack[isp - 1] ?? 0) | 0;
                    if (coord >= 0 && coord <= 2147483647) {
                        intStack[isp - 1] = (coord >> 28) & 0x3;
                        break;
                    }
                    state.pc = pc;
                    state.isp = isp;
                    state.opcount = opcount;
                    table[opcode]!(state);
                    pc = state.pc;
                    isp = state.isp;
                    opcount = state.opcount;
                    intLocals = state.intLocals;
                    break;
                }
                case ScriptOpcode.COORDZ: {
                    const coord = (intStack[isp - 1] ?? 0) | 0;
                    if (coord >= 0 && coord <= 2147483647) {
                        intStack[isp - 1] = coord & 0x3fff;
                        break;
                    }
                    state.pc = pc;
                    state.isp = isp;
                    state.opcount = opcount;
                    table[opcode]!(state);
                    pc = state.pc;
                    isp = state.isp;
                    opcount = state.opcount;
                    intLocals = state.intLocals;
                    break;
                }
                case ScriptOpcode.MOVECOORD: {
                    const coord = (intStack[isp - 4] ?? 0) | 0;
                    if (coord >= 0 && coord <= 2147483647) {
                        const dx = (intStack[isp - 3] ?? 0) | 0;
                        const dy = (intStack[isp - 2] ?? 0) | 0;
                        const dz = (intStack[isp - 1] ?? 0) | 0;
                        isp -= 3;
                        const level = ((coord >> 28) & 0x3) + dy;
                        const x = ((coord >> 14) & 0x3fff) + dx;
                        const z = (coord & 0x3fff) + dz;
                        intStack[isp - 1] = ((z & 0x3fff) | ((x & 0x3fff) << 14) | ((level & 0x3) << 28)) | 0;
                        break;
                    }
                    state.pc = pc;
                    state.isp = isp;
                    state.opcount = opcount;
                    table[opcode]!(state);
                    pc = state.pc;
                    isp = state.isp;
                    opcount = state.opcount;
                    intLocals = state.intLocals;
                    break;
                }
                case ScriptOpcode.HUNTNEXT: {
                    if (state.playerIterator === EMPTY_PLAYER_ITERATOR || state.playerIterator === null) {
                        intStack[isp++] = 0;
                        break;
                    }
                    state.pc = pc;
                    state.isp = isp;
                    state.opcount = opcount;
                    table[opcode]!(state);
                    pc = state.pc;
                    isp = state.isp;
                    opcount = state.opcount;
                    intLocals = state.intLocals;
                    break;
                }
                case ScriptOpcode.GOSUB_WITH_PARAMS: {
                    if (state.fp < 50) {
                        const proc = ScriptProvider.get(intOperands[pc]);
                        if (proc) {
                            state.pc = pc;
                            state.isp = isp;
                            state.gosubFrame(proc);
                            script = state.script;
                            opcodes = script.opcodes;
                            intOperands = script.intOperands;
                            intLocals = state.intLocals;
                            pc = state.pc;
                            isp = state.isp;
                            break;
                        }
                    }
                    state.pc = pc;
                    state.isp = isp;
                    state.opcount = opcount;
                    table[opcode]!(state);
                    pc = state.pc;
                    isp = state.isp;
                    opcount = state.opcount;
                    intLocals = state.intLocals;
                    break;
                }
                case ScriptOpcode.RETURN:
                    if (state.fp === 0) {
                        state.pc = pc;
                        state.isp = isp;
                        state.opcount = opcount;
                        state.execution = ScriptState.FINISHED;
                    } else {
                        state.popFrame();
                        script = state.script;
                        opcodes = script.opcodes;
                        intOperands = script.intOperands;
                        intLocals = state.intLocals;
                        pc = state.pc;
                    }
                    break;
                default: {
                    state.pc = pc;
                    state.isp = isp;
                    state.opcount = opcount;
                    const handler = table[opcode];
                    if (!handler) {
                        throw new Error(`Unhandled command ${ScriptOpcodeNameMap.get(opcode) ?? opcode}`);
                    }
                    handler(state);
                    pc = state.pc;
                    isp = state.isp;
                    opcount = state.opcount;
                    intLocals = state.intLocals;
                    if (state.script !== script) {
                        script = state.script;
                        opcodes = script.opcodes;
                        intOperands = script.intOperands;
                    }
                    break;
                }
            }
        }
        state.pc = pc;
        state.isp = isp;
        state.opcount = opcount;
    }
}
