import ObjType from '#/cache/config/ObjType.js';
import { CoordGrid } from '#/engine/CoordGrid.js';
import { EntityLifeCycle } from '#/engine/entity/EntityLifeCycle.js';
import Entity from '#/engine/entity/Entity.js';
import Loc from '#/engine/entity/Loc.js';
import NonPathingEntity from '#/engine/entity/NonPathingEntity.js';
import Npc from '#/engine/entity/Npc.js';
import Obj from '#/engine/entity/Obj.js';
import PathingEntity from '#/engine/entity/PathingEntity.js';
import Player from '#/engine/entity/Player.js';
import World from '#/engine/World.js';
import ZoneEvent from '#/engine/zone/ZoneEvent.js';
import { ZoneEventType } from '#/engine/zone/ZoneEventType.js';
import ZoneMap from '#/engine/zone/ZoneMap.js';
import Packet from '#/io/Packet.js';
import ServerGameZoneMessageEncoder from '#/network/game/server/ServerGameZoneMessageEncoder.js';
import LocAddChange from '#/network/game/server/model/LocAddChange.js';
import LocAnim from '#/network/game/server/model/LocAnim.js';
import LocDel from '#/network/game/server/model/LocDel.js';
import LocMerge from '#/network/game/server/model/LocMerge.js';
import MapAnim from '#/network/game/server/model/MapAnim.js';
import MapProjAnim from '#/network/game/server/model/MapProjAnim.js';
import ObjAdd from '#/network/game/server/model/ObjAdd.js';
import ObjCount from '#/network/game/server/model/ObjCount.js';
import ObjDel from '#/network/game/server/model/ObjDel.js';
import ObjReveal from '#/network/game/server/model/ObjReveal.js';
import UpdateZoneFullFollows from '#/network/game/server/model/UpdateZoneFullFollows.js';
import UpdateZonePartialEnclosed from '#/network/game/server/model/UpdateZonePartialEnclosed.js';
import UpdateZonePartialFollows from '#/network/game/server/model/UpdateZonePartialFollows.js';
import ServerGameZoneMessage from '#/network/game/server/ServerGameZoneMessage.js';
import Environment from '#/util/Environment.js';
import LinkList from '#/datastruct/LinkList.js';
import ServerGameProtRepository from '#/network/game/server/ServerGameProtRepository.js';
import DoublyLinkList from '#/datastruct/DoublyLinkList.js';

const DONE: IteratorResult<never> = { value: undefined as never, done: true };
const EMPTY_EVENTS: ReadonlySet<ZoneEvent> = new Set();
const EMPTY_ITER: IterableIterator<never> = {
    next() {
        return DONE;
    },
    [Symbol.iterator]() {
        return this;
    }
} as unknown as IterableIterator<never>;

class ValidFilterIterator<T extends Entity> implements IterableIterator<T> {
    private readonly inner: IterableIterator<T>;

    constructor(inner: IterableIterator<T>) {
        this.inner = inner;
    }

    [Symbol.iterator](): IterableIterator<T> {
        return this;
    }

    next(): IteratorResult<T> {
        while (true) {
            const step = this.inner.next();
            if (step.done) {
                return DONE;
            }
            if (step.value.isValid()) {
                return step;
            }
        }
    }
}

class CoordFilterIterator<T extends Entity> implements IterableIterator<T> {
    private readonly inner: IterableIterator<T>;
    private readonly coord: number;
    private readonly safe: boolean;

    constructor(inner: IterableIterator<T>, coord: number, safe: boolean) {
        this.inner = inner;
        this.coord = coord;
        this.safe = safe;
    }

    [Symbol.iterator](): IterableIterator<T> {
        return this;
    }

    next(): IteratorResult<T> {
        while (true) {
            const step = this.inner.next();
            if (step.done) {
                return DONE;
            }
            const entity = step.value;
            if ((!this.safe || entity.isValid()) && CoordGrid.packZoneCoord(entity.x, entity.z) === this.coord) {
                return step;
            }
        }
    }
}

export default class Zone {
    private static readonly SIZE: number = 8 * 8;
    private static readonly LOCS: number = this.SIZE << 2;
    private static readonly OBJS: number = (this.SIZE << 1) + 1;

    readonly index: number; // packed coord
    readonly x: number;
    readonly z: number;
    readonly level: number;

    // zone entities (allocated lazily on first write to avoid ~150k idle collections at world init)
    private players: DoublyLinkList<Player> | null = null;
    private npcs: DoublyLinkList<Npc> | null = null;
    private locs: LinkList<Loc> | null = null;
    private objs: LinkList<Obj> | null = null;
    private playersCount: number = 0;
    private npcsCount: number = 0;
    private locsCount: number = 0;
    private objsCount: number = 0;
    private entityEvents: Map<NonPathingEntity, ZoneEvent[]> | null = null;

    // zone events
    private _events: Set<ZoneEvent> | null = null;
    private shared: Uint8Array | null = null;
    private baselineSaved: boolean = false;
    private baselineLocs: Loc[] | null = null;
    private baselineObjs: Array<{ obj: Obj; count: number }> | null = null;

    // Lazy accessor preserves direct `(zone as any).events` test hooks while keeping idle zones allocation-free.
    private get events(): Set<ZoneEvent> {
        return this._events ?? (this._events = new Set());
    }

    constructor(index: number) {
        this.index = index;
        this.x = index & 0x7ff;
        this.z = (index >> 11) & 0x7ff;
        this.level = index >> 22;
    }

    private markDirty(): void {
        if (this.baselineSaved || !World.gameMap?.trackDirtyZones) {
            return;
        }
        this.baselineSaved = true;
        this.baselineLocs = this.locs !== null ? Array.from(this.locs.all()) : [];
        this.baselineObjs = this.objs !== null ? Array.from(this.objs.all(), obj => ({ obj, count: obj.baseCount })) : [];
        World.gameMap.markZoneDirty(this);
    }

    restoreBaseline(): void {
        if (!this.baselineSaved) {
            this.reset();
            return;
        }
        if (this.locs !== null) {
            for (const loc of Array.from(this.locs.all())) {
                loc.unlink();
                loc.setLifeCycle(-1);
            }
        }
        const savedLocs = this.baselineLocs ?? [];
        if (savedLocs.length > 0) {
            const locs = this.locs ?? (this.locs = new LinkList());
            for (let i = 0; i < savedLocs.length; i++) {
                const loc = savedLocs[i];
                loc.revert();
                loc.isActive = true;
                loc.setLifeCycle(-1);
                loc.lastLifecycleTick = -1;
                locs.addTail(loc);
            }
        }
        this.locsCount = savedLocs.length;

        if (this.objs !== null) {
            for (const obj of Array.from(this.objs.all())) {
                obj.unlink();
                obj.setLifeCycle(-1);
            }
        }
        const savedObjs = this.baselineObjs ?? [];
        if (savedObjs.length > 0) {
            const objs = this.objs ?? (this.objs = new LinkList());
            for (let i = 0; i < savedObjs.length; i++) {
                const { obj, count } = savedObjs[i];
                obj.count = count;
                obj.isActive = true;
                obj.receiver64 = Obj.NO_RECEIVER;
                obj.reveal = -1;
                obj.lastChange = -1;
                obj.setLifeCycle(-1);
                obj.lastLifecycleTick = -1;
                objs.addTail(obj);
            }
        }
        this.objsCount = savedObjs.length;

        this.reset();
        this.baselineSaved = false;
        this.baselineLocs = null;
        this.baselineObjs = null;
    }

    get totalPlayers(): number {
        return this.playersCount;
    }

    get totalNpcs(): number {
        return this.npcsCount;
    }

    get totalLocs(): number {
        return this.locsCount;
    }

    get totalObjs(): number {
        return this.objsCount;
    }

    // rs-sdk: read-only view of this tick's zone events for the world feed (web/worldfeed.ts).
    get queuedEvents(): ReadonlySet<ZoneEvent> {
        return this._events ?? EMPTY_EVENTS;
    }

    enter(entity: PathingEntity): void {
        if (entity instanceof Player) {
            (this.players ?? (this.players = new DoublyLinkList())).addTail(entity);
            this.playersCount++;
            World.gameMap.getZoneGrid(this.level).flag(this.x, this.z);
        } else if (entity instanceof Npc) {
            (this.npcs ?? (this.npcs = new DoublyLinkList())).addTail(entity);
            this.npcsCount++;
        }
    }

    forEachNpc(cb: (npc: Npc) => void): void {
        if (this.npcsCount === 0 || this.npcs === null) {
            return;
        }
        this.npcs.forEach(cb);
    }

    getNpcList(): DoublyLinkList<Npc> {
        return this.npcs ?? (this.npcs = new DoublyLinkList());
    }

    leave(entity: PathingEntity): void {
        entity.unlink2();
        if (entity instanceof Player) {
            this.playersCount--;
            if (this.playersCount === 0) {
                World.gameMap.getZoneGrid(this.level).unflag(this.x, this.z);
            }
        } else if (entity instanceof Npc) {
            this.npcsCount--;
        }
    }

    computeShared(): void {
        if (this._events === null || this._events.size === 0) {
            return;
        }

        const buf: Packet = Packet.alloc(1);
        for (const event of this._events) {
            if (event.type !== ZoneEventType.ENCLOSED) {
                continue;
            }
            // console.log(event.message);
            const encoder: ServerGameZoneMessageEncoder<ServerGameZoneMessage> | undefined = ServerGameProtRepository.getZoneEncoder(event.message);
            if (typeof encoder === 'undefined') {
                continue;
            }
            encoder.enclose(buf, event.message);
        }

        if (buf.pos === 0) {
            buf.release();
            return;
        }

        const shared: Uint8Array = new Uint8Array(buf.pos);
        buf.pos = 0;
        buf.gdata(shared, 0, shared.length);
        buf.release();
        this.shared = shared;
    }

    private updatedThisTick(obj: Obj, player: Player): boolean {
        if (this.entityEvents === null) {
            return false;
        }
        const events: ZoneEvent[] | undefined = this.entityEvents.get(obj);
        if (typeof events === 'undefined') {
            return false;
        }

        for (let index: number = 0; index < events.length; index++) {
            const event: ZoneEvent = events[index];

            if (event.message instanceof ObjDel) {
                return true;
            }

            if (event.message instanceof ObjAdd && (event.receiver64 === Obj.NO_RECEIVER || event.receiver64 === player.hash64)) {
                return true;
            }

            if (event.message instanceof ObjReveal && event.receiver64 !== player.hash64) {
                return true;
            }
        }

        return false;
    }

    /**
     * - Update the player client the current visibility of the seen zones.
     * - When UpdateZoneFullFollows is written, this completely resets the client zones to default.
     * - Default zones, meaning, no objs and the original locs.
     * - So we catch the client back up with everything that is "currently seen" in the zones.
     * - "currently seen zones" meaning all the visible objs and locs that should be visible to the client.
     * - This does not include any updates that were made to the zones "THIS TICK".
     */
    writeFullFollows(player: Player): void {
        const currentTick: number = World.currentTick;
        // full update necessary to clear client zone memory
        player.write(new UpdateZoneFullFollows(this.x, this.z, player.originX, player.originZ));
        for (const obj of this.getAllObjsUnsafe()) {
            if (this.updatedThisTick(obj, player) || (obj.receiver64 !== Obj.NO_RECEIVER && obj.receiver64 !== player.hash64)) {
                continue;
            }
            player.write(new UpdateZonePartialFollows(this.x, this.z, player.originX, player.originZ));
            if (obj.lifecycle === EntityLifeCycle.DESPAWN && obj.isActive) {
                player.write(new ObjAdd(CoordGrid.packZoneCoord(obj.x, obj.z), obj.type, obj.count));
            } else if (obj.lifecycle === EntityLifeCycle.RESPAWN && obj.isActive) {
                player.write(new ObjAdd(CoordGrid.packZoneCoord(obj.x, obj.z), obj.type, obj.count));
            }
        }
        for (const loc of this.getAllLocsUnsafe()) {
            if (loc.lastLifecycleTick === currentTick) {
                continue;
            }
            // Send dynamic locs to the client
            if (loc.lifecycle === EntityLifeCycle.DESPAWN && loc.isActive) {
                player.write(new LocAddChange(CoordGrid.packZoneCoord(loc.x, loc.z), loc.type, loc.shape, loc.angle));
            }
            // Inform the client that a static loc is not currently active
            else if (loc.lifecycle === EntityLifeCycle.RESPAWN && !loc.isActive) {
                player.write(new LocDel(CoordGrid.packZoneCoord(loc.x, loc.z), loc.shape, loc.angle));
            }
            // Send 'changed' static locs to the client
            else if (loc.lifecycle === EntityLifeCycle.RESPAWN && loc.isChanged()) {
                player.write(new LocAddChange(CoordGrid.packZoneCoord(loc.x, loc.z), loc.type, loc.shape, loc.angle));
            }
        }
    }

    /**
     * - Update the player client with any partial enclosed "shared" zone updates.
     * - Updates are only known by the server once per cycle.
     * - So for example, if UpdateZoneFullFollows is written, then we must update the client with these
     * updates after the client is set back to the original map then updated with the "currently seen zones".
     * - "currently seen zones" meaning all the visible objs and locs that should be visible to the client.
     */
    writePartialEncloses(player: Player): void {
        if (!this.shared) {
            return;
        }
        player.write(new UpdateZonePartialEnclosed(this.x, this.z, player.originX, player.originZ, this.shared));
    }

    /**
     * Same shit as above basically.
     */
    writePartialFollows(player: Player): void {
        if (this._events === null || this._events.size === 0) {
            return;
        }
        player.write(new UpdateZonePartialFollows(this.x, this.z, player.originX, player.originZ));
        for (const event of this._events) {
            if (event.type !== ZoneEventType.FOLLOWS) {
                continue;
            }
            if (event.receiver64 !== Obj.NO_RECEIVER && event.receiver64 !== player.hash64) {
                continue;
            }
            player.write(event.message);
        }
    }

    reset(): void {
        this.shared = null;
        if (this._events !== null) {
            this._events.clear();
        }
        if (this.entityEvents !== null) {
            this.entityEvents.clear();
        }
    }

    // ---- static locs/objs are added during world init ----

    addStaticLoc(loc: Loc): void {
        (this.locs ?? (this.locs = new LinkList())).addTail(loc);
        this.locsCount++;
        loc.isActive = true;
    }

    addStaticObj(obj: Obj): void {
        (this.objs ?? (this.objs = new LinkList())).addTail(obj);
        this.objsCount++;
        obj.isActive = true;
    }

    // ---- locs ----

    addLoc(loc: Loc): void {
        this.markDirty();
        const coord: number = CoordGrid.packZoneCoord(loc.x, loc.z);
        if (loc.lifecycle === EntityLifeCycle.DESPAWN) {
            (this.locs ?? (this.locs = new LinkList())).addTail(loc);
            this.locsCount++;
        }
        loc.revert();
        loc.isActive = true;
        this.queueEvent(loc, new ZoneEvent(ZoneEventType.ENCLOSED, -1n, new LocAddChange(coord, loc.type, loc.shape, loc.angle)));
    }

    changeLoc(loc: Loc) {
        this.markDirty();
        // If a loc is inactive, it should be set to active when we call a change
        loc.isActive = true;

        // Move the Loc to the end of the list
        loc.unlink();
        (this.locs ?? (this.locs = new LinkList())).addTail(loc);

        const coord: number = CoordGrid.packZoneCoord(loc.x, loc.z);
        this.queueEvent(loc, new ZoneEvent(ZoneEventType.ENCLOSED, -1n, new LocAddChange(coord, loc.type, loc.shape, loc.angle)));
    }

    removeLoc(loc: Loc): void {
        this.markDirty();
        const coord: number = CoordGrid.packZoneCoord(loc.x, loc.z);
        loc.unlink();

        // If it's a static loc, re-append it to the end of the list
        if (loc.lifecycle === EntityLifeCycle.RESPAWN) {
            (this.locs ?? (this.locs = new LinkList())).addTail(loc);
        } else {
            this.locsCount--;
        }

        this.clearQueuedEvents(loc);
        loc.isActive = false;

        this.queueEvent(loc, new ZoneEvent(ZoneEventType.ENCLOSED, -1n, new LocDel(coord, loc.shape, loc.angle)));
    }

    getLoc(x: number, z: number, type: number): Loc | null {
        for (const loc of this.getLocsSafe(CoordGrid.packZoneCoord(x, z))) {
            if (loc.type === type) {
                return loc;
            }
        }
        return null;
    }

    mergeLoc(loc: Loc, player: Player, startCycle: number, endCycle: number, south: number, east: number, north: number, west: number): void {
        this.markDirty();
        this.queueEvent(loc, new ZoneEvent(ZoneEventType.ENCLOSED, -1n, new LocMerge(loc.x, loc.z, loc.shape, loc.angle, loc.type, startCycle, endCycle, player.slot, east, south, west, north)));
    }

    animLoc(loc: Loc, seq: number): void {
        this.markDirty();
        this.queueEvent(loc, new ZoneEvent(ZoneEventType.ENCLOSED, -1n, new LocAnim(CoordGrid.packZoneCoord(loc.x, loc.z), loc.shape, loc.angle, seq)));
    }

    // ---- objs ----

    addObj(obj: Obj, receiver64: bigint): void {
        this.markDirty();
        const coord: number = CoordGrid.packZoneCoord(obj.x, obj.z);
        if (obj.lifecycle === EntityLifeCycle.DESPAWN) {
            if (this.totalObjs >= Zone.OBJS) {
                // Make room for the Obj in the zone if need
                // rs-sdk: the stack of the least value goes first, the oldest among equals ("lowest priced items being
                // replaced first", by the total value of the stack: Mod Ash in https://oldschool.runescape.wiki/w/Items)
                let least: Obj | null = null;
                let leastValue = 0;
                for (const obj2 of this.getAllObjsUnsafe()) {
                    if (obj2.lifecycle !== EntityLifeCycle.DESPAWN) {
                        continue;
                    }
                    const value = ObjType.get(obj2.type).cost * obj2.count;
                    if (!least || value < leastValue) {
                        least = obj2;
                        leastValue = value;
                    }
                }
                if (least) {
                    World.removeObj(least, 0);
                }
            }

            (this.objs ?? (this.objs = new LinkList())).addTail(obj);
            this.objsCount++;
        }

        obj.isActive = true;

        if (obj.lifecycle === EntityLifeCycle.RESPAWN || receiver64 === Obj.NO_RECEIVER) {
            this.queueEvent(obj, new ZoneEvent(ZoneEventType.ENCLOSED, receiver64, new ObjAdd(coord, obj.type, obj.count)));
        } else if (obj.lifecycle === EntityLifeCycle.DESPAWN) {
            this.queueEvent(obj, new ZoneEvent(ZoneEventType.FOLLOWS, receiver64, new ObjAdd(coord, obj.type, obj.count)));
        }
    }

    revealObj(obj: Obj): void {
        this.markDirty();
        const objType: ObjType = ObjType.get(obj.type);

        obj.lastChange = -1;

        // If the obj is not tradeable, or it's members in an f2p world, or it's already revealed, then skip
        if (!objType.tradeable || (objType.members && !Environment.node.members) || obj.reveal === -1) {
            obj.reveal = -1;
            return;
        }

        const initialReceiver = obj.receiver64;
        obj.receiver64 = Obj.NO_RECEIVER;
        obj.reveal = -1;
        obj.lastChange = -1;

        const coord: number = CoordGrid.packZoneCoord(obj.x, obj.z);

        this.queueEvent(obj, new ZoneEvent(ZoneEventType.ENCLOSED, initialReceiver, new ObjReveal(coord, obj.type, obj.count, World.getPlayerByHash64(initialReceiver)?.slot ?? 0)));
    }

    changeObj(obj: Obj, oldCount: number, newCount: number): void {
        this.markDirty();
        obj.count = newCount;
        obj.lastChange = World.currentTick;

        const coord: number = CoordGrid.packZoneCoord(obj.x, obj.z);

        this.queueEvent(obj, new ZoneEvent(ZoneEventType.FOLLOWS, obj.receiver64, new ObjCount(coord, obj.type, oldCount, newCount)));
    }

    removeObj(obj: Obj): void {
        this.markDirty();
        const coord: number = CoordGrid.packZoneCoord(obj.x, obj.z);
        if (obj.lifecycle === EntityLifeCycle.DESPAWN) {
            obj.unlink();
            this.objsCount--;
        }

        this.clearQueuedEvents(obj);
        obj.isActive = false;

        if (obj.lastLifecycleTick !== World.currentTick) {
            if (obj.lifecycle === EntityLifeCycle.RESPAWN || obj.receiver64 === Obj.NO_RECEIVER) {
                this.queueEvent(obj, new ZoneEvent(ZoneEventType.ENCLOSED, Obj.NO_RECEIVER, new ObjDel(coord, obj.type)));
            } else if (obj.lifecycle === EntityLifeCycle.DESPAWN) {
                this.queueEvent(obj, new ZoneEvent(ZoneEventType.FOLLOWS, obj.receiver64, new ObjDel(coord, obj.type)));
            }
        }
    }

    getObj(x: number, z: number, type: number, receiver64: bigint): Obj | null {
        for (const obj of this.getObjsSafe(CoordGrid.packZoneCoord(x, z))) {
            if ((obj.receiver64 === Obj.NO_RECEIVER || obj.receiver64 === receiver64) && obj.type === type) {
                return obj;
            }
        }
        return null;
    }

    getObjOfReceiver(x: number, z: number, type: number, receiver64: bigint): Obj | null {
        for (const obj of this.getObjsSafe(CoordGrid.packZoneCoord(x, z))) {
            if (obj.receiver64 === receiver64 && obj.type === type) {
                return obj;
            }
        }
        return null;
    }

    // ---- not tied to any entities ----

    animMap(x: number, z: number, spotanim: number, height: number, delay: number): void {
        this.markDirty();
        (this._events ?? (this._events = new Set())).add(new ZoneEvent(ZoneEventType.ENCLOSED, -1n, new MapAnim(CoordGrid.packZoneCoord(x, z), spotanim, height, delay)));
    }

    mapProjAnim(x: number, z: number, dstX: number, dstZ: number, target: number, spotanim: number, srcHeight: number, dstHeight: number, startDelay: number, endDelay: number, peak: number, arc: number): void {
        this.markDirty();
        (this._events ?? (this._events = new Set())).add(new ZoneEvent(ZoneEventType.ENCLOSED, -1n, new MapProjAnim(x, z, dstX, dstZ, target, spotanim, srcHeight, dstHeight, startDelay, endDelay, peak, arc)));
    }

    // ---- core functions ----

    /**
     * Generates players that are currently "visible" in this zone.
     * "visible" meaning they are active on the server and available to the client.
     */
    getAllPlayersSafe(reverse: boolean = false): IterableIterator<Player> {
        if (this.playersCount === 0 || this.players === null) {
            return EMPTY_ITER;
        }
        return new ValidFilterIterator(this.players.all(reverse));
    }

    /**
     * Generates npcs that are currently "visible" in this zone.
     * "visible" meaning they are active on the server and available to the client.
     */
    getAllNpcsSafe(reverse: boolean = false): IterableIterator<Npc> {
        if (this.npcsCount === 0 || this.npcs === null) {
            return EMPTY_ITER;
        }
        return new ValidFilterIterator(this.npcs.all(reverse));
    }

    /**
     * Generates all objs that are currently "visible" in this zone.
     * "visible" meaning they are active on the server and available to the client.
     */
    getAllObjsSafe(reverse: boolean = false): IterableIterator<Obj> {
        if (this.objsCount === 0 || this.objs === null) {
            return EMPTY_ITER;
        }
        return new ValidFilterIterator(this.objs.all(reverse));
    }

    /**
     * Generates objs that are currently "visible" in this zone on the specified coord (tile).
     * "visible" meaning they are active on the server and available to the client.
     */
    getObjsSafe(coord: number): IterableIterator<Obj> {
        if (this.objsCount === 0 || this.objs === null) {
            return EMPTY_ITER;
        }
        return new CoordFilterIterator(this.objs.all(), coord, true);
    }

    /**
     * Generates objs in this zone on the specified coord (tile).
     * Does not guarantee that the objs are currently "visible".
     * "visible" meaning they are active on the server and available to the client.
     */
    getObjsUnsafe(coord: number): IterableIterator<Obj> {
        if (this.objsCount === 0 || this.objs === null) {
            return EMPTY_ITER;
        }
        return new CoordFilterIterator(this.objs.all(), coord, false);
    }

    /**
     * Generates all objs in this zone.
     * Does not guarantee that the objs are currently "visible".
     * "visible" meaning they are active on the server and available to the client.
     */
    getAllObjsUnsafe(reverse: boolean = false): IterableIterator<Obj> {
        if (this.objsCount === 0 || this.objs === null) {
            return EMPTY_ITER;
        }
        return this.objs.all(reverse);
    }

    /**
     * Generates all locs that are currently "visible" in this zone.
     * "visible" meaning they are active on the server and available to the client.
     */
    getAllLocsSafe(reverse: boolean = false): IterableIterator<Loc> {
        if (this.locsCount === 0 || this.locs === null) {
            return EMPTY_ITER;
        }
        return new ValidFilterIterator(this.locs.all(reverse));
    }

    /**
     * Generates locs that are currently "visible" in this zone on the specified coord (tile).
     * "visible" meaning they are active on the server and available to the client.
     */
    getLocsSafe(coord: number): IterableIterator<Loc> {
        if (this.locsCount === 0 || this.locs === null) {
            return EMPTY_ITER;
        }
        return new CoordFilterIterator(this.locs.all(), coord, true);
    }

    /**
     * Generates locs in this zone on the specified coord (tile).
     * Does not guarantee that the locs are currently "visible".
     * "visible" meaning they are active on the server and available to the client.
     */
    getLocsUnsafe(coord: number): IterableIterator<Loc> {
        if (this.locsCount === 0 || this.locs === null) {
            return EMPTY_ITER;
        }
        return new CoordFilterIterator(this.locs.all(), coord, false);
    }

    /**
     * Generates all locs in this zone.
     * Does not guarantee that the locs are currently "visible".
     * "visible" meaning they are active on the server and available to the client.
     */
    getAllLocsUnsafe(reverse: boolean = false): IterableIterator<Loc> {
        if (this.locsCount === 0 || this.locs === null) {
            return EMPTY_ITER;
        }
        return this.locs.all(reverse);
    }

    /**
     * Generates all npcs in this zone.
     * Does not guarantee that the npcs are currently "visible".
     * "visible" meaning they are active on the server and available to the client.
     */
    getAllNpcsUnsafe(reverse: boolean = false): IterableIterator<Npc> {
        if (this.npcsCount === 0 || this.npcs === null) {
            return EMPTY_ITER;
        }
        return this.npcs.all(reverse);
    }

    /**
     * Generates all players in this zone.
     * Does not guarantee that the players are currently "visible".
     * "visible" meaning they are active on the server and available to the client.
     */
    getAllPlayersUnsafe(reverse: boolean = false): IterableIterator<Player> {
        if (this.playersCount === 0 || this.players === null) {
            return EMPTY_ITER;
        }
        return this.players.all(reverse);
    }

    /**
     * Queue a new zone event for a specified zone entity.
     */
    private queueEvent(entity: NonPathingEntity, event: ZoneEvent): void {
        (this._events ?? (this._events = new Set())).add(event);
        const map = this.entityEvents ?? (this.entityEvents = new Map());
        const exist: ZoneEvent[] | undefined = map.get(entity);
        if (typeof exist === 'undefined') {
            map.set(entity, [event]);
            return;
        }
        exist.push(event);
    }

    /**
     * Clear all the queued zone events for a specified zone entity.
     * This is important for example when objs are added into a zone than
     * what the zone can actually hold, then the cheapest objs are automatically dropped.
     * If an entity is dropped, and it had other queued events this game cycle, then
     * we should remove them, so they do not get sent out to the clients.
     */
    private clearQueuedEvents(entity: NonPathingEntity): void {
        if (this.entityEvents === null) {
            return;
        }
        const exist: ZoneEvent[] | undefined = this.entityEvents.get(entity);
        if (typeof exist !== 'undefined') {
            if (this._events !== null) {
                for (let index: number = 0; index < exist.length; index++) {
                    this._events.delete(exist[index]);
                }
            }
            this.entityEvents.delete(entity);
        }
    }
}
