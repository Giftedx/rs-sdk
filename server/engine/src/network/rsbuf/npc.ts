import { CoordGrid } from './coord.js';

export class Npc {
    coord = CoordGrid.from(0, 0, 0);
    tele = false;
    jump = false;
    runDir = -1;
    walkDir = -1;
    active = false;
    masks = 0;
    faceEntity = -1;
    faceX = -1;
    faceZ = -1;
    orientationX = -1;
    orientationZ = -1;
    damageTaken = -1;
    damageType = -1;
    damageTaken2 = -1;
    damageType2 = -1;
    currentHitpoints = -1;
    baseHitpoints = -1;
    animId = -1;
    animDelay = -1;
    say: string | null = null;
    graphicId = -1;
    graphicHeight = -1;
    graphicDelay = -1;
    observers = 0;
    dirty = false;
    inZone = false;

    constructor(
        readonly nid: number,
        public ntype: number
    ) {}

    cleanup(): void {
        this.walkDir = -1;
        this.runDir = -1;
        this.jump = false;
        this.tele = false;
        this.masks = 0;
        this.faceX = -1;
        this.faceZ = -1;
        this.damageTaken = -1;
        this.damageType = -1;
        this.damageTaken2 = -1;
        this.damageType2 = -1;
        this.currentHitpoints = -1;
        this.baseHitpoints = -1;
        this.animId = -1;
        this.animDelay = -1;
        this.say = null;
        this.graphicId = -1;
        this.graphicHeight = -1;
        this.graphicDelay = -1;
    }
}

const OBSERVED_NPCS = new Set<number>();
const EMPTY_NIDS: number[] = [];
let OBSERVED_CACHE: number[] = EMPTY_NIDS;
let OBSERVED_DIRTY = false;
export const NPC_OBSERVERS = new Int32Array(16384);

export function incNpcObservers(npc: Npc): void {
    const prev = npc.observers++;
    NPC_OBSERVERS[npc.nid] = prev + 1;
    if (prev === 0) {
        OBSERVED_NPCS.add(npc.nid);
        OBSERVED_DIRTY = true;
    }
}

export function decNpcObservers(npc: Npc): void {
    if (npc.observers > 0) {
        const next = --npc.observers;
        NPC_OBSERVERS[npc.nid] = next;
        if (next === 0) {
            OBSERVED_NPCS.delete(npc.nid);
            OBSERVED_DIRTY = true;
        }
    }
}

export function clearObservedNpc(nid: number): void {
    if (OBSERVED_NPCS.delete(nid)) {
        OBSERVED_DIRTY = true;
    }
    if (nid >= 0 && nid < NPC_OBSERVERS.length) {
        NPC_OBSERVERS[nid] = 0;
    }
}

export function getObservedNpcIds(): number[] {
    if (OBSERVED_NPCS.size === 0) {
        OBSERVED_CACHE = EMPTY_NIDS;
        OBSERVED_DIRTY = false;
        return EMPTY_NIDS;
    }
    if (OBSERVED_DIRTY) {
        const ids = Array.from(OBSERVED_NPCS);
        if (ids.length > 1) {
            ids.sort((a, b) => a - b);
        }
        OBSERVED_CACHE = ids;
        OBSERVED_DIRTY = false;
    }
    return OBSERVED_CACHE;
}
