import { CollisionFlag, CollisionType, LocAngle, LocShape } from '#/engine/routefinder/flags.js';
import { canMove } from '#/engine/routefinder/CollisionStrategy.js';

export default class CollisionEngine {
    private static readonly ZONE_SIZE = 8;
    private static readonly ZONE_TILE_COUNT = CollisionEngine.ZONE_SIZE * CollisionEngine.ZONE_SIZE;

    // 24-bit zoneIndex -> 12-bit hi (4096) x 12-bit lo (4096) sparse page table.
    private readonly pages: ((Uint32Array | undefined)[] | undefined)[] = new Array(4096);
    // 65,536-slot hashed per-zone mutation epoch table (256 KB fixed). Every collision flag
    // mutation bumps the zone's slot so interior stuck-NPC steps can skip re-checking cleanly
    // with zero false hits (hash collisions only cause harmless cache invalidations).
    readonly zoneEpochs: Uint32Array = new Uint32Array(65536);
    layoutVersion: number = 0;
    dirtyVersion: number = 0;
    private count: number = 0;
    private baseline: Map<number, Uint32Array | null> | null = null;
    // Flat 512 KB exact bitmap for zx < 512 (x < 4096, 100% of Rev 289 coordinates) + overflow Set for zx >= 512
    // fronted by a 16 KB L1-hot exact-key cache of recently confirmed dirty zoneIndex values.
    private dirtyBits: Uint8Array | null = null;
    private dirtyCache: Int32Array | null = null;
    private dirtyOverflow: Set<number> | null = null;
    private dirtyList: number[] | null = null;

    static zoneIndex(x: number, z: number, y: number): number {
        return ((x >> 3) & 0x7ff) | (((z >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22);
    }

    static zoneEpochSlot(zoneIndex: number): number {
        return ((zoneIndex & 0xff) | ((zoneIndex >>> 3) & 0xff00)) ^ ((zoneIndex >>> 8) & 0xf807);
    }

    getZoneEpoch(zoneIndex: number): number {
        return this.zoneEpochs[((zoneIndex & 0xff) | ((zoneIndex >>> 3) & 0xff00)) ^ ((zoneIndex >>> 8) & 0xf807)];
    }

    getZoneByIndex(zoneIndex: number): Uint32Array | undefined {
        const page = this.pages[zoneIndex >>> 12];
        return page ? page[zoneIndex & 0xfff] : undefined;
    }

    isDirtyTracking(): boolean {
        return this.dirtyBits !== null;
    }

    markZoneDirty(zoneIndex: number): void {
        this.markDirty(zoneIndex);
    }

    /**
     * Interior-only 1x1 NORMAL step using a pre-resolved zone Uint32Array.
     * Caller guarantees ((lx + dx) | (lz + dz)) & ~7 === 0 and zone === getZoneByIndex(zIdx).
     * Returns packed `(stepX + 1) | ((stepZ + 1) << 2) | (mutatedDirtyBit << 4)`.
     */
    step1x1NormalInZone(
        zone: Uint32Array,
        lx: number,
        lz: number,
        dx: number,
        dz: number,
        extraFlag: number,
        occMask: number,
        zIdx: number,
        epSlot: number,
        zoneDirty: boolean
    ): number {
        const nx = lx + dx;
        const nz = lz + dz;
        let stepX = 0;
        let stepZ = 0;
        if (dz === 0) {
            const bx = (dx < 0 ? CollisionFlag.BLOCK_WEST : CollisionFlag.BLOCK_EAST) | extraFlag;
            if ((zone[nx | (lz << 3)] & bx) === 0) stepX = dx;
        } else if (dx === 0) {
            const bz = (dz < 0 ? CollisionFlag.BLOCK_SOUTH : CollisionFlag.BLOCK_NORTH) | extraFlag;
            if ((zone[lx | (nz << 3)] & bz) === 0) stepZ = dz;
        } else {
            const bx = (dx < 0 ? CollisionFlag.BLOCK_WEST : CollisionFlag.BLOCK_EAST) | extraFlag;
            const bz = (dz < 0 ? CollisionFlag.BLOCK_SOUTH : CollisionFlag.BLOCK_NORTH) | extraFlag;
            const okX = (zone[nx | (lz << 3)] & bx) === 0;
            const okZ = (zone[lx | (nz << 3)] & bz) === 0;
            if (okX && okZ) {
                const bd =
                    (dx < 0
                        ? dz < 0
                            ? CollisionFlag.BLOCK_SOUTH_WEST
                            : CollisionFlag.BLOCK_NORTH_WEST
                        : dz < 0
                            ? CollisionFlag.BLOCK_SOUTH_EAST
                            : CollisionFlag.BLOCK_NORTH_EAST) | extraFlag;
                if ((zone[nx | (nz << 3)] & bd) === 0) {
                    stepX = dx;
                    stepZ = dz;
                } else {
                    stepX = dx;
                }
            } else if (okX) {
                stepX = dx;
            } else if (okZ) {
                stepZ = dz;
            }
        }
        let markedDirty = 0;
        if (occMask !== 0) {
            const srcTile = lx | (lz << 3);
            if (stepX !== 0 || stepZ !== 0) {
                const dstTile = (lx + stepX) | ((lz + stepZ) << 3);
                if (!zoneDirty && this.dirtyBits !== null) {
                    this.markDirty(zIdx);
                    markedDirty = 16;
                }
                this.zoneEpochs[epSlot] = (this.zoneEpochs[epSlot] + 1) >>> 0;
                zone[srcTile] = (zone[srcTile] & ~occMask) >>> 0;
                zone[dstTile] = (zone[dstTile] | occMask) >>> 0;
            } else if ((zone[srcTile] & occMask) !== occMask) {
                if (!zoneDirty && this.dirtyBits !== null) {
                    this.markDirty(zIdx);
                    markedDirty = 16;
                }
                this.zoneEpochs[epSlot] = (this.zoneEpochs[epSlot] + 1) >>> 0;
                zone[srcTile] = (zone[srcTile] | occMask) >>> 0;
            }
        }
        return (stepX + 1) | ((stepZ + 1) << 2) | markedDirty;
    }

    /**
     * Interior-only 2x2 NORMAL step using a pre-resolved zone Uint32Array.
     * Caller guarantees 2x2 footprint + leading edge lie inside [0..7]x[0..7] of zone.
     * Returns packed `(stepX + 1) | ((stepZ + 1) << 2) | (mutatedDirtyBit << 4)`.
     */
    step2x2NormalInZone(
        zone: Uint32Array,
        lx: number,
        lz: number,
        dx: number,
        dz: number,
        extraFlag: number,
        occMask: number,
        zIdx: number,
        epSlot: number,
        zoneDirty: boolean
    ): number {
        let stepX = 0;
        let stepZ = 0;
        if (dx !== 0) {
            if (dx < 0) {
                if (
                    (zone[(lx - 1) | (lz << 3)] & (CollisionFlag.BLOCK_SOUTH_WEST | extraFlag)) === 0 &&
                    (zone[(lx - 1) | ((lz + 1) << 3)] & (CollisionFlag.BLOCK_NORTH_WEST | extraFlag)) === 0
                ) {
                    stepX = -1;
                }
            } else {
                if (
                    (zone[(lx + 2) | (lz << 3)] & (CollisionFlag.BLOCK_SOUTH_EAST | extraFlag)) === 0 &&
                    (zone[(lx + 2) | ((lz + 1) << 3)] & (CollisionFlag.BLOCK_NORTH_EAST | extraFlag)) === 0
                ) {
                    stepX = 1;
                }
            }
        }
        if (stepX === 0 && dz !== 0) {
            if (dz < 0) {
                if (
                    (zone[lx | ((lz - 1) << 3)] & (CollisionFlag.BLOCK_SOUTH_WEST | extraFlag)) === 0 &&
                    (zone[(lx + 1) | ((lz - 1) << 3)] & (CollisionFlag.BLOCK_SOUTH_EAST | extraFlag)) === 0
                ) {
                    stepZ = -1;
                }
            } else {
                if (
                    (zone[lx | ((lz + 2) << 3)] & (CollisionFlag.BLOCK_NORTH_WEST | extraFlag)) === 0 &&
                    (zone[(lx + 1) | ((lz + 2) << 3)] & (CollisionFlag.BLOCK_NORTH_EAST | extraFlag)) === 0
                ) {
                    stepZ = 1;
                }
            }
        }
        let markedDirty = 0;
        if (occMask !== 0) {
            const ot = lx | (lz << 3);
            if (stepX !== 0 || stepZ !== 0) {
                if (!zoneDirty && this.dirtyBits !== null) {
                    this.markDirty(zIdx);
                    markedDirty = 16;
                }
                this.zoneEpochs[epSlot] = (this.zoneEpochs[epSlot] + 1) >>> 0;
                const invMask = ~occMask;
                zone[ot] = (zone[ot] & invMask) >>> 0;
                zone[ot + 1] = (zone[ot + 1] & invMask) >>> 0;
                zone[ot + 8] = (zone[ot + 8] & invMask) >>> 0;
                zone[ot + 9] = (zone[ot + 9] & invMask) >>> 0;
                const nt = (lx + stepX) | ((lz + stepZ) << 3);
                zone[nt] = (zone[nt] | occMask) >>> 0;
                zone[nt + 1] = (zone[nt + 1] | occMask) >>> 0;
                zone[nt + 8] = (zone[nt + 8] | occMask) >>> 0;
                zone[nt + 9] = (zone[nt + 9] | occMask) >>> 0;
            } else if (((zone[ot] & zone[ot + 1] & zone[ot + 8] & zone[ot + 9]) & occMask) !== occMask) {
                if (!zoneDirty && this.dirtyBits !== null) {
                    this.markDirty(zIdx);
                    markedDirty = 16;
                }
                this.zoneEpochs[epSlot] = (this.zoneEpochs[epSlot] + 1) >>> 0;
                zone[ot] = (zone[ot] | occMask) >>> 0;
                zone[ot + 1] = (zone[ot + 1] | occMask) >>> 0;
                zone[ot + 8] = (zone[ot + 8] | occMask) >>> 0;
                zone[ot + 9] = (zone[ot + 9] | occMask) >>> 0;
            }
        }
        return (stepX + 1) | ((stepZ + 1) << 2) | markedDirty;
    }

    private bumpEpoch(zoneIndex: number): void {
        const slot = ((zoneIndex & 0xff) | ((zoneIndex >>> 3) & 0xff00)) ^ ((zoneIndex >>> 8) & 0xf807);
        this.zoneEpochs[slot] = (this.zoneEpochs[slot] + 1) >>> 0;
    }

    private markDirty(zoneIndex: number): void {
        const cache = this.dirtyCache;
        if (cache === null) return;
        const slot = ((zoneIndex & 0x3f) | ((zoneIndex >>> 5) & 0xfc0)) & 0xfff;
        if (cache[slot] === zoneIndex) return;
        const bits = this.dirtyBits!;
        if ((zoneIndex & 0x600) === 0) {
            const k = (zoneIndex & 0x1ff) | ((zoneIndex >>> 2) & 0x3ffe00);
            const byte = k >>> 3;
            const bit = 1 << (k & 7);
            if ((bits[byte] & bit) === 0) {
                bits[byte] |= bit;
                this.dirtyList!.push(zoneIndex);
                const page = this.pages[zoneIndex >>> 12];
                const orig = page ? page[zoneIndex & 0xfff] : undefined;
                this.baseline!.set(zoneIndex, orig !== undefined ? orig.slice() : null);
            }
        } else if (!this.dirtyOverflow!.has(zoneIndex)) {
            this.dirtyOverflow!.add(zoneIndex);
            this.dirtyList!.push(zoneIndex);
            const page = this.pages[zoneIndex >>> 12];
            const orig = page ? page[zoneIndex & 0xfff] : undefined;
            this.baseline!.set(zoneIndex, orig !== undefined ? orig.slice() : null);
        }
        cache[slot] = zoneIndex;
    }

    freezeBaseline(): void {
        // Lazy CoW baseline: only zones actually mutated after freezeBaseline() are snapshotted in markDirty().
        this.baseline = new Map();
        this.dirtyBits = new Uint8Array(524288);
        this.dirtyCache = new Int32Array(4096).fill(-1);
        this.dirtyOverflow = new Set();
        this.dirtyList = [];
        this.dirtyVersion++;
    }

    restoreBaseline(): boolean {
        if (this.baseline === null || this.dirtyBits === null || this.dirtyCache === null || this.dirtyOverflow === null || this.dirtyList === null) {
            return false;
        }
        const dirtyBits = this.dirtyBits;
        const dirtyCache = this.dirtyCache;
        const dirtyOverflow = this.dirtyOverflow;
        const dirtyList = this.dirtyList;
        this.dirtyBits = null;
        this.dirtyCache = null;
        this.dirtyOverflow = null;
        this.dirtyList = null;
        try {
            for (let i = 0; i < dirtyList.length; i++) {
                const idx = dirtyList[i];
                if ((idx & 0x600) === 0) {
                    const k = (idx & 0x1ff) | ((idx >>> 2) & 0x3ffe00);
                    dirtyBits[k >>> 3] = 0;
                }
                const hi = idx >>> 12;
                const lo = idx & 0xfff;
                const base = this.baseline.get(idx);
                if (base !== null && base !== undefined) {
                    let page = this.pages[hi];
                    if (!page) {
                        page = new Array(4096);
                        this.pages[hi] = page;
                    }
                    let zone = page[lo];
                    if (!zone) {
                        zone = new Uint32Array(CollisionEngine.ZONE_TILE_COUNT);
                        page[lo] = zone;
                        this.count++;
                    }
                    zone.set(base);
                } else {
                    const page = this.pages[hi];
                    if (page && page[lo] !== undefined) {
                        page[lo] = undefined;
                        this.count--;
                    }
                }
                this.bumpEpoch(idx);
            }
            this.baseline.clear();
            dirtyCache.fill(-1);
            dirtyOverflow.clear();
            dirtyList.length = 0;
            this.layoutVersion++;
            this.dirtyVersion++;
        } finally {
            this.dirtyBits = dirtyBits;
            this.dirtyCache = dirtyCache;
            this.dirtyOverflow = dirtyOverflow;
            this.dirtyList = dirtyList;
        }
        return true;
    }

    private static tileIndex(x: number, z: number): number {
        return (x & 0x7) | ((z & 0x7) << 3);
    }

    private allocateIfAbsentByIndex(zoneIndex: number): Uint32Array {
        if (this.dirtyBits !== null) {
            this.markDirty(zoneIndex);
        }
        this.bumpEpoch(zoneIndex);
        const hi = zoneIndex >>> 12;
        let page = this.pages[hi];
        if (!page) {
            page = new Array(4096);
            this.pages[hi] = page;
        }
        const lo = zoneIndex & 0xfff;
        let zone = page[lo];
        if (!zone) {
            zone = new Uint32Array(CollisionEngine.ZONE_TILE_COUNT);
            page[lo] = zone;
            this.count++;
        }
        return zone;
    }

    allocateIfAbsent(x: number, z: number, y: number): void {
        this.allocateIfAbsentByIndex(((x >> 3) & 0x7ff) | (((z >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22));
    }

    allocateAndGetZone(x: number, z: number, y: number): Uint32Array {
        return this.allocateIfAbsentByIndex(((x >> 3) & 0x7ff) | (((z >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22));
    }

    /**
     * Bulk-allocates all 64 zones of a 64x64 mapsquare plane from a single 16 KiB slab
     * during world startup (when dirty tracking is off), populating outZones[outOffset..outOffset+63].
     */
    allocateMapsquarePlane(mapsquareX: number, mapsquareZ: number, level: number, outZones: Uint32Array[], outOffset: number): void {
        if (this.dirtyBits !== null) {
            for (let zx = 0; zx < 8; zx++) {
                const ax = mapsquareX + (zx << 3);
                for (let zz = 0; zz < 8; zz++) {
                    outZones[outOffset + (zx | (zz << 3))] = this.allocateAndGetZone(ax, mapsquareZ + (zz << 3), level);
                }
            }
            return;
        }
        const baseZx = (mapsquareX >> 3) & 0x7ff;
        const baseZz = (mapsquareZ >> 3) & 0x7ff;
        const yBits = (level & 0x3) << 22;
        const pages = this.pages;
        let slab: Uint32Array | null = null;
        let slabOff = 0;
        let added = 0;
        for (let zz = 0; zz < 8; zz++) {
            const zzBits = (((baseZz + zz) & 0x7ff) << 11) | yBits;
            const outRow = outOffset + (zz << 3);
            for (let zx = 0; zx < 8; zx++) {
                const idx = ((baseZx + zx) & 0x7ff) | zzBits;
                const hi = idx >>> 12;
                let page = pages[hi];
                if (!page) {
                    page = new Array(4096);
                    pages[hi] = page;
                }
                const lo = idx & 0xfff;
                let zone = page[lo];
                if (zone === undefined) {
                    if (slab === null) {
                        slab = new Uint32Array(64 * 64);
                    }
                    zone = slab.subarray(slabOff, slabOff + 64);
                    slabOff += 64;
                    page[lo] = zone;
                    added++;
                }
                outZones[outRow | zx] = zone;
            }
        }
        this.count += added;
    }

    /**
     * Startup-only fast static loc collision writer using the pre-resolved 4x64 mapsquareZones table.
     * Writes directly into mapsquareZones when tiles lie inside [0..63]x[0..63] and falls back to
     * this.add() only for neighbor tiles crossing a mapsquare border.
     */
    addLocStatic(
        mapsquareZones: Uint32Array[],
        mapsquareX: number,
        mapsquareZ: number,
        lx: number,
        lz: number,
        y: number,
        shape: number,
        angle: number,
        blockrange: boolean,
        length: number,
        width: number,
        active: number
    ): void {
        const planeBase = y << 6;
        if (shape >= 9 && shape <= 21) {
            // LocLayer.GROUND
            const w = angle === LocAngle.NORTH || angle === LocAngle.SOUTH ? length : width;
            const l = angle === LocAngle.NORTH || angle === LocAngle.SOUTH ? width : length;
            const mask = blockrange ? CollisionFlag.LOC | CollisionFlag.LOC_PROJ_BLOCKER : CollisionFlag.LOC;
            if (w === 1 && l === 1) {
                const zone = mapsquareZones[planeBase | (lx >> 3) | ((lz >> 3) << 3)];
                const tile = (lx & 7) | ((lz & 7) << 3);
                zone[tile] = (zone[tile] | mask) >>> 0;
                return;
            }
            if (lx + w <= 64 && lz + l <= 64) {
                for (let dx = 0; dx < w; dx++) {
                    const tx = lx + dx;
                    const zx = tx >> 3;
                    const tx7 = tx & 7;
                    for (let dz = 0; dz < l; dz++) {
                        const tz = lz + dz;
                        const zone = mapsquareZones[planeBase | zx | ((tz >> 3) << 3)];
                        const tile = tx7 | ((tz & 7) << 3);
                        zone[tile] = (zone[tile] | mask) >>> 0;
                    }
                }
                return;
            }
            for (let dx = 0; dx < w; dx++) {
                const tx = lx + dx;
                for (let dz = 0; dz < l; dz++) {
                    const tz = lz + dz;
                    if (((tx | tz) & ~63) === 0) {
                        const zone = mapsquareZones[planeBase | (tx >> 3) | ((tz >> 3) << 3)];
                        const tile = (tx & 7) | ((tz & 7) << 3);
                        zone[tile] = (zone[tile] | mask) >>> 0;
                    } else {
                        this.add(mapsquareX + tx, mapsquareZ + tz, y, mask);
                    }
                }
            }
            return;
        }
        if (shape <= 3) {
            // LocLayer.WALL
            const zone = mapsquareZones[planeBase | (lx >> 3) | ((lz >> 3) << 3)];
            const tile = (lx & 7) | ((lz & 7) << 3);
            if (shape === LocShape.WALL_STRAIGHT) {
                let srcMask: number;
                let dstMask: number;
                let nx = lx;
                let nz = lz;
                if (angle === LocAngle.WEST) {
                    srcMask = blockrange ? CollisionFlag.WALL_WEST | CollisionFlag.WALL_WEST_PROJ_BLOCKER : CollisionFlag.WALL_WEST;
                    dstMask = blockrange ? CollisionFlag.WALL_EAST | CollisionFlag.WALL_EAST_PROJ_BLOCKER : CollisionFlag.WALL_EAST;
                    nx = lx - 1;
                } else if (angle === LocAngle.NORTH) {
                    srcMask = blockrange ? CollisionFlag.WALL_NORTH | CollisionFlag.WALL_NORTH_PROJ_BLOCKER : CollisionFlag.WALL_NORTH;
                    dstMask = blockrange ? CollisionFlag.WALL_SOUTH | CollisionFlag.WALL_SOUTH_PROJ_BLOCKER : CollisionFlag.WALL_SOUTH;
                    nz = lz + 1;
                } else if (angle === LocAngle.EAST) {
                    srcMask = blockrange ? CollisionFlag.WALL_EAST | CollisionFlag.WALL_EAST_PROJ_BLOCKER : CollisionFlag.WALL_EAST;
                    dstMask = blockrange ? CollisionFlag.WALL_WEST | CollisionFlag.WALL_WEST_PROJ_BLOCKER : CollisionFlag.WALL_WEST;
                    nx = lx + 1;
                } else {
                    srcMask = blockrange ? CollisionFlag.WALL_SOUTH | CollisionFlag.WALL_SOUTH_PROJ_BLOCKER : CollisionFlag.WALL_SOUTH;
                    dstMask = blockrange ? CollisionFlag.WALL_NORTH | CollisionFlag.WALL_NORTH_PROJ_BLOCKER : CollisionFlag.WALL_NORTH;
                    nz = lz - 1;
                }
                zone[tile] = (zone[tile] | srcMask) >>> 0;
                if (((nx | nz) & ~63) === 0) {
                    const nzZone = mapsquareZones[planeBase | (nx >> 3) | ((nz >> 3) << 3)];
                    const nt = (nx & 7) | ((nz & 7) << 3);
                    nzZone[nt] = (nzZone[nt] | dstMask) >>> 0;
                } else {
                    this.add(mapsquareX + nx, mapsquareZ + nz, y, dstMask);
                }
            } else if (shape === LocShape.WALL_DIAGONAL_CORNER || shape === LocShape.WALL_SQUARE_CORNER) {
                let srcMask: number;
                let dstMask: number;
                let nx = lx;
                let nz = lz;
                if (angle === LocAngle.WEST) {
                    srcMask = blockrange ? CollisionFlag.WALL_NORTH_WEST | CollisionFlag.WALL_NORTH_WEST_PROJ_BLOCKER : CollisionFlag.WALL_NORTH_WEST;
                    dstMask = blockrange ? CollisionFlag.WALL_SOUTH_EAST | CollisionFlag.WALL_SOUTH_EAST_PROJ_BLOCKER : CollisionFlag.WALL_SOUTH_EAST;
                    nx = lx - 1;
                    nz = lz + 1;
                } else if (angle === LocAngle.NORTH) {
                    srcMask = blockrange ? CollisionFlag.WALL_NORTH_EAST | CollisionFlag.WALL_NORTH_EAST_PROJ_BLOCKER : CollisionFlag.WALL_NORTH_EAST;
                    dstMask = blockrange ? CollisionFlag.WALL_SOUTH_WEST | CollisionFlag.WALL_SOUTH_WEST_PROJ_BLOCKER : CollisionFlag.WALL_SOUTH_WEST;
                    nx = lx + 1;
                    nz = lz + 1;
                } else if (angle === LocAngle.EAST) {
                    srcMask = blockrange ? CollisionFlag.WALL_SOUTH_EAST | CollisionFlag.WALL_SOUTH_EAST_PROJ_BLOCKER : CollisionFlag.WALL_SOUTH_EAST;
                    dstMask = blockrange ? CollisionFlag.WALL_NORTH_WEST | CollisionFlag.WALL_NORTH_WEST_PROJ_BLOCKER : CollisionFlag.WALL_NORTH_WEST;
                    nx = lx + 1;
                    nz = lz - 1;
                } else {
                    srcMask = blockrange ? CollisionFlag.WALL_SOUTH_WEST | CollisionFlag.WALL_SOUTH_WEST_PROJ_BLOCKER : CollisionFlag.WALL_SOUTH_WEST;
                    dstMask = blockrange ? CollisionFlag.WALL_NORTH_EAST | CollisionFlag.WALL_NORTH_EAST_PROJ_BLOCKER : CollisionFlag.WALL_NORTH_EAST;
                    nx = lx - 1;
                    nz = lz - 1;
                }
                zone[tile] = (zone[tile] | srcMask) >>> 0;
                if (((nx | nz) & ~63) === 0) {
                    const nzZone = mapsquareZones[planeBase | (nx >> 3) | ((nz >> 3) << 3)];
                    const nt = (nx & 7) | ((nz & 7) << 3);
                    nzZone[nt] = (nzZone[nt] | dstMask) >>> 0;
                } else {
                    this.add(mapsquareX + nx, mapsquareZ + nz, y, dstMask);
                }
            } else {
                // LocShape.WALL_L
                const west = blockrange ? CollisionFlag.WALL_WEST | CollisionFlag.WALL_WEST_PROJ_BLOCKER : CollisionFlag.WALL_WEST;
                const east = blockrange ? CollisionFlag.WALL_EAST | CollisionFlag.WALL_EAST_PROJ_BLOCKER : CollisionFlag.WALL_EAST;
                const north = blockrange ? CollisionFlag.WALL_NORTH | CollisionFlag.WALL_NORTH_PROJ_BLOCKER : CollisionFlag.WALL_NORTH;
                const south = blockrange ? CollisionFlag.WALL_SOUTH | CollisionFlag.WALL_SOUTH_PROJ_BLOCKER : CollisionFlag.WALL_SOUTH;
                let srcMask: number;
                let n1x: number, n1z: number, n1m: number;
                let n2x: number, n2z: number, n2m: number;
                if (angle === LocAngle.WEST) {
                    srcMask = north | west;
                    n1x = lx - 1; n1z = lz; n1m = east;
                    n2x = lx; n2z = lz + 1; n2m = south;
                } else if (angle === LocAngle.NORTH) {
                    srcMask = north | east;
                    n1x = lx; n1z = lz + 1; n1m = south;
                    n2x = lx + 1; n2z = lz; n2m = west;
                } else if (angle === LocAngle.EAST) {
                    srcMask = south | east;
                    n1x = lx + 1; n1z = lz; n1m = west;
                    n2x = lx; n2z = lz - 1; n2m = north;
                } else {
                    srcMask = south | west;
                    n1x = lx; n1z = lz - 1; n1m = north;
                    n2x = lx - 1; n2z = lz; n2m = east;
                }
                zone[tile] = (zone[tile] | srcMask) >>> 0;
                if (((n1x | n1z) & ~63) === 0) {
                    const z1 = mapsquareZones[planeBase | (n1x >> 3) | ((n1z >> 3) << 3)];
                    const t1 = (n1x & 7) | ((n1z & 7) << 3);
                    z1[t1] = (z1[t1] | n1m) >>> 0;
                } else {
                    this.add(mapsquareX + n1x, mapsquareZ + n1z, y, n1m);
                }
                if (((n2x | n2z) & ~63) === 0) {
                    const z2 = mapsquareZones[planeBase | (n2x >> 3) | ((n2z >> 3) << 3)];
                    const t2 = (n2x & 7) | ((n2z & 7) << 3);
                    z2[t2] = (z2[t2] | n2m) >>> 0;
                } else {
                    this.add(mapsquareX + n2x, mapsquareZ + n2z, y, n2m);
                }
            }
            return;
        }
        if (shape === LocShape.GROUND_DECOR) {
            if (active === 1) {
                const zone = mapsquareZones[planeBase | (lx >> 3) | ((lz >> 3) << 3)];
                const tile = (lx & 7) | ((lz & 7) << 3);
                zone[tile] = (zone[tile] | CollisionFlag.FLOOR) >>> 0;
            }
            return;
        }
        if (shape < 0 || shape > 22) {
            throw new Error(`Unknown loc shape ${shape}`);
        }
    }

    deallocateIfPresent(x: number, z: number, y: number): void {
        const idx = ((x >> 3) & 0x7ff) | (((z >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22);
        if (this.dirtyBits !== null) {
            this.markDirty(idx);
        }
        const page = this.pages[idx >>> 12];
        if (!page) {
            return;
        }
        const lo = idx & 0xfff;
        if (page[lo] !== undefined) {
            page[lo] = undefined;
            this.count--;
            this.layoutVersion++;
            this.bumpEpoch(idx);
        }
    }

    isZoneAllocated(x: number, z: number, y: number): boolean {
        const idx = ((x >> 3) & 0x7ff) | (((z >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22);
        const page = this.pages[idx >>> 12];
        return !!(page && page[idx & 0xfff] !== undefined);
    }

    get(x: number, z: number, y: number): number {
        const idx = ((x >> 3) & 0x7ff) | (((z >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22);
        const page = this.pages[idx >>> 12];
        if (!page) {
            return CollisionFlag.NULL;
        }
        const zone = page[idx & 0xfff];
        return zone ? zone[(x & 0x7) | ((z & 0x7) << 3)] : CollisionFlag.NULL;
    }

    isFlagged(x: number, z: number, y: number, masks: number): boolean {
        const idx = ((x >> 3) & 0x7ff) | (((z >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22);
        const page = this.pages[idx >>> 12];
        if (!page) {
            return false;
        }
        const zone = page[idx & 0xfff];
        return !!zone && (zone[(x & 0x7) | ((z & 0x7) << 3)] & masks) !== CollisionFlag.OPEN;
    }

    set(x: number, z: number, y: number, mask: number): void {
        const zone = this.allocateIfAbsentByIndex(((x >> 3) & 0x7ff) | (((z >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22));
        zone[(x & 0x7) | ((z & 0x7) << 3)] = mask >>> 0;
    }

    add(x: number, z: number, y: number, mask: number): void {
        const zone = this.allocateIfAbsentByIndex(((x >> 3) & 0x7ff) | (((z >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22));
        const tile = (x & 0x7) | ((z & 0x7) << 3);
        zone[tile] = (zone[tile] | mask) >>> 0;
    }

    remove(x: number, z: number, y: number, mask: number): void {
        const zone = this.allocateIfAbsentByIndex(((x >> 3) & 0x7ff) | (((z >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22));
        const tile = (x & 0x7) | ((z & 0x7) << 3);
        zone[tile] = (zone[tile] & ~mask) >>> 0;
    }

    changeFloor(x: number, z: number, y: number, add: boolean): void {
        if (add) {
            this.add(x, z, y, CollisionFlag.FLOOR);
        } else {
            this.remove(x, z, y, CollisionFlag.FLOOR);
        }
    }

    changeRoof(x: number, z: number, y: number, add: boolean): void {
        if (add) {
            this.add(x, z, y, CollisionFlag.ROOF);
        } else {
            this.remove(x, z, y, CollisionFlag.ROOF);
        }
    }

    changeNpc(x: number, z: number, y: number, size: number, add: boolean): void {
        this.changeSquare(x, z, y, size, CollisionFlag.NPC_OCC, add);
    }

    changeBlock(x: number, z: number, y: number, size: number, add: boolean): void {
        this.changeSquare(x, z, y, size, CollisionFlag.BLOCK_NPC_AND_PLAYERS, add);
    }

    changePlayerOcc(x: number, z: number, y: number, size: number, add: boolean): void {
        this.changeSquare(x, z, y, size, CollisionFlag.PLAYER_OCC, add);
    }

    changeLoc(x: number, z: number, y: number, width: number, length: number, blockrange: boolean, add: boolean): void {
        const mask = blockrange ? CollisionFlag.LOC | CollisionFlag.LOC_PROJ_BLOCKER : CollisionFlag.LOC;
        if (width === 1 && length === 1) {
            if (add) {
                this.add(x, z, y, mask);
            } else {
                this.remove(x, z, y, mask);
            }
            return;
        }

        const area = width * length;
        for (let index = 0; index < area; index++) {
            const dx = x + (index % width);
            const dz = z + ((index / width) | 0);
            if (add) {
                this.add(dx, dz, y, mask);
            } else {
                this.remove(dx, dz, y, mask);
            }
        }
    }

    changeWall(x: number, z: number, y: number, angle: number, shape: number, blockrange: boolean, add: boolean): void {
        if (shape === LocShape.WALL_STRAIGHT) {
            this.changeWallStraight(x, z, y, angle, blockrange, add);
        } else if (shape === LocShape.WALL_DIAGONAL_CORNER || shape === LocShape.WALL_SQUARE_CORNER) {
            this.changeWallCorner(x, z, y, angle, blockrange, add);
        } else if (shape === LocShape.WALL_L) {
            this.changeWallL(x, z, y, angle, blockrange, add);
        }
    }

    zoneCount(): number {
        return this.count;
    }

    moveSquare(oldX: number, oldZ: number, oldY: number, newX: number, newZ: number, newY: number, size: number, mask: number): void {
        if (size === 1) {
            const oldIdx = ((oldX >> 3) & 0x7ff) | (((oldZ >> 3) & 0x7ff) << 11) | ((oldY & 0x3) << 22);
            const newIdx = ((newX >> 3) & 0x7ff) | (((newZ >> 3) & 0x7ff) << 11) | ((newY & 0x3) << 22);
            const oldTile = (oldX & 0x7) | ((oldZ & 0x7) << 3);
            const newTile = (newX & 0x7) | ((newZ & 0x7) << 3);
            const invMask = ~mask;
            if (oldIdx === newIdx) {
                const page = this.pages[oldIdx >>> 12];
                const zone = page ? page[oldIdx & 0xfff] : undefined;
                if (zone !== undefined) {
                    if (this.dirtyBits !== null) this.markDirty(oldIdx);
                    this.bumpEpoch(oldIdx);
                    zone[oldTile] = (zone[oldTile] & invMask) >>> 0;
                    zone[newTile] = (zone[newTile] | mask) >>> 0;
                } else {
                    const alloc = this.allocateIfAbsentByIndex(oldIdx);
                    alloc[oldTile] = (alloc[oldTile] & invMask) >>> 0;
                    alloc[newTile] = (alloc[newTile] | mask) >>> 0;
                }
            } else {
                const oldPage = this.pages[oldIdx >>> 12];
                const oldZone = oldPage ? oldPage[oldIdx & 0xfff] : undefined;
                if (oldZone !== undefined) {
                    if (this.dirtyBits !== null) this.markDirty(oldIdx);
                    this.bumpEpoch(oldIdx);
                    oldZone[oldTile] = (oldZone[oldTile] & invMask) >>> 0;
                } else {
                    const alloc = this.allocateIfAbsentByIndex(oldIdx);
                    alloc[oldTile] = (alloc[oldTile] & invMask) >>> 0;
                }
                const newPage = this.pages[newIdx >>> 12];
                const newZone = newPage ? newPage[newIdx & 0xfff] : undefined;
                if (newZone !== undefined) {
                    if (this.dirtyBits !== null) this.markDirty(newIdx);
                    this.bumpEpoch(newIdx);
                    newZone[newTile] = (newZone[newTile] | mask) >>> 0;
                } else {
                    const alloc = this.allocateIfAbsentByIndex(newIdx);
                    alloc[newTile] = (alloc[newTile] | mask) >>> 0;
                }
            }
            return;
        }
        if (size === 2 && oldY === newY) {
            const invMask = ~mask;
            if ((oldX & 7) <= 6 && (oldZ & 7) <= 6 && (newX & 7) <= 6 && (newZ & 7) <= 6) {
                const oldIdx = ((oldX >> 3) & 0x7ff) | (((oldZ >> 3) & 0x7ff) << 11) | ((oldY & 0x3) << 22);
                const newIdx = ((newX >> 3) & 0x7ff) | (((newZ >> 3) & 0x7ff) << 11) | ((newY & 0x3) << 22);
                if (oldIdx === newIdx) {
                    const page = this.pages[oldIdx >>> 12];
                    const zone = page ? page[oldIdx & 0xfff] : undefined;
                    if (zone !== undefined) {
                        if (this.dirtyBits !== null) this.markDirty(oldIdx);
                        this.bumpEpoch(oldIdx);
                        const ot = (oldX & 7) | ((oldZ & 7) << 3);
                        zone[ot] = (zone[ot] & invMask) >>> 0;
                        zone[ot + 1] = (zone[ot + 1] & invMask) >>> 0;
                        zone[ot + 8] = (zone[ot + 8] & invMask) >>> 0;
                        zone[ot + 9] = (zone[ot + 9] & invMask) >>> 0;
                        const nt = (newX & 7) | ((newZ & 7) << 3);
                        zone[nt] = (zone[nt] | mask) >>> 0;
                        zone[nt + 1] = (zone[nt + 1] | mask) >>> 0;
                        zone[nt + 8] = (zone[nt + 8] | mask) >>> 0;
                        zone[nt + 9] = (zone[nt + 9] | mask) >>> 0;
                        return;
                    }
                }
            }
            // Border 2x2: cache last zone across the 4 clear + 4 set writes (at most 2 zones for a 1-tile step), zero closures.
            const yBits = (oldY & 0x3) << 22;
            const hasDirty = this.dirtyBits !== null;
            let lastIdx = -1;
            let lastZone: Uint32Array | undefined = undefined;
            for (let pass = 0; pass < 2; pass++) {
                const bx = pass === 0 ? oldX : newX;
                const bz = pass === 0 ? oldZ : newZ;
                for (let dx = 0; dx < 2; dx++) {
                    const tx = bx + dx;
                    const zx = (tx >> 3) & 0x7ff;
                    const lx = tx & 7;
                    for (let dz = 0; dz < 2; dz++) {
                        const tz = bz + dz;
                        const idx = zx | (((tz >> 3) & 0x7ff) << 11) | yBits;
                        let z: Uint32Array | undefined = lastZone;
                        if (idx !== lastIdx) {
                            const page = this.pages[idx >>> 12];
                            z = page ? page[idx & 0xfff] : undefined;
                            if (z === undefined) z = this.allocateIfAbsentByIndex(idx);
                            else {
                                if (hasDirty) this.markDirty(idx);
                                this.bumpEpoch(idx);
                            }
                            lastIdx = idx;
                            lastZone = z;
                        }
                        const t = lx | ((tz & 7) << 3);
                        z![t] = (pass === 0 ? z![t] & invMask : z![t] | mask) >>> 0;
                    }
                }
            }
            return;
        }
        // Clear only the trailing edge. A player leaving the overlap can clear NPC_OCC,
        // so check the entire destination and restore any missing bits.
        if (oldY === newY && Math.abs(newX - oldX) + Math.abs(newZ - oldZ) === 1) {
            const edgeX = newX < oldX ? oldX + size - 1 : oldX;
            const edgeZ = newZ < oldZ ? oldZ + size - 1 : oldZ;
            for (let i = 0; i < size; i++) {
                if (newX === oldX) this.remove(oldX + i, edgeZ, oldY, mask);
                else this.remove(edgeX, oldZ + i, oldY, mask);
            }
            this.ensureSquare(newX, newZ, newY, size, mask);
            return;
        }
        this.changeSquare(oldX, oldZ, oldY, size, mask, false);
        this.changeSquare(newX, newZ, newY, size, mask, true);
    }

    ensureSquare(x: number, z: number, y: number, size: number, mask: number): void {
        if (size === 1) {
            const idx = ((x >> 3) & 0x7ff) | (((z >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22);
            const page = this.pages[idx >>> 12];
            const zone = page ? page[idx & 0xfff] : undefined;
            const tile = (x & 0x7) | ((z & 0x7) << 3);
            if (zone !== undefined) {
                if ((zone[tile] & mask) === mask) {
                    return;
                }
                if (this.dirtyBits !== null) this.markDirty(idx);
                this.bumpEpoch(idx);
                zone[tile] = (zone[tile] | mask) >>> 0;
                return;
            }
            const alloc = this.allocateIfAbsentByIndex(idx);
            alloc[tile] = (alloc[tile] | mask) >>> 0;
            return;
        }
        const yBits = (y & 0x3) << 22;
        const hasDirty = this.dirtyBits !== null;
        let lastIdx = -1;
        let lastZone: Uint32Array | undefined = undefined;
        for (let dx = 0; dx < size; dx++) {
            const tx = x + dx;
            const zx = (tx >> 3) & 0x7ff;
            const lx = tx & 0x7;
            for (let dz = 0; dz < size; dz++) {
                const tz = z + dz;
                const idx = zx | (((tz >> 3) & 0x7ff) << 11) | yBits;
                let zone: Uint32Array | undefined = lastZone;
                if (idx !== lastIdx) {
                    const page = this.pages[idx >>> 12];
                    zone = page ? page[idx & 0xfff] : undefined;
                    lastIdx = idx;
                    lastZone = zone;
                }
                const tile = lx | ((tz & 0x7) << 3);
                if (zone !== undefined) {
                    if ((zone[tile] & mask) === mask) continue;
                    if (hasDirty) this.markDirty(idx);
                    this.bumpEpoch(idx);
                    zone[tile] = (zone[tile] | mask) >>> 0;
                } else {
                    const alloc = this.allocateIfAbsentByIndex(idx);
                    lastZone = alloc;
                    alloc[tile] = (alloc[tile] | mask) >>> 0;
                }
            }
        }
    }

    /**
     * Fused 1x1 normal-collision step resolution + occupancy update (members worlds).
     * Evaluates diagonal -> X -> Z in the exact same priority order as PathingEntity.validateAndAdvanceStep
     * without redundant zone lookups or duplicate cardinal queries on blocked tiles.
     * Returns packed `(stepX + 1) | ((stepZ + 1) << 2)` (5 = stuck).
     */
    step1x1NormalAndOcc(y: number, srcX: number, srcZ: number, dx: number, dz: number, extraFlag: number, occMask: number): number {
        if (dx === 0 && dz === 0) {
            if (occMask !== 0) {
                this.ensureSquare(srcX, srcZ, y, 1, occMask);
            }
            return 5;
        }
        const lx = srcX & 7;
        const lz = srcZ & 7;
        const nx = lx + dx;
        const nz = lz + dz;
        let stepX = 0;
        let stepZ = 0;

        // Fast interior path: all candidate tiles live in the single 8x8 zone of (srcX, srcZ).
        if (((nx | nz) & ~7) === 0) {
            const idx = ((srcX >> 3) & 0x7ff) | (((srcZ >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22);
            const page = this.pages[idx >>> 12];
            const zone = page ? page[idx & 0xfff] : undefined;
            if (zone === undefined) {
                if (occMask !== 0) {
                    const alloc = this.allocateIfAbsentByIndex(idx);
                    const tile = lx | (lz << 3);
                    alloc[tile] = (alloc[tile] | occMask) >>> 0;
                }
                return 5;
            }
            if (dz === 0) {
                const bx = (dx < 0 ? CollisionFlag.BLOCK_WEST : CollisionFlag.BLOCK_EAST) | extraFlag;
                if ((zone[nx | (lz << 3)] & bx) === 0) {
                    stepX = dx;
                }
            } else if (dx === 0) {
                const bz = (dz < 0 ? CollisionFlag.BLOCK_SOUTH : CollisionFlag.BLOCK_NORTH) | extraFlag;
                if ((zone[lx | (nz << 3)] & bz) === 0) {
                    stepZ = dz;
                }
            } else {
                const bx = (dx < 0 ? CollisionFlag.BLOCK_WEST : CollisionFlag.BLOCK_EAST) | extraFlag;
                const bz = (dz < 0 ? CollisionFlag.BLOCK_SOUTH : CollisionFlag.BLOCK_NORTH) | extraFlag;
                const okX = (zone[nx | (lz << 3)] & bx) === 0;
                const okZ = (zone[lx | (nz << 3)] & bz) === 0;
                if (okX && okZ) {
                    const bd =
                        (dx < 0
                            ? dz < 0
                                ? CollisionFlag.BLOCK_SOUTH_WEST
                                : CollisionFlag.BLOCK_NORTH_WEST
                            : dz < 0
                                ? CollisionFlag.BLOCK_SOUTH_EAST
                                : CollisionFlag.BLOCK_NORTH_EAST) | extraFlag;
                    if ((zone[nx | (nz << 3)] & bd) === 0) {
                        stepX = dx;
                        stepZ = dz;
                    } else {
                        stepX = dx;
                    }
                } else if (okX) {
                    stepX = dx;
                } else if (okZ) {
                    stepZ = dz;
                }
            }
            if (occMask !== 0) {
                const srcTile = lx | (lz << 3);
                if (stepX !== 0 || stepZ !== 0) {
                    const dstTile = (lx + stepX) | ((lz + stepZ) << 3);
                    if (this.dirtyBits !== null) this.markDirty(idx);
                    this.bumpEpoch(idx);
                    zone[srcTile] = (zone[srcTile] & ~occMask) >>> 0;
                    zone[dstTile] = (zone[dstTile] | occMask) >>> 0;
                } else if ((zone[srcTile] & occMask) !== occMask) {
                    if (this.dirtyBits !== null) this.markDirty(idx);
                    this.bumpEpoch(idx);
                    zone[srcTile] = (zone[srcTile] | occMask) >>> 0;
                }
            }
            return (stepX + 1) | ((stepZ + 1) << 2);
        }

        // Zone-border path: inline srcZone + neighbor zone lookups and occupancy writes without calling get/moveSquare/ensureSquare.
        const yBits = (y & 0x3) << 22;
        const srcZx = (srcX >> 3) & 0x7ff;
        const srcZz = (srcZ >> 3) & 0x7ff;
        const srcIdx = srcZx | (srcZz << 11) | yBits;
        const srcPage = this.pages[srcIdx >>> 12];
        const srcZone: Uint32Array | undefined = srcPage ? srcPage[srcIdx & 0xfff] : undefined;
        let dstIdx = srcIdx;
        let dstZone: Uint32Array | undefined = srcZone;

        if (dz === 0) {
            const tx = srcX + dx;
            const tIdx = ((tx >> 3) & 0x7ff) | (srcZz << 11) | yBits;
            const tp = this.pages[tIdx >>> 12];
            const tz: Uint32Array | undefined = tp ? tp[tIdx & 0xfff] : undefined;
            const bx = (dx < 0 ? CollisionFlag.BLOCK_WEST : CollisionFlag.BLOCK_EAST) | extraFlag;
            if (tz !== undefined && (tz[(tx & 7) | (lz << 3)] & bx) === 0) {
                stepX = dx;
                dstIdx = tIdx;
                dstZone = tz;
            }
        } else if (dx === 0) {
            const tzCoord = srcZ + dz;
            const tIdx = srcZx | (((tzCoord >> 3) & 0x7ff) << 11) | yBits;
            const tp = this.pages[tIdx >>> 12];
            const tz: Uint32Array | undefined = tp ? tp[tIdx & 0xfff] : undefined;
            const bz = (dz < 0 ? CollisionFlag.BLOCK_SOUTH : CollisionFlag.BLOCK_NORTH) | extraFlag;
            if (tz !== undefined && (tz[lx | ((tzCoord & 7) << 3)] & bz) === 0) {
                stepZ = dz;
                dstIdx = tIdx;
                dstZone = tz;
            }
        } else {
            const tx = srcX + dx;
            const tzCoord = srcZ + dz;
            const txIdx = (nx & ~7) === 0 ? srcIdx : (((tx >> 3) & 0x7ff) | (srcZz << 11) | yBits);
            let zX: Uint32Array | undefined = srcZone;
            if (txIdx !== srcIdx) {
                const xp = this.pages[txIdx >>> 12];
                zX = xp ? xp[txIdx & 0xfff] : undefined;
            }
            const bx = (dx < 0 ? CollisionFlag.BLOCK_WEST : CollisionFlag.BLOCK_EAST) | extraFlag;
            const okX = zX !== undefined && (zX[(tx & 7) | (lz << 3)] & bx) === 0;

            const tzIdx = (nz & ~7) === 0 ? srcIdx : (srcZx | (((tzCoord >> 3) & 0x7ff) << 11) | yBits);
            let zZ: Uint32Array | undefined = srcZone;
            if (tzIdx !== srcIdx) {
                const zp = this.pages[tzIdx >>> 12];
                zZ = zp ? zp[tzIdx & 0xfff] : undefined;
            }
            const bz = (dz < 0 ? CollisionFlag.BLOCK_SOUTH : CollisionFlag.BLOCK_NORTH) | extraFlag;
            const okZ = zZ !== undefined && (zZ[lx | ((tzCoord & 7) << 3)] & bz) === 0;

            if (okX && okZ) {
                const tdIdx = ((tx >> 3) & 0x7ff) | (((tzCoord >> 3) & 0x7ff) << 11) | yBits;
                let zD: Uint32Array | undefined;
                if (tdIdx === txIdx) {
                    zD = zX;
                } else if (tdIdx === tzIdx) {
                    zD = zZ;
                } else {
                    const dp = this.pages[tdIdx >>> 12];
                    zD = dp ? dp[tdIdx & 0xfff] : undefined;
                }
                const bd =
                    (dx < 0
                        ? dz < 0
                            ? CollisionFlag.BLOCK_SOUTH_WEST
                            : CollisionFlag.BLOCK_NORTH_WEST
                        : dz < 0
                            ? CollisionFlag.BLOCK_SOUTH_EAST
                            : CollisionFlag.BLOCK_NORTH_EAST) | extraFlag;
                if (zD !== undefined && (zD[(tx & 7) | ((tzCoord & 7) << 3)] & bd) === 0) {
                    stepX = dx;
                    stepZ = dz;
                    dstIdx = tdIdx;
                    dstZone = zD;
                } else {
                    stepX = dx;
                    dstIdx = txIdx;
                    dstZone = zX;
                }
            } else if (okX) {
                stepX = dx;
                dstIdx = txIdx;
                dstZone = zX;
            } else if (okZ) {
                stepZ = dz;
                dstIdx = tzIdx;
                dstZone = zZ;
            }
        }

        if (occMask !== 0) {
            const srcTile = lx | (lz << 3);
            if (stepX !== 0 || stepZ !== 0) {
                const dstTile = ((srcX + stepX) & 7) | (((srcZ + stepZ) & 7) << 3);
                if (dstIdx === srcIdx) {
                    if (this.dirtyBits !== null) this.markDirty(srcIdx);
                    this.bumpEpoch(srcIdx);
                    dstZone![srcTile] = (dstZone![srcTile] & ~occMask) >>> 0;
                    dstZone![dstTile] = (dstZone![dstTile] | occMask) >>> 0;
                } else {
                    if (srcZone !== undefined) {
                        if (this.dirtyBits !== null) this.markDirty(srcIdx);
                        this.bumpEpoch(srcIdx);
                        srcZone[srcTile] = (srcZone[srcTile] & ~occMask) >>> 0;
                    } else {
                        const alloc = this.allocateIfAbsentByIndex(srcIdx);
                        alloc[srcTile] = (alloc[srcTile] & ~occMask) >>> 0;
                    }
                    if (this.dirtyBits !== null) this.markDirty(dstIdx);
                    this.bumpEpoch(dstIdx);
                    dstZone![dstTile] = (dstZone![dstTile] | occMask) >>> 0;
                }
            } else if (srcZone !== undefined) {
                if ((srcZone[srcTile] & occMask) !== occMask) {
                    if (this.dirtyBits !== null) this.markDirty(srcIdx);
                    this.bumpEpoch(srcIdx);
                    srcZone[srcTile] = (srcZone[srcTile] | occMask) >>> 0;
                }
            } else {
                const alloc = this.allocateIfAbsentByIndex(srcIdx);
                alloc[srcTile] = (alloc[srcTile] | occMask) >>> 0;
            }
        }
        return (stepX + 1) | ((stepZ + 1) << 2);
    }

    /**
     * Fused 1x1 non-NORMAL collision strategy step + occupancy update (BLOCKED, INDOORS, OUTDOORS, LINE_OF_SIGHT).
     * Mirrors PathingEntity.validateAndAdvanceStep diagonal -> X -> Z evaluation order exactly.
     */
    step1x1StrategyAndOcc(y: number, srcX: number, srcZ: number, dx: number, dz: number, extraFlag: number, occMask: number, collision: CollisionType): number {
        if (dx === 0 && dz === 0) {
            if (occMask !== 0) {
                this.ensureSquare(srcX, srcZ, y, 1, occMask);
            }
            return 5;
        }
        const lx = srcX & 7;
        const lz = srcZ & 7;
        const nx = lx + dx;
        const nz = lz + dz;
        let stepX = 0;
        let stepZ = 0;

        if (((nx | nz) & ~7) === 0) {
            const idx = ((srcX >> 3) & 0x7ff) | (((srcZ >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22);
            const page = this.pages[idx >>> 12];
            const zone = page ? page[idx & 0xfff] : undefined;
            if (zone === undefined) {
                if (occMask !== 0) {
                    const alloc = this.allocateIfAbsentByIndex(idx);
                    const tile = lx | (lz << 3);
                    alloc[tile] = (alloc[tile] | occMask) >>> 0;
                }
                return 5;
            }
            if (dz === 0) {
                const bx = (dx < 0 ? CollisionFlag.BLOCK_WEST : CollisionFlag.BLOCK_EAST) | extraFlag;
                if (canMove(collision, zone[nx | (lz << 3)], bx)) {
                    stepX = dx;
                }
            } else if (dx === 0) {
                const bz = (dz < 0 ? CollisionFlag.BLOCK_SOUTH : CollisionFlag.BLOCK_NORTH) | extraFlag;
                if (canMove(collision, zone[lx | (nz << 3)], bz)) {
                    stepZ = dz;
                }
            } else {
                const bx = (dx < 0 ? CollisionFlag.BLOCK_WEST : CollisionFlag.BLOCK_EAST) | extraFlag;
                const bz = (dz < 0 ? CollisionFlag.BLOCK_SOUTH : CollisionFlag.BLOCK_NORTH) | extraFlag;
                const okX = canMove(collision, zone[nx | (lz << 3)], bx);
                const okZ = canMove(collision, zone[lx | (nz << 3)], bz);
                if (okX && okZ) {
                    const bd =
                        (dx < 0
                            ? dz < 0
                                ? CollisionFlag.BLOCK_SOUTH_WEST
                                : CollisionFlag.BLOCK_NORTH_WEST
                            : dz < 0
                                ? CollisionFlag.BLOCK_SOUTH_EAST
                                : CollisionFlag.BLOCK_NORTH_EAST) | extraFlag;
                    if (canMove(collision, zone[nx | (nz << 3)], bd)) {
                        stepX = dx;
                        stepZ = dz;
                    } else {
                        stepX = dx;
                    }
                } else if (okX) {
                    stepX = dx;
                } else if (okZ) {
                    stepZ = dz;
                }
            }
            if (occMask !== 0) {
                const srcTile = lx | (lz << 3);
                if (stepX !== 0 || stepZ !== 0) {
                    const dstTile = (lx + stepX) | ((lz + stepZ) << 3);
                    if (this.dirtyBits !== null) this.markDirty(idx);
                    this.bumpEpoch(idx);
                    zone[srcTile] = (zone[srcTile] & ~occMask) >>> 0;
                    zone[dstTile] = (zone[dstTile] | occMask) >>> 0;
                } else if ((zone[srcTile] & occMask) !== occMask) {
                    if (this.dirtyBits !== null) this.markDirty(idx);
                    this.bumpEpoch(idx);
                    zone[srcTile] = (zone[srcTile] | occMask) >>> 0;
                }
            }
            return (stepX + 1) | ((stepZ + 1) << 2);
        }

        const yBits = (y & 0x3) << 22;
        const srcZx = (srcX >> 3) & 0x7ff;
        const srcZz = (srcZ >> 3) & 0x7ff;
        const srcIdx = srcZx | (srcZz << 11) | yBits;
        const srcPage = this.pages[srcIdx >>> 12];
        const srcZone: Uint32Array | undefined = srcPage ? srcPage[srcIdx & 0xfff] : undefined;
        let dstIdx = srcIdx;
        let dstZone: Uint32Array | undefined = srcZone;

        if (dz === 0) {
            const tx = srcX + dx;
            const tIdx = ((tx >> 3) & 0x7ff) | (srcZz << 11) | yBits;
            const tp = this.pages[tIdx >>> 12];
            const tz: Uint32Array | undefined = tp ? tp[tIdx & 0xfff] : undefined;
            const bx = (dx < 0 ? CollisionFlag.BLOCK_WEST : CollisionFlag.BLOCK_EAST) | extraFlag;
            if (tz !== undefined && canMove(collision, tz[(tx & 7) | (lz << 3)], bx)) {
                stepX = dx;
                dstIdx = tIdx;
                dstZone = tz;
            }
        } else if (dx === 0) {
            const tzCoord = srcZ + dz;
            const tIdx = srcZx | (((tzCoord >> 3) & 0x7ff) << 11) | yBits;
            const tp = this.pages[tIdx >>> 12];
            const tz: Uint32Array | undefined = tp ? tp[tIdx & 0xfff] : undefined;
            const bz = (dz < 0 ? CollisionFlag.BLOCK_SOUTH : CollisionFlag.BLOCK_NORTH) | extraFlag;
            if (tz !== undefined && canMove(collision, tz[lx | ((tzCoord & 7) << 3)], bz)) {
                stepZ = dz;
                dstIdx = tIdx;
                dstZone = tz;
            }
        } else {
            const tx = srcX + dx;
            const tzCoord = srcZ + dz;
            const txIdx = (nx & ~7) === 0 ? srcIdx : (((tx >> 3) & 0x7ff) | (srcZz << 11) | yBits);
            let zX: Uint32Array | undefined = srcZone;
            if (txIdx !== srcIdx) {
                const xp = this.pages[txIdx >>> 12];
                zX = xp ? xp[txIdx & 0xfff] : undefined;
            }
            const bx = (dx < 0 ? CollisionFlag.BLOCK_WEST : CollisionFlag.BLOCK_EAST) | extraFlag;
            const okX = zX !== undefined && canMove(collision, zX[(tx & 7) | (lz << 3)], bx);

            const tzIdx = (nz & ~7) === 0 ? srcIdx : (srcZx | (((tzCoord >> 3) & 0x7ff) << 11) | yBits);
            let zZ: Uint32Array | undefined = srcZone;
            if (tzIdx !== srcIdx) {
                const zp = this.pages[tzIdx >>> 12];
                zZ = zp ? zp[tzIdx & 0xfff] : undefined;
            }
            const bz = (dz < 0 ? CollisionFlag.BLOCK_SOUTH : CollisionFlag.BLOCK_NORTH) | extraFlag;
            const okZ = zZ !== undefined && canMove(collision, zZ[lx | ((tzCoord & 7) << 3)], bz);

            if (okX && okZ) {
                const tdIdx = ((tx >> 3) & 0x7ff) | (((tzCoord >> 3) & 0x7ff) << 11) | yBits;
                let zD: Uint32Array | undefined;
                if (tdIdx === txIdx) {
                    zD = zX;
                } else if (tdIdx === tzIdx) {
                    zD = zZ;
                } else {
                    const dp = this.pages[tdIdx >>> 12];
                    zD = dp ? dp[tdIdx & 0xfff] : undefined;
                }
                const bd =
                    (dx < 0
                        ? dz < 0
                            ? CollisionFlag.BLOCK_SOUTH_WEST
                            : CollisionFlag.BLOCK_NORTH_WEST
                        : dz < 0
                            ? CollisionFlag.BLOCK_SOUTH_EAST
                            : CollisionFlag.BLOCK_NORTH_EAST) | extraFlag;
                if (zD !== undefined && canMove(collision, zD[(tx & 7) | ((tzCoord & 7) << 3)], bd)) {
                    stepX = dx;
                    stepZ = dz;
                    dstIdx = tdIdx;
                    dstZone = zD;
                } else {
                    stepX = dx;
                    dstIdx = txIdx;
                    dstZone = zX;
                }
            } else if (okX) {
                stepX = dx;
                dstIdx = txIdx;
                dstZone = zX;
            } else if (okZ) {
                stepZ = dz;
                dstIdx = tzIdx;
                dstZone = zZ;
            }
        }

        if (occMask !== 0) {
            const srcTile = lx | (lz << 3);
            if (stepX !== 0 || stepZ !== 0) {
                const dstTile = ((srcX + stepX) & 7) | (((srcZ + stepZ) & 7) << 3);
                if (dstIdx === srcIdx) {
                    if (this.dirtyBits !== null) this.markDirty(srcIdx);
                    this.bumpEpoch(srcIdx);
                    dstZone![srcTile] = (dstZone![srcTile] & ~occMask) >>> 0;
                    dstZone![dstTile] = (dstZone![dstTile] | occMask) >>> 0;
                } else {
                    if (srcZone !== undefined) {
                        if (this.dirtyBits !== null) this.markDirty(srcIdx);
                        this.bumpEpoch(srcIdx);
                        srcZone[srcTile] = (srcZone[srcTile] & ~occMask) >>> 0;
                    } else {
                        const alloc = this.allocateIfAbsentByIndex(srcIdx);
                        alloc[srcTile] = (alloc[srcTile] & ~occMask) >>> 0;
                    }
                    if (this.dirtyBits !== null) this.markDirty(dstIdx);
                    this.bumpEpoch(dstIdx);
                    dstZone![dstTile] = (dstZone![dstTile] | occMask) >>> 0;
                }
            } else if (srcZone !== undefined) {
                if ((srcZone[srcTile] & occMask) !== occMask) {
                    if (this.dirtyBits !== null) this.markDirty(srcIdx);
                    this.bumpEpoch(srcIdx);
                    srcZone[srcTile] = (srcZone[srcTile] | occMask) >>> 0;
                }
            } else {
                const alloc = this.allocateIfAbsentByIndex(srcIdx);
                alloc[srcTile] = (alloc[srcTile] | occMask) >>> 0;
            }
        }
        return (stepX + 1) | ((stepZ + 1) << 2);
    }

    /**
     * Fused 2x2 normal-collision step + occupancy update (members worlds).
     * Mirrors PathingEntity.validateAndAdvanceStep (width === 2: checks cardinal X then Z, no diagonal).
     */
    step2x2NormalAndOcc(y: number, srcX: number, srcZ: number, dx: number, dz: number, extraFlag: number, occMask: number): number {
        if (dx === 0 && dz === 0) {
            if (occMask !== 0) {
                this.ensureSquare(srcX, srcZ, y, 2, occMask);
            }
            return 5;
        }
        const lx = srcX & 7;
        const lz = srcZ & 7;
        let stepX = 0;
        let stepZ = 0;

        const minX = dx < 0 ? lx - 1 : lx;
        const maxX = dx > 0 ? lx + 2 : lx + 1;
        const minZ = dz < 0 ? lz - 1 : lz;
        const maxZ = dz > 0 ? lz + 2 : lz + 1;

        if (minX >= 0 && maxX <= 7 && minZ >= 0 && maxZ <= 7) {
            const idx = ((srcX >> 3) & 0x7ff) | (((srcZ >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22);
            const page = this.pages[idx >>> 12];
            const zone = page ? page[idx & 0xfff] : undefined;
            if (zone === undefined) {
                if (occMask !== 0) {
                    this.ensureSquare(srcX, srcZ, y, 2, occMask);
                }
                return 5;
            }
            if (dx !== 0) {
                if (dx < 0) {
                    if (
                        (zone[(lx - 1) | (lz << 3)] & (CollisionFlag.BLOCK_SOUTH_WEST | extraFlag)) === 0 &&
                        (zone[(lx - 1) | ((lz + 1) << 3)] & (CollisionFlag.BLOCK_NORTH_WEST | extraFlag)) === 0
                    ) {
                        stepX = -1;
                    }
                } else {
                    if (
                        (zone[(lx + 2) | (lz << 3)] & (CollisionFlag.BLOCK_SOUTH_EAST | extraFlag)) === 0 &&
                        (zone[(lx + 2) | ((lz + 1) << 3)] & (CollisionFlag.BLOCK_NORTH_EAST | extraFlag)) === 0
                    ) {
                        stepX = 1;
                    }
                }
            }
            if (stepX === 0 && dz !== 0) {
                if (dz < 0) {
                    if (
                        (zone[lx | ((lz - 1) << 3)] & (CollisionFlag.BLOCK_SOUTH_WEST | extraFlag)) === 0 &&
                        (zone[(lx + 1) | ((lz - 1) << 3)] & (CollisionFlag.BLOCK_SOUTH_EAST | extraFlag)) === 0
                    ) {
                        stepZ = -1;
                    }
                } else {
                    if (
                        (zone[lx | ((lz + 2) << 3)] & (CollisionFlag.BLOCK_NORTH_WEST | extraFlag)) === 0 &&
                        (zone[(lx + 1) | ((lz + 2) << 3)] & (CollisionFlag.BLOCK_NORTH_EAST | extraFlag)) === 0
                    ) {
                        stepZ = 1;
                    }
                }
            }
            if (occMask !== 0) {
                const ot = lx | (lz << 3);
                if (stepX !== 0 || stepZ !== 0) {
                    if (this.dirtyBits !== null) this.markDirty(idx);
                    this.bumpEpoch(idx);
                    const invMask = ~occMask;
                    zone[ot] = (zone[ot] & invMask) >>> 0;
                    zone[ot + 1] = (zone[ot + 1] & invMask) >>> 0;
                    zone[ot + 8] = (zone[ot + 8] & invMask) >>> 0;
                    zone[ot + 9] = (zone[ot + 9] & invMask) >>> 0;
                    const nt = (lx + stepX) | ((lz + stepZ) << 3);
                    zone[nt] = (zone[nt] | occMask) >>> 0;
                    zone[nt + 1] = (zone[nt + 1] | occMask) >>> 0;
                    zone[nt + 8] = (zone[nt + 8] | occMask) >>> 0;
                    zone[nt + 9] = (zone[nt + 9] | occMask) >>> 0;
                } else if (((zone[ot] & zone[ot + 1] & zone[ot + 8] & zone[ot + 9]) & occMask) !== occMask) {
                    if (this.dirtyBits !== null) this.markDirty(idx);
                    this.bumpEpoch(idx);
                    zone[ot] = (zone[ot] | occMask) >>> 0;
                    zone[ot + 1] = (zone[ot + 1] | occMask) >>> 0;
                    zone[ot + 8] = (zone[ot + 8] | occMask) >>> 0;
                    zone[ot + 9] = (zone[ot + 9] | occMask) >>> 0;
                }
            }
            return (stepX + 1) | ((stepZ + 1) << 2);
        }

        const yBits = (y & 0x3) << 22;
        if (dx !== 0) {
            const tx = dx < 0 ? srcX - 1 : srcX + 2;
            const zxBits = (tx >> 3) & 0x7ff;
            const tlx = tx & 7;
            const b0 = (dx < 0 ? CollisionFlag.BLOCK_SOUTH_WEST : CollisionFlag.BLOCK_SOUTH_EAST) | extraFlag;
            const b1 = (dx < 0 ? CollisionFlag.BLOCK_NORTH_WEST : CollisionFlag.BLOCK_NORTH_EAST) | extraFlag;
            if (lz < 7) {
                const idx0 = zxBits | (((srcZ >> 3) & 0x7ff) << 11) | yBits;
                const p0 = this.pages[idx0 >>> 12];
                const z0 = p0 ? p0[idx0 & 0xfff] : undefined;
                if (z0 !== undefined && (z0[tlx | (lz << 3)] & b0) === 0 && (z0[tlx | ((lz + 1) << 3)] & b1) === 0) {
                    stepX = dx;
                }
            } else if ((this.get(tx, srcZ, y) & b0) === 0 && (this.get(tx, srcZ + 1, y) & b1) === 0) {
                stepX = dx;
            }
        }
        if (stepX === 0 && dz !== 0) {
            const tz = dz < 0 ? srcZ - 1 : srcZ + 2;
            const zzBits = (((tz >> 3) & 0x7ff) << 11) | yBits;
            const tlz = (tz & 7) << 3;
            const b0 = (dz < 0 ? CollisionFlag.BLOCK_SOUTH_WEST : CollisionFlag.BLOCK_NORTH_WEST) | extraFlag;
            const b1 = (dz < 0 ? CollisionFlag.BLOCK_SOUTH_EAST : CollisionFlag.BLOCK_NORTH_EAST) | extraFlag;
            if (lx < 7) {
                const idx0 = ((srcX >> 3) & 0x7ff) | zzBits;
                const p0 = this.pages[idx0 >>> 12];
                const z0 = p0 ? p0[idx0 & 0xfff] : undefined;
                if (z0 !== undefined && (z0[lx | tlz] & b0) === 0 && (z0[(lx + 1) | tlz] & b1) === 0) {
                    stepZ = dz;
                }
            } else if ((this.get(srcX, tz, y) & b0) === 0 && (this.get(srcX + 1, tz, y) & b1) === 0) {
                stepZ = dz;
            }
        }

        if (occMask !== 0) {
            if (stepX !== 0 || stepZ !== 0) {
                this.moveSquare(srcX, srcZ, y, srcX + stepX, srcZ + stepZ, y, 2, occMask);
            } else if (lx <= 6 && lz <= 6) {
                const srcIdx = ((srcX >> 3) & 0x7ff) | (((srcZ >> 3) & 0x7ff) << 11) | yBits;
                const sp = this.pages[srcIdx >>> 12];
                const sz = sp ? sp[srcIdx & 0xfff] : undefined;
                if (sz !== undefined) {
                    const ot = lx | (lz << 3);
                    if (((sz[ot] & sz[ot + 1] & sz[ot + 8] & sz[ot + 9]) & occMask) !== occMask) {
                        if (this.dirtyBits !== null) this.markDirty(srcIdx);
                        this.bumpEpoch(srcIdx);
                        sz[ot] = (sz[ot] | occMask) >>> 0;
                        sz[ot + 1] = (sz[ot + 1] | occMask) >>> 0;
                        sz[ot + 8] = (sz[ot + 8] | occMask) >>> 0;
                        sz[ot + 9] = (sz[ot + 9] | occMask) >>> 0;
                    }
                } else {
                    this.ensureSquare(srcX, srcZ, y, 2, occMask);
                }
            } else {
                this.ensureSquare(srcX, srcZ, y, 2, occMask);
            }
        }
        return (stepX + 1) | ((stepZ + 1) << 2);
    }

    /**
     * Fused 2x2 non-NORMAL collision strategy step + occupancy update (BLOCKED, INDOORS, OUTDOORS, LINE_OF_SIGHT).
     * Mirrors PathingEntity.validateAndAdvanceStep (width === 2: checks cardinal X then Z, no diagonal).
     */
    step2x2StrategyAndOcc(y: number, srcX: number, srcZ: number, dx: number, dz: number, extraFlag: number, occMask: number, collision: CollisionType): number {
        if (dx === 0 && dz === 0) {
            if (occMask !== 0) {
                this.ensureSquare(srcX, srcZ, y, 2, occMask);
            }
            return 5;
        }
        const lx = srcX & 7;
        const lz = srcZ & 7;
        let stepX = 0;
        let stepZ = 0;

        const minX = dx < 0 ? lx - 1 : lx;
        const maxX = dx > 0 ? lx + 2 : lx + 1;
        const minZ = dz < 0 ? lz - 1 : lz;
        const maxZ = dz > 0 ? lz + 2 : lz + 1;

        if (minX >= 0 && maxX <= 7 && minZ >= 0 && maxZ <= 7) {
            const idx = ((srcX >> 3) & 0x7ff) | (((srcZ >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22);
            const page = this.pages[idx >>> 12];
            const zone = page ? page[idx & 0xfff] : undefined;
            if (zone === undefined) {
                if (occMask !== 0) {
                    this.ensureSquare(srcX, srcZ, y, 2, occMask);
                }
                return 5;
            }
            if (dx !== 0) {
                if (dx < 0) {
                    if (
                        canMove(collision, zone[(lx - 1) | (lz << 3)], CollisionFlag.BLOCK_SOUTH_WEST | extraFlag) &&
                        canMove(collision, zone[(lx - 1) | ((lz + 1) << 3)], CollisionFlag.BLOCK_NORTH_WEST | extraFlag)
                    ) {
                        stepX = -1;
                    }
                } else {
                    if (
                        canMove(collision, zone[(lx + 2) | (lz << 3)], CollisionFlag.BLOCK_SOUTH_EAST | extraFlag) &&
                        canMove(collision, zone[(lx + 2) | ((lz + 1) << 3)], CollisionFlag.BLOCK_NORTH_EAST | extraFlag)
                    ) {
                        stepX = 1;
                    }
                }
            }
            if (stepX === 0 && dz !== 0) {
                if (dz < 0) {
                    if (
                        canMove(collision, zone[lx | ((lz - 1) << 3)], CollisionFlag.BLOCK_SOUTH_WEST | extraFlag) &&
                        canMove(collision, zone[(lx + 1) | ((lz - 1) << 3)], CollisionFlag.BLOCK_SOUTH_EAST | extraFlag)
                    ) {
                        stepZ = -1;
                    }
                } else {
                    if (
                        canMove(collision, zone[lx | ((lz + 2) << 3)], CollisionFlag.BLOCK_NORTH_WEST | extraFlag) &&
                        canMove(collision, zone[(lx + 1) | ((lz + 2) << 3)], CollisionFlag.BLOCK_NORTH_EAST | extraFlag)
                    ) {
                        stepZ = 1;
                    }
                }
            }
            if (occMask !== 0) {
                const ot = lx | (lz << 3);
                if (stepX !== 0 || stepZ !== 0) {
                    if (this.dirtyBits !== null) this.markDirty(idx);
                    this.bumpEpoch(idx);
                    const invMask = ~occMask;
                    zone[ot] = (zone[ot] & invMask) >>> 0;
                    zone[ot + 1] = (zone[ot + 1] & invMask) >>> 0;
                    zone[ot + 8] = (zone[ot + 8] & invMask) >>> 0;
                    zone[ot + 9] = (zone[ot + 9] & invMask) >>> 0;
                    const nt = (lx + stepX) | ((lz + stepZ) << 3);
                    zone[nt] = (zone[nt] | occMask) >>> 0;
                    zone[nt + 1] = (zone[nt + 1] | occMask) >>> 0;
                    zone[nt + 8] = (zone[nt + 8] | occMask) >>> 0;
                    zone[nt + 9] = (zone[nt + 9] | occMask) >>> 0;
                } else if (((zone[ot] & zone[ot + 1] & zone[ot + 8] & zone[ot + 9]) & occMask) !== occMask) {
                    if (this.dirtyBits !== null) this.markDirty(idx);
                    this.bumpEpoch(idx);
                    zone[ot] = (zone[ot] | occMask) >>> 0;
                    zone[ot + 1] = (zone[ot + 1] | occMask) >>> 0;
                    zone[ot + 8] = (zone[ot + 8] | occMask) >>> 0;
                    zone[ot + 9] = (zone[ot + 9] | occMask) >>> 0;
                }
            }
            return (stepX + 1) | ((stepZ + 1) << 2);
        }

        if (dx !== 0) {
            if (dx < 0) {
                if (
                    canMove(collision, this.get(srcX - 1, srcZ, y), CollisionFlag.BLOCK_SOUTH_WEST | extraFlag) &&
                    canMove(collision, this.get(srcX - 1, srcZ + 1, y), CollisionFlag.BLOCK_NORTH_WEST | extraFlag)
                ) {
                    stepX = -1;
                }
            } else {
                if (
                    canMove(collision, this.get(srcX + 2, srcZ, y), CollisionFlag.BLOCK_SOUTH_EAST | extraFlag) &&
                    canMove(collision, this.get(srcX + 2, srcZ + 1, y), CollisionFlag.BLOCK_NORTH_EAST | extraFlag)
                ) {
                    stepX = 1;
                }
            }
        }
        if (stepX === 0 && dz !== 0) {
            if (dz < 0) {
                if (
                    canMove(collision, this.get(srcX, srcZ - 1, y), CollisionFlag.BLOCK_SOUTH_WEST | extraFlag) &&
                    canMove(collision, this.get(srcX + 1, srcZ - 1, y), CollisionFlag.BLOCK_SOUTH_EAST | extraFlag)
                ) {
                    stepZ = -1;
                }
            } else {
                if (
                    canMove(collision, this.get(srcX, srcZ + 2, y), CollisionFlag.BLOCK_NORTH_WEST | extraFlag) &&
                    canMove(collision, this.get(srcX + 1, srcZ + 2, y), CollisionFlag.BLOCK_NORTH_EAST | extraFlag)
                ) {
                    stepZ = 1;
                }
            }
        }

        if (occMask !== 0) {
            if (stepX !== 0 || stepZ !== 0) {
                this.moveSquare(srcX, srcZ, y, srcX + stepX, srcZ + stepZ, y, 2, occMask);
            } else {
                this.ensureSquare(srcX, srcZ, y, 2, occMask);
            }
        }
        return (stepX + 1) | ((stepZ + 1) << 2);
    }

    private changeSquare(x: number, z: number, y: number, size: number, mask: number, add: boolean): void {
        if (size === 1) {
            const idx = ((x >> 3) & 0x7ff) | (((z >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22);
            const zone = this.allocateIfAbsentByIndex(idx);
            const tile = (x & 0x7) | ((z & 0x7) << 3);
            zone[tile] = (add ? zone[tile] | mask : zone[tile] & ~mask) >>> 0;
            return;
        }
        for (let dx = 0; dx < size; dx++) {
            for (let dz = 0; dz < size; dz++) {
                if (add) {
                    this.add(x + dx, z + dz, y, mask);
                } else {
                    this.remove(x + dx, z + dz, y, mask);
                }
            }
        }
    }

    private changeWallStraight(x: number, z: number, y: number, angle: number, blockrange: boolean, add: boolean): void {
        if (angle === LocAngle.WEST) {
            const west = blockrange ? CollisionFlag.WALL_WEST | CollisionFlag.WALL_WEST_PROJ_BLOCKER : CollisionFlag.WALL_WEST;
            const east = blockrange ? CollisionFlag.WALL_EAST | CollisionFlag.WALL_EAST_PROJ_BLOCKER : CollisionFlag.WALL_EAST;
            this.applyWallPair(x, z, y, west, x - 1, z, y, east, add);
        } else if (angle === LocAngle.NORTH) {
            const north = blockrange ? CollisionFlag.WALL_NORTH | CollisionFlag.WALL_NORTH_PROJ_BLOCKER : CollisionFlag.WALL_NORTH;
            const south = blockrange ? CollisionFlag.WALL_SOUTH | CollisionFlag.WALL_SOUTH_PROJ_BLOCKER : CollisionFlag.WALL_SOUTH;
            this.applyWallPair(x, z, y, north, x, z + 1, y, south, add);
        } else if (angle === LocAngle.EAST) {
            const east = blockrange ? CollisionFlag.WALL_EAST | CollisionFlag.WALL_EAST_PROJ_BLOCKER : CollisionFlag.WALL_EAST;
            const west = blockrange ? CollisionFlag.WALL_WEST | CollisionFlag.WALL_WEST_PROJ_BLOCKER : CollisionFlag.WALL_WEST;
            this.applyWallPair(x, z, y, east, x + 1, z, y, west, add);
        } else if (angle === LocAngle.SOUTH) {
            const south = blockrange ? CollisionFlag.WALL_SOUTH | CollisionFlag.WALL_SOUTH_PROJ_BLOCKER : CollisionFlag.WALL_SOUTH;
            const north = blockrange ? CollisionFlag.WALL_NORTH | CollisionFlag.WALL_NORTH_PROJ_BLOCKER : CollisionFlag.WALL_NORTH;
            this.applyWallPair(x, z, y, south, x, z - 1, y, north, add);
        }
    }

    private changeWallCorner(x: number, z: number, y: number, angle: number, blockrange: boolean, add: boolean): void {
        if (angle === LocAngle.WEST) {
            const nw = blockrange ? CollisionFlag.WALL_NORTH_WEST | CollisionFlag.WALL_NORTH_WEST_PROJ_BLOCKER : CollisionFlag.WALL_NORTH_WEST;
            const se = blockrange ? CollisionFlag.WALL_SOUTH_EAST | CollisionFlag.WALL_SOUTH_EAST_PROJ_BLOCKER : CollisionFlag.WALL_SOUTH_EAST;
            this.applyWallPair(x, z, y, nw, x - 1, z + 1, y, se, add);
        } else if (angle === LocAngle.NORTH) {
            const ne = blockrange ? CollisionFlag.WALL_NORTH_EAST | CollisionFlag.WALL_NORTH_EAST_PROJ_BLOCKER : CollisionFlag.WALL_NORTH_EAST;
            const sw = blockrange ? CollisionFlag.WALL_SOUTH_WEST | CollisionFlag.WALL_SOUTH_WEST_PROJ_BLOCKER : CollisionFlag.WALL_SOUTH_WEST;
            this.applyWallPair(x, z, y, ne, x + 1, z + 1, y, sw, add);
        } else if (angle === LocAngle.EAST) {
            const se = blockrange ? CollisionFlag.WALL_SOUTH_EAST | CollisionFlag.WALL_SOUTH_EAST_PROJ_BLOCKER : CollisionFlag.WALL_SOUTH_EAST;
            const nw = blockrange ? CollisionFlag.WALL_NORTH_WEST | CollisionFlag.WALL_NORTH_WEST_PROJ_BLOCKER : CollisionFlag.WALL_NORTH_WEST;
            this.applyWallPair(x, z, y, se, x + 1, z - 1, y, nw, add);
        } else if (angle === LocAngle.SOUTH) {
            const sw = blockrange ? CollisionFlag.WALL_SOUTH_WEST | CollisionFlag.WALL_SOUTH_WEST_PROJ_BLOCKER : CollisionFlag.WALL_SOUTH_WEST;
            const ne = blockrange ? CollisionFlag.WALL_NORTH_EAST | CollisionFlag.WALL_NORTH_EAST_PROJ_BLOCKER : CollisionFlag.WALL_NORTH_EAST;
            this.applyWallPair(x, z, y, sw, x - 1, z - 1, y, ne, add);
        }
    }

    private changeWallL(x: number, z: number, y: number, angle: number, blockrange: boolean, add: boolean): void {
        const west = blockrange ? CollisionFlag.WALL_WEST | CollisionFlag.WALL_WEST_PROJ_BLOCKER : CollisionFlag.WALL_WEST;
        const east = blockrange ? CollisionFlag.WALL_EAST | CollisionFlag.WALL_EAST_PROJ_BLOCKER : CollisionFlag.WALL_EAST;
        const north = blockrange ? CollisionFlag.WALL_NORTH | CollisionFlag.WALL_NORTH_PROJ_BLOCKER : CollisionFlag.WALL_NORTH;
        const south = blockrange ? CollisionFlag.WALL_SOUTH | CollisionFlag.WALL_SOUTH_PROJ_BLOCKER : CollisionFlag.WALL_SOUTH;

        if (angle === LocAngle.WEST) {
            this.applyWallSingle(x, z, y, north | west, add);
            this.applyWallSingle(x - 1, z, y, east, add);
            this.applyWallSingle(x, z + 1, y, south, add);
        } else if (angle === LocAngle.NORTH) {
            this.applyWallSingle(x, z, y, north | east, add);
            this.applyWallSingle(x, z + 1, y, south, add);
            this.applyWallSingle(x + 1, z, y, west, add);
        } else if (angle === LocAngle.EAST) {
            this.applyWallSingle(x, z, y, south | east, add);
            this.applyWallSingle(x + 1, z, y, west, add);
            this.applyWallSingle(x, z - 1, y, north, add);
        } else if (angle === LocAngle.SOUTH) {
            this.applyWallSingle(x, z, y, south | west, add);
            this.applyWallSingle(x, z - 1, y, north, add);
            this.applyWallSingle(x - 1, z, y, east, add);
        }
    }

    private applyWallPair(srcX: number, srcZ: number, srcY: number, srcMask: number, dstX: number, dstZ: number, dstY: number, dstMask: number, add: boolean): void {
        this.applyWallSingle(srcX, srcZ, srcY, srcMask, add);
        this.applyWallSingle(dstX, dstZ, dstY, dstMask, add);
    }

    private applyWallSingle(x: number, z: number, y: number, mask: number, add: boolean): void {
        if (add) {
            this.add(x, z, y, mask);
        } else {
            this.remove(x, z, y, mask);
        }
    }
}
