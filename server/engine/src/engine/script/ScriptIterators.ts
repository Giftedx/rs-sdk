import LocType from '#/cache/config/LocType.js';
import NpcType from '#/cache/config/NpcType.js';
import ObjType from '#/cache/config/ObjType.js';
import { CoordGrid } from '#/engine/CoordGrid.js';
import Entity from '#/engine/entity/Entity.js';
import { HuntModeType } from '#/engine/entity/hunt/HuntModeType.js';
import { HuntVis } from '#/engine/entity/hunt/HuntVis.js';
import Loc from '#/engine/entity/Loc.js';
import Npc from '#/engine/entity/Npc.js';
import { NpcIteratorType } from '#/engine/entity/NpcIteratorType.js';
import Obj from '#/engine/entity/Obj.js';
import type Player from '#/engine/entity/Player.js';
import { isLineOfSight, isLineOfWalk } from '#/engine/GameMap.js';
import World from '#/engine/World.js';
import type DoublyLinkable from '#/datastruct/DoublyLinkable.js';
import type Zone from '#/engine/zone/Zone.js';

const DONE: IteratorResult<never> = { value: undefined as never, done: true };

abstract class ZoneScanIterator<T extends Entity> implements IterableIterator<T> {
    protected readonly tick: number;
    protected readonly level: number;
    protected readonly centerX: number;
    protected readonly centerZ: number;
    protected readonly radius: number;
    protected readonly minX: number;
    protected readonly maxX: number;
    protected readonly minZ: number;
    protected readonly maxZ: number;

    private xCur: number = 0;
    private zCur: number = 0;
    private zoneIter: IterableIterator<T> | null = null;
    private initialized: boolean = false;
    private done: boolean = false;

    protected constructor(tick: number, level: number, x: number, z: number, distance: number, singleZone: boolean = false) {
        this.tick = tick;
        this.level = level;
        this.centerX = CoordGrid.zone(x);
        this.centerZ = CoordGrid.zone(z);
        this.radius = singleZone ? 0 : (1 + distance / 8) | 0;
        this.maxX = singleZone ? this.centerX : this.centerX + this.radius;
        this.minX = singleZone ? this.centerX : this.centerX - this.radius;
        this.maxZ = singleZone ? this.centerZ : this.centerZ + this.radius;
        this.minZ = singleZone ? this.centerZ : this.centerZ - this.radius;
    }

    protected abstract get tickError(): string;

    protected canScan(): boolean {
        return true;
    }

    protected abstract getZoneIter(zone: Zone): IterableIterator<T> | null;

    protected abstract accept(entity: T): boolean;

    [Symbol.iterator](): IterableIterator<T> {
        return this;
    }

    next(): IteratorResult<T> {
        if (this.done) {
            return DONE;
        }
        if (!this.initialized) {
            this.initialized = true;
            if (!this.canScan()) {
                this.done = true;
                return DONE;
            }
            this.xCur = this.maxX;
            this.zCur = this.maxZ;
        }

        while (true) {
            while (this.zoneIter === null) {
                if (this.zCur < this.minZ) {
                    this.xCur--;
                    this.zCur = this.maxZ;
                }
                if (this.xCur < this.minX) {
                    this.done = true;
                    return DONE;
                }
                const zone = World.gameMap.getZoneIfPresent(this.xCur << 3, this.zCur << 3, this.level);
                this.zCur--;
                if (!zone) {
                    continue;
                }
                const iter = this.getZoneIter(zone);
                if (iter !== null) {
                    this.zoneIter = iter;
                }
            }

            const step = this.zoneIter.next();
            if (step.done) {
                this.zoneIter = null;
                continue;
            }
            if (World.currentTick > this.tick) {
                throw new Error(this.tickError);
            }
            if (this.accept(step.value)) {
                return step;
            }
        }
    }
}

export class HuntIterator extends ZoneScanIterator<Entity> {
    // a radius of 1 will loop 9 zones
    // a radius of 2 will loop 25 zones
    // a radius of 3 will loop 49 zones
    private readonly x: number;
    private readonly z: number;
    private readonly distance: number;
    private readonly checkVis: HuntVis;
    private readonly checkType: number;
    private readonly checkCategory: number;
    private readonly type: HuntModeType;

    constructor(tick: number, level: number, x: number, z: number, distance: number, checkVis: HuntVis, checkType: number, checkCategory: number, type: HuntModeType) {
        super(tick, level, x, z, distance);
        this.x = x;
        this.z = z;
        this.distance = distance;
        this.checkVis = checkVis;
        this.checkType = checkType;
        this.checkCategory = checkCategory;
        this.type = type;
    }

    protected get tickError(): string {
        return '[HuntIterator] tried to use an old iterator. Create a new iterator instead.';
    }

    protected override canScan(): boolean {
        if (this.type === HuntModeType.PLAYER) {
            return World.hasPlayerNear(this.level, this.x, this.z, this.distance);
        }
        return this.type === HuntModeType.NPC || this.type === HuntModeType.OBJ || this.type === HuntModeType.SCENERY;
    }

    protected getZoneIter(zone: Zone): IterableIterator<Entity> | null {
        if (this.type === HuntModeType.PLAYER) {
            return zone.totalPlayers > 0 ? zone.getAllPlayersSafe(true) : null;
        }
        if (this.type === HuntModeType.NPC) {
            return zone.totalNpcs > 0 ? zone.getAllNpcsSafe(true) : null;
        }
        if (this.type === HuntModeType.OBJ) {
            return zone.totalObjs > 0 ? zone.getAllObjsSafe(true) : null;
        }
        if (this.type === HuntModeType.SCENERY) {
            return zone.totalLocs > 0 ? zone.getAllLocsSafe(true) : null;
        }
        return null;
    }

    protected accept(entity: Entity): boolean {
        if (this.type === HuntModeType.PLAYER) {
            if (Math.abs(this.x - entity.x) > this.distance || Math.abs(this.z - entity.z) > this.distance) {
                return false;
            }
            if (this.checkVis === HuntVis.LINEOFSIGHT && !isLineOfSight(this.level, entity.x, entity.z, this.x, this.z)) {
                return false;
            }
            if (this.checkVis === HuntVis.LINEOFWALK && !isLineOfWalk(this.level, entity.x, entity.z, this.x, this.z)) {
                return false;
            }
            return true;
        }

        if (this.type === HuntModeType.NPC) {
            const npc = entity as Npc;
            World.syncNpcFromSoa(npc);
            if (this.checkType !== -1 && npc.type !== this.checkType) {
                return false;
            }
            if (this.checkCategory !== -1 && NpcType.get(npc.type).category !== this.checkCategory) {
                return false;
            }
        } else if (this.type === HuntModeType.OBJ) {
            const obj = entity as Obj;
            if (this.checkType !== -1 && obj.type !== this.checkType) {
                return false;
            }
            if (this.checkCategory !== -1 && ObjType.get(obj.type).category !== this.checkCategory) {
                return false;
            }
        } else if (this.type === HuntModeType.SCENERY) {
            const loc = entity as Loc;
            if (this.checkType !== -1 && loc.type !== this.checkType) {
                return false;
            }
            if (this.checkCategory !== -1 && LocType.get(loc.type).category !== this.checkCategory) {
                return false;
            }
        } else {
            return false;
        }

        if (Math.abs(this.x - entity.x) > this.distance || Math.abs(this.z - entity.z) > this.distance) {
            return false;
        }
        if (this.checkVis === HuntVis.LINEOFSIGHT && !isLineOfSight(this.level, this.x, this.z, entity.x, entity.z)) {
            return false;
        }
        if (this.checkVis === HuntVis.LINEOFWALK && !isLineOfWalk(this.level, this.x, this.z, entity.x, entity.z)) {
            return false;
        }
        return true;
    }
}

export class PlayerHuntAllCommandIterator extends ZoneScanIterator<Player> {
    private readonly x: number;
    private readonly z: number;
    private readonly distance: number;
    private readonly checkVis: HuntVis;

    constructor(tick: number, level: number, x: number, z: number, distance: number, checkVis: HuntVis) {
        super(tick, level, x, z, distance);
        this.x = x;
        this.z = z;
        this.distance = distance;
        this.checkVis = checkVis;
    }

    protected get tickError(): string {
        return '[HuntIterator] tried to use an old iterator. Create a new iterator instead.';
    }

    protected override canScan(): boolean {
        return World.hasPlayerNear(this.level, this.x, this.z, this.distance);
    }

    protected getZoneIter(zone: Zone): IterableIterator<Player> | null {
        return zone.totalPlayers > 0 ? zone.getAllPlayersSafe(true) : null;
    }

    protected accept(player: Player): boolean {
        if (Math.abs(this.x - player.x) > this.distance || Math.abs(this.z - player.z) > this.distance) {
            return false;
        }
        if (this.checkVis === HuntVis.LINEOFSIGHT && !isLineOfSight(this.level, player.x, player.z, this.x, this.z)) {
            return false;
        }
        if (this.checkVis === HuntVis.LINEOFWALK && !isLineOfWalk(this.level, player.x, player.z, this.x, this.z)) {
            return false;
        }
        return true;
    }
}

abstract class ZoneNpcScanIterator implements IterableIterator<Npc> {
    protected readonly tick: number;
    protected readonly level: number;
    protected readonly minX: number;
    protected readonly maxX: number;
    protected readonly minZ: number;
    protected readonly maxZ: number;

    private xCur: number = 0;
    private zCur: number = 0;
    private sentinel: DoublyLinkable | null = null;
    private nextNode: DoublyLinkable | null = null;
    private initialized: boolean = false;
    private done: boolean = false;

    protected constructor(tick: number, level: number, x: number, z: number, distance: number, singleZone: boolean = false) {
        this.tick = tick;
        this.level = level;
        const centerX = CoordGrid.zone(x);
        const centerZ = CoordGrid.zone(z);
        const radius = singleZone ? 0 : (1 + distance / 8) | 0;
        this.maxX = singleZone ? centerX : centerX + radius;
        this.minX = singleZone ? centerX : centerX - radius;
        this.maxZ = singleZone ? centerZ : centerZ + radius;
        this.minZ = singleZone ? centerZ : centerZ - radius;
    }

    protected abstract get tickError(): string;

    protected canScan(): boolean {
        return true;
    }

    protected abstract accept(npc: Npc): boolean;

    [Symbol.iterator](): IterableIterator<Npc> {
        return this;
    }

    next(): IteratorResult<Npc> {
        if (this.done) {
            return DONE;
        }
        if (!this.initialized) {
            this.initialized = true;
            if (!this.canScan()) {
                this.done = true;
                return DONE;
            }
            this.xCur = this.maxX;
            this.zCur = this.maxZ;
        }

        while (true) {
            while (this.nextNode === null || this.nextNode === this.sentinel) {
                if (this.zCur < this.minZ) {
                    this.xCur--;
                    this.zCur = this.maxZ;
                }
                if (this.xCur < this.minX) {
                    this.done = true;
                    return DONE;
                }
                const zone = World.gameMap.getZoneIfPresent(this.xCur << 3, this.zCur << 3, this.level);
                this.zCur--;
                if (!zone || zone.totalNpcs === 0) {
                    continue;
                }
                const list = zone.getNpcList();
                const sentinel = list.getSentinel();
                const tail = sentinel.prev2;
                if (tail !== null && tail !== sentinel) {
                    this.sentinel = sentinel;
                    this.nextNode = tail;
                }
            }

            const npc = this.nextNode as Npc;
            this.nextNode = npc.prev2;
            if (!npc.isValid()) {
                continue;
            }
            if (World.currentTick > this.tick) {
                throw new Error(this.tickError);
            }
            World.syncNpcFromSoa(npc);
            if (this.accept(npc)) {
                return { value: npc, done: false };
            }
        }
    }
}

/**
 * This iterator powers the `npc_huntall` RuneScript command.
 */
export class NpcHuntAllCommandIterator extends ZoneNpcScanIterator {
    // a radius of 1 will loop 9 zones
    // a radius of 2 will loop 25 zones
    // a radius of 3 will loop 49 zones
    private readonly x: number;
    private readonly z: number;
    private readonly distance: number;
    private readonly checkVis: HuntVis;

    constructor(tick: number, level: number, x: number, z: number, distance: number, checkVis: HuntVis) {
        super(tick, level, x, z, distance);
        this.x = x;
        this.z = z;
        this.distance = distance;
        this.checkVis = checkVis;
    }

    protected get tickError(): string {
        return '[HuntIterator] tried to use an old iterator. Create a new iterator instead.';
    }

    protected accept(npc: Npc): boolean {
        const npcType: NpcType = NpcType.get(npc.type);
        if (!npcType.op || !npcType.op[1]) {
            return false;
        }
        if (Math.abs(this.x - npc.x) > this.distance || Math.abs(this.z - npc.z) > this.distance) {
            return false;
        }
        if (this.checkVis === HuntVis.LINEOFSIGHT && !isLineOfSight(this.level, this.x, this.z, npc.x, npc.z)) {
            return false;
        }
        if (this.checkVis === HuntVis.LINEOFWALK && !isLineOfWalk(this.level, this.x, this.z, npc.x, npc.z)) {
            return false;
        }
        return true;
    }
}

export class NpcIterator extends ZoneNpcScanIterator {
    private readonly x: number;
    private readonly z: number;
    private readonly distance: number;
    private readonly checkVis: HuntVis;
    private readonly type: NpcIteratorType;
    private readonly npcType?: NpcType;

    constructor(tick: number, level: number, x: number, z: number, distance: number, checkVis: HuntVis, type: NpcIteratorType, npcType?: NpcType) {
        super(tick, level, x, z, distance, type === NpcIteratorType.ZONE);
        this.x = x;
        this.z = z;
        this.distance = distance;
        this.checkVis = checkVis;
        this.type = type;
        this.npcType = npcType;
    }

    protected get tickError(): string {
        return '[NpcIterator] tried to use an old iterator. Create a new iterator instead.';
    }

    protected override canScan(): boolean {
        return this.type === NpcIteratorType.ZONE || this.type === NpcIteratorType.DISTANCE;
    }

    protected accept(npc: Npc): boolean {
        if (this.type === NpcIteratorType.ZONE) {
            return true;
        }
        if (Math.abs(this.x - npc.x) > this.distance || Math.abs(this.z - npc.z) > this.distance) {
            return false;
        }
        if (this.checkVis === HuntVis.LINEOFSIGHT && !isLineOfSight(this.level, this.x, this.z, npc.x, npc.z)) {
            return false;
        }
        if (this.checkVis === HuntVis.LINEOFWALK && !isLineOfWalk(this.level, this.x, this.z, npc.x, npc.z)) {
            return false;
        }
        if (this.npcType && NpcType.get(npc.type) !== this.npcType) {
            return false;
        }
        return true;
    }
}

abstract class SingleZoneIterator<T extends Entity> implements IterableIterator<T> {
    protected readonly tick: number;
    protected readonly level: number;
    protected readonly x: number;
    protected readonly z: number;
    private zoneIter: IterableIterator<T> | null = null;
    private done: boolean = false;

    protected constructor(tick: number, level: number, x: number, z: number) {
        this.tick = tick;
        this.level = level;
        this.x = x;
        this.z = z;
    }

    protected abstract get tickError(): string;

    protected abstract getZoneIter(zone: Zone): IterableIterator<T> | null;

    [Symbol.iterator](): IterableIterator<T> {
        return this;
    }

    next(): IteratorResult<T> {
        if (this.done) {
            return DONE;
        }
        if (this.zoneIter === null) {
            const zone = World.gameMap.getZoneIfPresent(this.x, this.z, this.level);
            if (!zone) {
                this.done = true;
                return DONE;
            }
            const iter = this.getZoneIter(zone);
            if (!iter) {
                this.done = true;
                return DONE;
            }
            this.zoneIter = iter;
        }
        const step = this.zoneIter.next();
        if (step.done) {
            this.done = true;
            return DONE;
        }
        if (World.currentTick > this.tick) {
            throw new Error(this.tickError);
        }
        return step;
    }
}

export class LocIterator extends SingleZoneIterator<Loc> {
    constructor(tick: number, level: number, x: number, z: number) {
        super(tick, level, x, z);
    }

    protected get tickError(): string {
        return '[LocIterator] tried to use an old iterator. Create a new iterator instead.';
    }

    protected getZoneIter(zone: Zone): IterableIterator<Loc> | null {
        return zone.totalLocs > 0 ? zone.getAllLocsSafe(true) : null;
    }
}

export class ObjIterator extends SingleZoneIterator<Obj> {
    constructor(tick: number, level: number, x: number, z: number) {
        super(tick, level, x, z);
    }

    protected get tickError(): string {
        return '[ObjIterator] tried to use an old iterator. Create a new iterator instead.';
    }

    protected getZoneIter(zone: Zone): IterableIterator<Obj> | null {
        return zone.totalObjs > 0 ? zone.getAllObjsSafe(true) : null;
    }
}
