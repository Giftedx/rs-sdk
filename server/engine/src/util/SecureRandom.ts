import { randomFillSync } from 'node:crypto';

import { simMathRandom, simScriptRandom } from '#/simseed.js';

const POOL_SIZE = 4096;
const pool = new Uint32Array(POOL_SIZE);
let next = POOL_SIZE;

// Fork: null means the OS source. Only a lockstep practice engine with SIM_SEED starts with another source.
let source: (() => number) | null = simMathRandom;

/**
 * Drop-in for Math.random() backed by the OS CSPRNG: a double in [0, 1) with 53 random bits.
 * Players see many raw rolls, so a generator whose state can be solved from its output
 * (java.util.Random, Math.random) lets them predict drops. Pooled to keep it cheap per call.
 */
export function secureRandom(): number {
    if (source !== null) return source();
    if (next + 2 > POOL_SIZE) {
        randomFillSync(pool);
        next = 0;
    }
    const high = pool[next++] >>> 5; // 27 bits
    const low = pool[next++] >>> 6; // 26 bits
    return (high * 0x4000000 + low) / 0x20000000000000;
}

/**
 * Fork: the source of the content script rolls (random, randominc, stat_random). A seeded practice engine gives
 * them their own stream, so the number of NPC steps in a tick does not change the rolls. All other engines use
 * secureRandom().
 */
export const scriptRandom: () => number = simScriptRandom ?? secureRandom;

/** True while secureRandom() draws from the seeded practice stream. */
export function drawsFromSimSeed(): boolean {
    return source !== null && source === simMathRandom;
}

/** Tests and practice preloads only: replace the source of secureRandom(). Null returns to the source of this engine. */
export function setRandomSource(random: (() => number) | null): void {
    source = random ?? simMathRandom;
}
