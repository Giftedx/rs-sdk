// Lockstep sim (SIM_LOCKSTEP=1 only): SIM_SEED=<int> makes the world's randomness repeatable. app.ts imports this
// first, so Math.random is replaced before any module draws from it. The World reseeds Math.random and JavaRandom at
// the start of every cycle from (seed, ticks since the anchor login): the rolls of tick N after the measured account
// logged in are the same in every run with the same seed. SIM_SEED_ANCHOR (regex) names the login that starts the count.
// Adapted from TestingPurposes/rs-stun-toolkit simseed.ts (MIT); never active on a wall-clock engine.
const seedEnv = process.env.SIM_LOCKSTEP === '1' ? process.env.SIM_SEED : undefined;
export const simSeed: number | null = seedEnv !== undefined && seedEnv !== '' ? (Number(seedEnv) >>> 0 || 1) : null;
export const simSeedAnchor = new RegExp(process.env.SIM_SEED_ANCHOR ?? '.', 'i');
// Packed PRNG state: [0] = mulberry32 state `a`, [1] = total Math.random draws.
// Shared Uint32Array lets hot loops (World.processNpcs) inline mulberry32 without closure or ESM live-binding writes.
export const simRandState = new Uint32Array([simSeed ?? 1, 0]);
const mix = (x: number, y: number) => {
    let h = Math.imul(x ^ 0x9e3779b9, 0x85ebca6b) ^ y;
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return (h ^ (h >>> 16)) >>> 0;
};
/** Reseed Math.random for tick `n` since the anchor login; returns a 31-bit seed for JavaRandom. */
export function simReseed(n: number): number {
    simRandState[0] = mix(simSeed!, n) || 1;
    return mix(simSeed! ^ 0x5bd1e995, n) & 0x7fffffff;
}
/** Math.random draws so far; the per-tick trace prints the difference. */
export function getSimRandDraws(): number {
    return simRandState[1];
}
export let simMathRandom: (() => number) | null = null;
if (simSeed !== null) {
    // mulberry32
    simMathRandom = () => {
        simRandState[1] = (simRandState[1] + 1) >>> 0;
        const a = (simRandState[0] + 0x6d2b79f5) >>> 0;
        simRandState[0] = a;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    Math.random = simMathRandom;
    console.log(`[sim] SIM_SEED=${simSeed}: world randomness reseeded every tick (anchor ${simSeedAnchor})`);
}

// SIM_ACTION_FILE: one line for each message a client sends and one for each tick in which a player holds a
// target, with the state that decides if the engine runs the action (delayed, modal, protect, reach). A bot sees
// only that its action had no effect; this file shows what the engine did with it.
import fs from 'fs';
const actionFile = process.env.SIM_ACTION_FILE;
const actionLines: string[] = [];
const keepOpen = process.env.SIM_LOCKSTEP === '1';
let actionFd: number | undefined;
export const simActionOn = !!actionFile;
export function simAction(line: string): void {
    if (!actionFile) return;
    actionLines.push(line);
    if (actionLines.length >= 20) simActionFlush();
}
export function simActionFlush(): void {
    if (!actionFile || !actionLines.length) return;
    // Keep every tick's flush visible to the trace reader without reopening the file each tick.
    if (keepOpen) actionFd ??= fs.openSync(actionFile, 'a');
    fs.appendFileSync(actionFd ?? actionFile, actionLines.join('\n') + '\n');
    actionLines.length = 0;
}
if (keepOpen && actionFile) {
    process.once('exit', () => {
        try {
            simActionFlush();
        } finally {
            if (actionFd !== undefined) fs.closeSync(actionFd);
        }
    });
}

// The trace reads a stable snapshot in slot order. No callback here can add or remove an NPC.
export function simNpcHash(active: readonly { x: number; z: number; level: number; nid: number }[]): number {
    let hash = 0;
    for (let i = 0; i < active.length; i++) {
        const n = active[i]!;
        hash = (Math.imul(hash ^ ((n.x << 16) | (n.z << 2) | n.level), 0x85ebca6b) + n.nid) >>> 0;
    }
    return hash;
}

// SoA-direct trace hash: reads packed pos ((z & 0x3fff) | ((x & 0x3fff) << 14) | ((level & 3) << 28))
// from World.soa for promoted NPCs without touching Npc heap objects; bit-identical to simNpcHash.
export function simNpcHashSoa(
    active: readonly { x: number; z: number; level: number; nid: number }[],
    activeIds: Int32Array,
    soa: Int32Array
): number {
    let hash = 0;
    const len = active.length;
    for (let i = 0; i < len; i++) {
        const nid = activeIds[i]!;
        const o = nid << 3;
        let tile: number;
        if (soa[o] !== 0) {
            const pos = soa[o + 1]!;
            tile = ((pos << 2) & 0x3fffffff) | (pos >>> 28);
        } else {
            const n = active[i]!;
            tile = (n.x << 16) | (n.z << 2) | n.level;
        }
        hash = (Math.imul(hash ^ tile, 0x85ebca6b) + nid) >>> 0;
    }
    return hash;
}
