import fs from 'fs';

import { unzipSync } from 'fflate';

import rsmod, { CollisionFlag, CollisionType, LocAngle, LocLayer, canTravelStep } from '#/engine/routefinder/index.js';

import LocType from '#/cache/config/LocType.js';
import NpcType from '#/cache/config/NpcType.js';
import ObjType from '#/cache/config/ObjType.js';
import { CoordGrid } from '#/engine/CoordGrid.js';
import { EntityLifeCycle } from '#/engine/entity/EntityLifeCycle.js';
import Loc from '#/engine/entity/Loc.js';
import Npc from '#/engine/entity/Npc.js';
import Obj from '#/engine/entity/Obj.js';
import World from '#/engine/World.js';
import Zone from '#/engine/zone/Zone.js';
import ZoneGrid from '#/engine/zone/ZoneGrid.js';
import ZoneMap from '#/engine/zone/ZoneMap.js';
import Packet from '#/io/Packet.js';
import Environment from '#/util/Environment.js';
import { printDebug, printFatalError, printWarning } from '#/util/Logger.js';

export type RouteCoordinates = { x: number; z: number };

export default class GameMap {
    private static readonly OPEN: number = 0x0;
    private static readonly BLOCK_MAP_SQUARE: number = 0x1;
    private static readonly LINK_BELOW: number = 0x2;
    private static readonly REMOVE_ROOFS: number = 0x4;
    private static readonly VISIBLE_BELOW: number = 0x8;
    private static readonly NOT_LOW_DETAIL: number = 0x10;

    private static readonly Y: number = 4;
    private static readonly X: number = 64;
    private static readonly Z: number = 64;

    private static readonly MAPSQUARE: number = GameMap.X * GameMap.Y * GameMap.Z;

    private readonly members: boolean;
    private readonly zonemap: ZoneMap;
    private readonly multimap: Set<number>;
    private readonly freemap: Set<number>;

    constructor(members: boolean) {
        this.members = members;
        this.zonemap = new ZoneMap();
        this.multimap = new Set();
        this.freemap = new Set();
    }

    private static cachedMultiCsv: string[] | null = null;
    private static cachedFreeCsv: string[] | null = null;
    private static cachedMapZip: { entries: Record<string, Uint8Array>; maps: Array<[number, number]> } | null = null;

    trackDirtyZones: boolean = false;
    private readonly dirtyZones: Set<Zone> = new Set();
    private staticNpcTemplates: Array<{ level: number; x: number; z: number; size: number; id: number; blockwalk: number }> | null = null;

    markZoneDirty(zone: Zone): void {
        if (this.trackDirtyZones) {
            this.dirtyZones.add(zone);
        }
    }

    init(): void {
        if (!fs.existsSync(`${Environment.build.srcDir}/maps`)) {
            return;
        }

        printDebug('Loading game map');

        const warmCache = Boolean(process.env.PRACTICE_SAVE_PORT);
        if (warmCache) {
            this.staticNpcTemplates = [];
        }
        const multiPath = `${Environment.build.srcDir}/maps/multiway.csv`;
        if (GameMap.cachedMultiCsv !== null) {
            this.loadCsvMap(this.multimap, GameMap.cachedMultiCsv);
        } else if (fs.existsSync(multiPath)) {
            const lines = fs.readFileSync(multiPath, 'ascii').split(/\r?\n/);
            if (warmCache) GameMap.cachedMultiCsv = lines;
            this.loadCsvMap(this.multimap, lines);
        }

        const freePath = `${Environment.build.srcDir}/maps/free2play.csv`;
        if (GameMap.cachedFreeCsv !== null) {
            this.loadCsvMap(this.freemap, GameMap.cachedFreeCsv);
        } else if (fs.existsSync(freePath)) {
            const lines = fs.readFileSync(freePath, 'ascii').split(/\r?\n/);
            if (warmCache) GameMap.cachedFreeCsv = lines;
            this.loadCsvMap(this.freemap, lines);
        }

        const lands: Int8Array = new Int8Array(GameMap.MAPSQUARE);
        const mapsquareZones: Uint32Array[] = new Array(256);
        const emptyBytes = new Uint8Array(0);
        const zipPath = 'data/pack/.cache/maps-server.zip';
        if (GameMap.cachedMapZip !== null || fs.existsSync(zipPath)) {
            let mapZip = GameMap.cachedMapZip;
            if (!mapZip) {
                const entries = unzipSync(fs.readFileSync(zipPath));
                const maps: Array<[number, number]> = [];
                for (const name of Object.keys(entries)) {
                    if (name[0] !== 'm') continue;
                    const sep = name.indexOf('_');
                    maps.push([Number(name.slice(1, sep)), Number(name.slice(sep + 1))]);
                }
                mapZip = { entries, maps };
                if (warmCache) GameMap.cachedMapZip = mapZip;
            }
            const { entries: mapEntries, maps } = mapZip;
            for (let index: number = 0; index < maps.length; index++) {
                const [mx, mz] = maps[index];
                const mapsquareX: number = mx << 6;
                const mapsquareZ: number = mz << 6;

                this.loadNpcs(mapEntries[`n${mx}_${mz}`] ?? emptyBytes, mapsquareX, mapsquareZ);
                this.loadObjs(mapEntries[`o${mx}_${mz}`] ?? emptyBytes, mapsquareX, mapsquareZ);
                // collision
                lands.fill(0);
                this.loadGround(lands, mapEntries[`m${mx}_${mz}`], mapsquareX, mapsquareZ, mapsquareZones);
                this.loadLocations(lands, mapEntries[`l${mx}_${mz}`], mapsquareX, mapsquareZ, mapsquareZones);
            }
        } else {
            const path: string = 'data/pack/server/maps/';
            const maps: string[] = fs.readdirSync(path).filter(x => x[0] === 'm');
            for (let index: number = 0; index < maps.length; index++) {
                const [mx, mz] = maps[index].substring(1).split('_').map(Number);
                const mapsquareX: number = mx << 6;
                const mapsquareZ: number = mz << 6;

                this.loadNpcs(Packet.load(`${path}n${mx}_${mz}`).data, mapsquareX, mapsquareZ);
                this.loadObjs(Packet.load(`${path}o${mx}_${mz}`).data, mapsquareX, mapsquareZ);
                // collision
                lands.fill(0);
                this.loadGround(lands, Packet.load(`${path}m${mx}_${mz}`).data, mapsquareX, mapsquareZ, mapsquareZones);
                this.loadLocations(lands, Packet.load(`${path}l${mx}_${mz}`).data, mapsquareX, mapsquareZ, mapsquareZones);
            }
        }

        if (warmCache) {
            rsmod.collisionFlags.freezeBaseline();
            this.dirtyZones.clear();
            this.trackDirtyZones = true;
        }

        printDebug(`${World.getTotalNpcs()}/${Environment.runtime.maxNpcs} static NPCs added`);
    }

    fastReset(): boolean {
        const templates = this.staticNpcTemplates;
        if (!templates || !rsmod.collisionFlags.restoreBaseline()) {
            return false;
        }
        this.trackDirtyZones = false;
        try {
            World.clearNpcDirtyLists();
            for (const zone of this.dirtyZones) {
                zone.restoreBaseline();
            }
            this.dirtyZones.clear();
            for (let i = 0; i < templates.length; i++) {
                const t = templates[i];
                const npc: Npc = new Npc(t.level, t.x, t.z, t.size, t.size, EntityLifeCycle.RESPAWN, World.getNextNid(), t.id, t.blockwalk);
                World.addNpc(npc, -1);
            }
        } finally {
            this.trackDirtyZones = true;
        }
        return true;
    }

    isMulti(coord: number): boolean {
        const pos: CoordGrid = CoordGrid.unpackCoord(coord);
        return this.multimap.has(ZoneMap.zoneIndex(pos.x, pos.z, pos.level));
    }

    isFreeToPlay(x: number, z: number): boolean {
        return this.freemap.has(ZoneMap.zoneIndex(x, z, 0)); // level does not matter here.
    }

    getZone(x: number, z: number, level: number): Zone {
        return this.zonemap.zone(x, z, level);
    }

    getZoneIfPresent(x: number, z: number, level: number): Zone | undefined {
        return this.zonemap.zoneIfPresent(x, z, level);
    }

    getZoneIndex(zoneIndex: number): Zone {
        return this.zonemap.zoneByIndex(zoneIndex);
    }

    getZoneGrid(level: number): ZoneGrid {
        return this.zonemap.grid(level);
    }

    getTotalZones(): number {
        return this.zonemap.zoneCount();
    }

    getTotalLocs(): number {
        return this.zonemap.locCount();
    }

    getTotalObjs(): number {
        return this.zonemap.objCount();
    }

    private loadNpcs(data: Uint8Array, mapsquareX: number, mapsquareZ: number): void {
        const len = data.length;
        let pos = 0;
        const members = this.members;
        const geDisabled = !Environment.GE_ENABLED;
        const geTellerId = geDisabled ? NpcType.getId('grand_exchange_teller') : -1;
        const templates = this.staticNpcTemplates;
        while (pos < len) {
            const packed = (data[pos] << 8) | data[pos + 1];
            const z = packed & 0x3f;
            const x = (packed >> 6) & 0x3f;
            const level = (packed >> 12) & 0x3;
            const absoluteX: number = mapsquareX + x;
            const absoluteZ: number = mapsquareZ + z;
            const count: number = data[pos + 2];
            pos += 3;
            const f2pAllowed = members || this.isFreeToPlay(absoluteX, absoluteZ);
            for (let index: number = 0; index < count; index++) {
                const id: number = (data[pos] << 8) | data[pos + 1];
                pos += 2;
                if (!f2pAllowed) {
                    continue;
                }
                if (geDisabled && id === geTellerId) continue;
                const npcType: NpcType = NpcType.get(id);
                if (!npcType) {
                    printFatalError(`Invalid npc type ${id} in map m${mapsquareX >> 6}_${mapsquareZ >> 6}.jm2`);
                    continue;
                }
                if (members || !npcType.members) {
                    const size: number = npcType.size;
                    if (templates !== null) {
                        templates.push({ level, x: absoluteX, z: absoluteZ, size, id: npcType.id, blockwalk: npcType.blockwalk });
                    }
                    const npc: Npc = new Npc(level, absoluteX, absoluteZ, size, size, EntityLifeCycle.RESPAWN, World.getNextNid(), npcType.id, npcType.blockwalk);
                    World.addNpc(npc, -1);
                }
            }
        }
    }

    private loadObjs(data: Uint8Array, mapsquareX: number, mapsquareZ: number): void {
        const len = data.length;
        let pos = 0;
        const members = this.members;
        while (pos < len) {
            const packed = (data[pos] << 8) | data[pos + 1];
            const z = packed & 0x3f;
            const x = (packed >> 6) & 0x3f;
            const level = (packed >> 12) & 0x3;
            const absoluteX: number = mapsquareX + x;
            const absoluteZ: number = mapsquareZ + z;
            const count: number = data[pos + 2];
            pos += 3;
            const f2pAllowed = members || this.isFreeToPlay(absoluteX, absoluteZ);
            for (let index: number = 0; index < count; index++) {
                const id: number = (data[pos] << 8) | data[pos + 1];
                const stack: number = data[pos + 2];
                pos += 3;
                if (!f2pAllowed) {
                    continue;
                }
                const objType: ObjType = ObjType.get(id);
                if (members || !objType.members) {
                    const obj: Obj = new Obj(level, absoluteX, absoluteZ, EntityLifeCycle.RESPAWN, objType.id, stack);
                    this.getZone(obj.x, obj.z, obj.level).addStaticObj(obj);
                }
            }
        }
    }

    private loadGround(lands: Int8Array, data: Uint8Array, mapsquareX: number, mapsquareZ: number, mapsquareZones: Uint32Array[]): void {
        let pos = 0;
        for (let idx = 0; idx < GameMap.MAPSQUARE; idx++) {
            while (true) {
                const opcode: number = data[pos++];
                if (opcode === 0) {
                    break;
                } else if (opcode === 1) {
                    pos++;
                    break;
                }

                if (opcode <= 49) {
                    pos++;
                } else if (opcode <= 81) {
                    lands[idx] = opcode - 49;
                }
            }
        }

        if (this.members) {
            const cf = rsmod.collisionFlags;
            for (let level: number = 0; level < GameMap.Y; level++) {
                const planeBase = level << 6;
                cf.allocateMapsquarePlane(mapsquareX, mapsquareZ, level, mapsquareZones, planeBase);
                const levelBase = level << 12;
                for (let x: number = 0; x < GameMap.X; x++) {
                    const xBase = levelBase | (x << 6);
                    const b1Base = 0x1000 | (x << 6);
                    const zx = x >> 3;
                    const lx = x & 7;
                    for (let z: number = 0; z < GameMap.Z; z++) {
                        const land: number = lands[xBase | z];
                        if ((land & (GameMap.REMOVE_ROOFS | GameMap.BLOCK_MAP_SQUARE)) === 0) {
                            continue;
                        }
                        const zoneSlot = zx | ((z >> 3) << 3);
                        const zone = mapsquareZones[planeBase | zoneSlot];
                        const tile = lx | ((z & 7) << 3);
                        if ((land & GameMap.REMOVE_ROOFS) !== GameMap.OPEN) {
                            zone[tile] = (zone[tile] | CollisionFlag.ROOF) >>> 0;
                        }
                        if ((land & GameMap.BLOCK_MAP_SQUARE) !== GameMap.BLOCK_MAP_SQUARE) {
                            continue;
                        }
                        const bridged: boolean = (lands[b1Base | z] & GameMap.LINK_BELOW) === GameMap.LINK_BELOW;
                        if (!bridged) {
                            zone[tile] = (zone[tile] | CollisionFlag.FLOOR) >>> 0;
                        } else if (level > 0) {
                            const belowZone = mapsquareZones[((level - 1) << 6) | zoneSlot];
                            belowZone[tile] = (belowZone[tile] | CollisionFlag.FLOOR) >>> 0;
                        }
                    }
                }
            }
            return;
        }

        for (let level: number = 0; level < GameMap.Y; level++) {
            for (let x: number = 0; x < GameMap.X; x++) {
                const absoluteX: number = x + mapsquareX;

                for (let z: number = 0; z < GameMap.Z; z++) {
                    const absoluteZ: number = z + mapsquareZ;

                    if (!this.isFreeToPlay(absoluteX, absoluteZ) && !this.bordersFreeToPlay(absoluteX, absoluteZ)) {
                        continue;
                    }

                    if (x % 7 === 0 && z % 7 === 0) {
                        // allocate per zone
                        rsmod.allocateIfAbsent(absoluteX, absoluteZ, level);
                    }

                    const land: number = lands[this.packCoord(x, z, level)];

                    if ((land & GameMap.REMOVE_ROOFS) !== GameMap.OPEN) {
                        changeRoofCollision(absoluteX, absoluteZ, level, true);
                    }

                    if ((land & GameMap.BLOCK_MAP_SQUARE) !== GameMap.BLOCK_MAP_SQUARE) {
                        continue;
                    }

                    const bridged: boolean = (level === 1 ? land & GameMap.LINK_BELOW : lands[this.packCoord(x, z, 1)] & GameMap.LINK_BELOW) === GameMap.LINK_BELOW;
                    const actualLevel: number = bridged ? level - 1 : level;
                    if (actualLevel < 0) {
                        continue;
                    }

                    changeLandCollision(absoluteX, absoluteZ, actualLevel, true);
                }
            }
        }
    }

    private loadLocations(lands: Int8Array, data: Uint8Array, mapsquareX: number, mapsquareZ: number, mapsquareZones: Uint32Array[]): void {
        let pos = 0;
        const members = this.members;
        const cf = rsmod.collisionFlags;
        const useStaticColl = members && !cf.isDirtyTracking();
        const geDisabled = !Environment.GE_ENABLED;
        const geBoothId = geDisabled ? LocType.getId('grand_exchange_booth') : -1;
        const bankTableId = geDisabled ? LocType.getId('banktable') : -1;

        let locId: number = -1;
        let b0 = data[pos];
        let locIdOffset: number = b0 < 0x80 ? data[pos++] : (((data[pos++] << 8) | data[pos++]) - 0x8000);
        while (locIdOffset !== 0) {
            locId += locIdOffset;
            const type: LocType = LocType.get(locId);
            const isGeBooth = geDisabled && locId === geBoothId;

            let coord: number = 0;
            b0 = data[pos];
            let coordOffset: number = b0 < 0x80 ? data[pos++] : (((data[pos++] << 8) | data[pos++]) - 0x8000);

            if (type && !type.blockwalk && !type.active && !isGeBooth) {
                while (coordOffset !== 0) {
                    pos++; // info
                    b0 = data[pos];
                    coordOffset = b0 < 0x80 ? data[pos++] : (((data[pos++] << 8) | data[pos++]) - 0x8000);
                }
            } else {
                const width: number = type ? type.width : 0;
                const length: number = type ? type.length : 0;
                const blockwalk = type ? type.blockwalk : false;
                const blockrange = type ? type.blockrange : false;
                const active = type ? type.active : 0;

                while (coordOffset !== 0) {
                    coord += coordOffset - 1;
                    const info: number = data[pos++];
                    b0 = data[pos];
                    coordOffset = b0 < 0x80 ? data[pos++] : (((data[pos++] << 8) | data[pos++]) - 0x8000);

                    const z = coord & 0x3f;
                    const x = (coord >> 6) & 0x3f;
                    const level = (coord >> 12) & 0x3;
                    const absoluteX: number = x + mapsquareX;
                    const absoluteZ: number = z + mapsquareZ;

                    if (!members && !this.isFreeToPlay(absoluteX, absoluteZ) && !this.bordersFreeToPlay(absoluteX, absoluteZ)) {
                        continue;
                    }

                    const bridged: boolean = (lands[(coord & 0xfff) | 0x1000] & GameMap.LINK_BELOW) === GameMap.LINK_BELOW;
                    const actualLevel: number = bridged ? level - 1 : level;
                    if (actualLevel < 0) {
                        continue;
                    }

                    if (!type) {
                        printFatalError(`Invalid loc type ${locId} in map m${mapsquareX >> 6}_${mapsquareZ >> 6}.jm2`);
                        continue;
                    }

                    const shape: number = info >> 2;
                    const angle: number = info & 0x3;

                    if (isGeBooth) {
                        // Restore the original bank table, including its collision, when GE
                        // is disabled. Changed static locs also update the client's packed map.
                        const zone = this.getZone(absoluteX, absoluteZ, actualLevel);
                        const loc = new Loc(actualLevel, absoluteX, absoluteZ, width, length, EntityLifeCycle.RESPAWN, locId, shape, angle);
                        zone.addStaticLoc(loc);
                        loc.change(bankTableId, shape, angle);
                        if (blockwalk) {
                            if (useStaticColl) {
                                cf.addLocStatic(mapsquareZones, mapsquareX, mapsquareZ, x, z, actualLevel, shape, angle, blockrange, length, width, active);
                            } else {
                                changeLocCollision(shape, angle, blockrange, length, width, active, absoluteX, absoluteZ, actualLevel, true);
                            }
                        }
                        continue;
                    }

                    if (blockwalk) {
                        if (useStaticColl) {
                            cf.addLocStatic(mapsquareZones, mapsquareX, mapsquareZ, x, z, actualLevel, shape, angle, blockrange, length, width, active);
                        } else {
                            changeLocCollision(shape, angle, blockrange, length, width, active, absoluteX, absoluteZ, actualLevel, true);
                        }
                    }

                    if (active) {
                        this.getZone(absoluteX, absoluteZ, actualLevel).addStaticLoc(new Loc(actualLevel, absoluteX, absoluteZ, width, length, EntityLifeCycle.RESPAWN, locId, shape, angle));
                    }
                }
            }
            b0 = data[pos];
            locIdOffset = b0 < 0x80 ? data[pos++] : (((data[pos++] << 8) | data[pos++]) - 0x8000);
        }
    }

    private loadCsvMap(map: Set<number>, csv: string[]): void {
        // easiest solution for the time being
        for (let index: number = 0; index < csv.length; index++) {
            const line: string = csv[index];
            if (line.startsWith('//') || !line.length) {
                continue;
            }
            const [y, mx, mz, lx, lz] = line.split('_').map(Number);
            if (lx % 8 !== 0 || lz % 8 !== 0) {
                printWarning('CSV map line is not aligned to a zone: ' + line);
            }
            map.add(ZoneMap.zoneIndex((mx << 6) + lx, (mz << 6) + lz, y));
        }
    }

    private packCoord(x: number, z: number, level: number): number {
        return (z & 0x3f) | ((x & 0x3f) << 6) | ((level & 0x3) << 12);
    }

    private unpackCoord(packed: number): CoordGrid {
        const z: number = packed & 0x3f;
        const x: number = (packed >> 6) & 0x3f;
        const level: number = (packed >> 12) & 0x3;
        return { x, z, level };
    }

    private bordersFreeToPlay(x: number, z: number): boolean {
        return this.isFreeToPlay(x + 1, z) || this.isFreeToPlay(x - 1, z) || this.isFreeToPlay(x, z + 1) || this.isFreeToPlay(x, z - 1);
    }
}

// ---- rsmod wasm exports.

/**
 * Change collision at a specified Position for lands/floors.
 * @param x The x pos.
 * @param z The z pos.
 * @param level The level pos.
 * @param add True if adding this collision. False if removing.
 */
export function changeLandCollision(x: number, z: number, level: number, add: boolean): void {
    rsmod.changeFloor(x, z, level, add);
}

/**
 * Change collision at a specified Position for locs.
 * @param shape The shape of the loc to change.
 * @param angle The angle of the loc to change.
 * @param blockrange If this loc blocks range.
 * @param length The length of this loc.
 * @param width The width of this loc.
 * @param active If this loc is active.
 * @param x The x pos.
 * @param z The z pos.
 * @param level The level pos.
 * @param add True if adding this collision. False if removing.
 */
export function changeLocCollision(shape: number, angle: number, blockrange: boolean, length: number, width: number, active: number, x: number, z: number, level: number, add: boolean): void {
    const locLayer: LocLayer = rsmod.locShapeLayer(shape);
    if (locLayer === LocLayer.WALL) {
        rsmod.changeWall(x, z, level, angle, shape, blockrange, add);
    } else if (locLayer === LocLayer.GROUND) {
        if (angle === LocAngle.NORTH || angle === LocAngle.SOUTH) {
            rsmod.changeLoc(x, z, level, length, width, blockrange, add);
        } else {
            rsmod.changeLoc(x, z, level, width, length, blockrange, add);
        }
    } else if (locLayer === LocLayer.GROUND_DECOR) {
        if (active === 1) {
            rsmod.changeFloor(x, z, level, add);
        }
    }
}
export function findNaivePath(level: number, srcX: number, srcZ: number, destX: number, destZ: number, srcWidth: number, srcHeight: number, destWidth: number, destHeight: number, extraFlag: number, collision: CollisionType): Uint32Array {
    return rsmod.findNaivePath(level, srcX, srcZ, destX, destZ, srcWidth, srcHeight, destWidth, destHeight, extraFlag, collision);
}

/**
 * Change collision at a specified Position for npcs.
 * @param size The size square of this npc. (1x1, 2x2, etc).
 * @param x The x pos.
 * @param z The z pos.
 * @param level The level pos.
 * @param add True if adding this collision. False if removing.
 */
export function changeNpcCollision(size: number, x: number, z: number, level: number, add: boolean): void {
    rsmod.changeNpc(x, z, level, size, add);
}

/**
 * Change collision at a specified Position for players.
 * @param size The size square of this npc. (1x1, 2x2, etc).
 * @param x The x pos.
 * @param z The z pos.
 * @param level The level pos.
 * @param add True if adding this collision. False if removing.
 */
export function changeBlockCollision(size: number, x: number, z: number, level: number, add: boolean): void {
    rsmod.changeBlock(x, z, level, size, add);
}

/**
 * Change player-occupancy collision at a specified Position.
 * @param size The size square of this entity. (1x1, 2x2, etc).
 * @param x The x pos.
 * @param z The z pos.
 * @param level The level pos.
 * @param add True if adding this collision. False if removing.
 */
export function changePlayerOccCollision(size: number, x: number, z: number, level: number, add: boolean): void {
    rsmod.changePlayerOcc(x, z, level, size, add);
}

export function moveSquareCollision(size: number, oldX: number, oldZ: number, oldLevel: number, newX: number, newZ: number, newLevel: number, mask: number): void {
    rsmod.collisionFlags.moveSquare(oldX, oldZ, oldLevel, newX, newZ, newLevel, size, mask);
}

export function ensureSquareCollision(size: number, x: number, z: number, level: number, mask: number): void {
    rsmod.collisionFlags.ensureSquare(x, z, level, size, mask);
}

export const collisionFlags = rsmod.collisionFlags;

export function step1x1NormalAndOcc(level: number, srcX: number, srcZ: number, dx: number, dz: number, extraFlag: number, occMask: number): number {
    return rsmod.collisionFlags.step1x1NormalAndOcc(level, srcX, srcZ, dx, dz, extraFlag, occMask);
}

export function step1x1StrategyAndOcc(level: number, srcX: number, srcZ: number, dx: number, dz: number, extraFlag: number, occMask: number, collision: CollisionType): number {
    return rsmod.collisionFlags.step1x1StrategyAndOcc(level, srcX, srcZ, dx, dz, extraFlag, occMask, collision);
}

export function step2x2NormalAndOcc(level: number, srcX: number, srcZ: number, dx: number, dz: number, extraFlag: number, occMask: number): number {
    return rsmod.collisionFlags.step2x2NormalAndOcc(level, srcX, srcZ, dx, dz, extraFlag, occMask);
}

/**
 * Change collision at a specified Position for roofs.
 * @param x The x pos.
 * @param z The z pos.
 * @param level The level pos.
 * @param add True if adding this collision. False if removing.
 */
export function changeRoofCollision(x: number, z: number, level: number, add: boolean): void {
    rsmod.changeRoof(x, z, level, add);
}

export function findPath(level: number, srcX: number, srcZ: number, destX: number, destZ: number): Uint32Array {
    return rsmod.findPath(level, srcX, srcZ, destX, destZ, 1, 1, 1, 0, -1, true, 0, 25, CollisionType.NORMAL);
}

// NOTE: 274's in-engine routefinder has no long-path variant; the rs-sdk SDK does its
// own long-distance pathfinding client-side (sdk/pathfinding.ts) against the exported
// collision data, so the former engine-side findLongPath() helper was removed.

export function findPathToEntity(level: number, srcX: number, srcZ: number, destX: number, destZ: number, srcSize: number, destWidth: number, destHeight: number): Uint32Array {
    return rsmod.findPath(level, srcX, srcZ, destX, destZ, srcSize, destWidth, destHeight, 0, -2, true, 0, 25, CollisionType.NORMAL);
}

export function findPathToLoc(level: number, srcX: number, srcZ: number, destX: number, destZ: number, srcSize: number, destWidth: number, destHeight: number, angle: number, shape: number, blockAccessFlags: number): Uint32Array {
    return rsmod.findPath(level, srcX, srcZ, destX, destZ, srcSize, destWidth, destHeight, angle, shape, true, blockAccessFlags, 25, CollisionType.NORMAL);
}

export function reachedEntity(level: number, srcX: number, srcZ: number, destX: number, destZ: number, destWidth: number, destHeight: number, srcSize: number): boolean {
    return rsmod.reached(level, srcX, srcZ, destX, destZ, destWidth, destHeight, srcSize, 0, -2, 0);
}

export function reachedLoc(level: number, srcX: number, srcZ: number, destX: number, destZ: number, destWidth: number, destHeight: number, srcSize: number, angle: number, shape: number, blockAccessFlags: number): boolean {
    return rsmod.reached(level, srcX, srcZ, destX, destZ, destWidth, destHeight, srcSize, angle, shape, blockAccessFlags);
}

export function reachedObj(level: number, srcX: number, srcZ: number, destX: number, destZ: number, destWidth: number, destHeight: number, srcSize: number): boolean {
    return rsmod.reached(level, srcX, srcZ, destX, destZ, destWidth, destHeight, srcSize, 0, -1, 0);
}

export function canTravel(level: number, x: number, z: number, offsetX: number, offsetZ: number, size: number, extraFlag: number, collision: CollisionType): boolean {
    if (!Environment.node.members && !World.gameMap.isFreeToPlay(x + offsetX, z + offsetZ)) {
        return false;
    }
    return canTravelStep(rsmod.collisionFlags, level, x, z, offsetX, offsetZ, size, extraFlag, collision);
}

export function isMapBlocked(x: number, z: number, level: number): boolean {
    return isFlagged(x, z, level, CollisionFlag.WALK_BLOCKED);
}

export function isIndoors(x: number, z: number, level: number): boolean {
    return isFlagged(x, z, level, CollisionFlag.ROOF);
}

export function isFlagged(x: number, z: number, level: number, masks: number): boolean {
    return rsmod.isFlagged(x, z, level, masks);
}

export function isLineOfWalk(level: number, srcX: number, srcZ: number, destX: number, destZ: number): boolean {
    return rsmod.hasLineOfWalk(level, srcX, srcZ, destX, destZ, 1, 1, 1, 1, 0);
}

export function isLineOfSight(level: number, srcX: number, srcZ: number, destX: number, destZ: number): boolean {
    return rsmod.hasLineOfSight(level, srcX, srcZ, destX, destZ, 1, 1, 1, 1, 0);
}

export function isApproached(level: number, srcX: number, srcZ: number, destX: number, destZ: number, srcWidth: number, srcHeight: number, destWidth: number, destHeight: number): boolean {
    return rsmod.hasLineOfSight(level, srcX, srcZ, destX, destZ, srcWidth, srcHeight, destWidth, destHeight, CollisionFlag.BLOCK_NPC_AND_PLAYERS);
}

export function layerForLocShape(shape: number): LocLayer {
    return rsmod.locShapeLayer(shape);
}

export function isZoneAllocated(level: number, x: number, z: number): boolean {
    return rsmod.isZoneAllocated(x, z, level);
}
