import { CollisionFlag, CollisionType, LocAngle, LocShape } from '#/engine/routefinder/flags.js';
import { canMove } from '#/engine/routefinder/CollisionStrategy.js';

export default class CollisionEngine {
    private static readonly ZONE_SIZE = 8;
    private static readonly ZONE_TILE_COUNT = CollisionEngine.ZONE_SIZE * CollisionEngine.ZONE_SIZE;

    // 24-bit zoneIndex -> 12-bit hi (4096) x 12-bit lo (4096) sparse page table.
    private readonly pages: ((Uint32Array | undefined)[] | undefined)[] = new Array(4096);
    private count: number = 0;
    private baseline: Map<number, Uint32Array> | null = null;
    private dirtyPages: (Uint8Array | undefined)[] | null = null;
    private dirtyList: number[] | null = null;

    static zoneIndex(x: number, z: number, y: number): number {
        return ((x >> 3) & 0x7ff) | (((z >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22);
    }

    private markDirty(zoneIndex: number): void {
        const pages = this.dirtyPages;
        if (pages === null) return;
        const hi = zoneIndex >>> 12;
        let bits = pages[hi];
        if (!bits) {
            bits = new Uint8Array(512);
            pages[hi] = bits;
        }
        const lo = zoneIndex & 0xfff;
        const byte = lo >>> 3;
        const bit = 1 << (lo & 7);
        if ((bits[byte] & bit) === 0) {
            bits[byte] |= bit;
            this.dirtyList!.push(zoneIndex);
        }
    }

    freezeBaseline(): void {
        const snap = new Map<number, Uint32Array>();
        for (let hi = 0; hi < 4096; hi++) {
            const page = this.pages[hi];
            if (!page) continue;
            const hiShift = hi << 12;
            for (let lo = 0; lo < 4096; lo++) {
                const zone = page[lo];
                if (zone !== undefined) {
                    snap.set(hiShift | lo, zone.slice());
                }
            }
        }
        this.baseline = snap;
        this.dirtyPages = new Array(4096);
        this.dirtyList = [];
    }

    restoreBaseline(): boolean {
        if (this.baseline === null || this.dirtyPages === null || this.dirtyList === null) {
            return false;
        }
        const dirtyPages = this.dirtyPages;
        const dirtyList = this.dirtyList;
        this.dirtyPages = null;
        this.dirtyList = null;
        try {
            for (let i = 0; i < dirtyList.length; i++) {
                const idx = dirtyList[i];
                const hi = idx >>> 12;
                const lo = idx & 0xfff;
                const bits = dirtyPages[hi];
                if (bits) bits[lo >>> 3] = 0;
                const base = this.baseline.get(idx);
                if (base !== undefined) {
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
            }
            dirtyList.length = 0;
        } finally {
            this.dirtyPages = dirtyPages;
            this.dirtyList = dirtyList;
        }
        return true;
    }

    private static tileIndex(x: number, z: number): number {
        return (x & 0x7) | ((z & 0x7) << 3);
    }

    private allocateIfAbsentByIndex(zoneIndex: number): Uint32Array {
        if (this.dirtyPages !== null) {
            this.markDirty(zoneIndex);
        }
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

    deallocateIfPresent(x: number, z: number, y: number): void {
        const idx = ((x >> 3) & 0x7ff) | (((z >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22);
        if (this.dirtyPages !== null) {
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
        let mask = CollisionFlag.LOC;
        if (blockrange) {
            mask |= CollisionFlag.LOC_PROJ_BLOCKER;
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
                    if (this.dirtyPages !== null) this.markDirty(oldIdx);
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
                    if (this.dirtyPages !== null) this.markDirty(oldIdx);
                    oldZone[oldTile] = (oldZone[oldTile] & invMask) >>> 0;
                } else {
                    const alloc = this.allocateIfAbsentByIndex(oldIdx);
                    alloc[oldTile] = (alloc[oldTile] & invMask) >>> 0;
                }
                const newPage = this.pages[newIdx >>> 12];
                const newZone = newPage ? newPage[newIdx & 0xfff] : undefined;
                if (newZone !== undefined) {
                    if (this.dirtyPages !== null) this.markDirty(newIdx);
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
                        if (this.dirtyPages !== null) this.markDirty(oldIdx);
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
            const hasDirty = this.dirtyPages !== null;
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
                            else if (hasDirty) this.markDirty(idx);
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
                if (this.dirtyPages !== null) this.markDirty(idx);
                zone[tile] = (zone[tile] | mask) >>> 0;
                return;
            }
            const alloc = this.allocateIfAbsentByIndex(idx);
            alloc[tile] = (alloc[tile] | mask) >>> 0;
            return;
        }
        const yBits = (y & 0x3) << 22;
        const hasDirty = this.dirtyPages !== null;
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
                    if (this.dirtyPages !== null) this.markDirty(idx);
                    zone[srcTile] = (zone[srcTile] & ~occMask) >>> 0;
                    zone[dstTile] = (zone[dstTile] | occMask) >>> 0;
                } else if ((zone[srcTile] & occMask) !== occMask) {
                    if (this.dirtyPages !== null) this.markDirty(idx);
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
                    if (this.dirtyPages !== null) this.markDirty(srcIdx);
                    dstZone![srcTile] = (dstZone![srcTile] & ~occMask) >>> 0;
                    dstZone![dstTile] = (dstZone![dstTile] | occMask) >>> 0;
                } else {
                    if (srcZone !== undefined) {
                        if (this.dirtyPages !== null) this.markDirty(srcIdx);
                        srcZone[srcTile] = (srcZone[srcTile] & ~occMask) >>> 0;
                    } else {
                        const alloc = this.allocateIfAbsentByIndex(srcIdx);
                        alloc[srcTile] = (alloc[srcTile] & ~occMask) >>> 0;
                    }
                    if (this.dirtyPages !== null) this.markDirty(dstIdx);
                    dstZone![dstTile] = (dstZone![dstTile] | occMask) >>> 0;
                }
            } else if (srcZone !== undefined) {
                if ((srcZone[srcTile] & occMask) !== occMask) {
                    if (this.dirtyPages !== null) this.markDirty(srcIdx);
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
                    if (this.dirtyPages !== null) this.markDirty(idx);
                    zone[srcTile] = (zone[srcTile] & ~occMask) >>> 0;
                    zone[dstTile] = (zone[dstTile] | occMask) >>> 0;
                } else if ((zone[srcTile] & occMask) !== occMask) {
                    if (this.dirtyPages !== null) this.markDirty(idx);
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
                    if (this.dirtyPages !== null) this.markDirty(srcIdx);
                    dstZone![srcTile] = (dstZone![srcTile] & ~occMask) >>> 0;
                    dstZone![dstTile] = (dstZone![dstTile] | occMask) >>> 0;
                } else {
                    if (srcZone !== undefined) {
                        if (this.dirtyPages !== null) this.markDirty(srcIdx);
                        srcZone[srcTile] = (srcZone[srcTile] & ~occMask) >>> 0;
                    } else {
                        const alloc = this.allocateIfAbsentByIndex(srcIdx);
                        alloc[srcTile] = (alloc[srcTile] & ~occMask) >>> 0;
                    }
                    if (this.dirtyPages !== null) this.markDirty(dstIdx);
                    dstZone![dstTile] = (dstZone![dstTile] | occMask) >>> 0;
                }
            } else if (srcZone !== undefined) {
                if ((srcZone[srcTile] & occMask) !== occMask) {
                    if (this.dirtyPages !== null) this.markDirty(srcIdx);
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
                    if (this.dirtyPages !== null) this.markDirty(idx);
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
                    if (this.dirtyPages !== null) this.markDirty(idx);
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
                    (this.get(srcX - 1, srcZ, y) & (CollisionFlag.BLOCK_SOUTH_WEST | extraFlag)) === 0 &&
                    (this.get(srcX - 1, srcZ + 1, y) & (CollisionFlag.BLOCK_NORTH_WEST | extraFlag)) === 0
                ) {
                    stepX = -1;
                }
            } else {
                if (
                    (this.get(srcX + 2, srcZ, y) & (CollisionFlag.BLOCK_SOUTH_EAST | extraFlag)) === 0 &&
                    (this.get(srcX + 2, srcZ + 1, y) & (CollisionFlag.BLOCK_NORTH_EAST | extraFlag)) === 0
                ) {
                    stepX = 1;
                }
            }
        }
        if (stepX === 0 && dz !== 0) {
            if (dz < 0) {
                if (
                    (this.get(srcX, srcZ - 1, y) & (CollisionFlag.BLOCK_SOUTH_WEST | extraFlag)) === 0 &&
                    (this.get(srcX + 1, srcZ - 1, y) & (CollisionFlag.BLOCK_SOUTH_EAST | extraFlag)) === 0
                ) {
                    stepZ = -1;
                }
            } else {
                if (
                    (this.get(srcX, srcZ + 2, y) & (CollisionFlag.BLOCK_NORTH_WEST | extraFlag)) === 0 &&
                    (this.get(srcX + 1, srcZ + 2, y) & (CollisionFlag.BLOCK_NORTH_EAST | extraFlag)) === 0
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
        const west = this.wallMask(CollisionFlag.WALL_WEST, CollisionFlag.WALL_WEST_PROJ_BLOCKER, blockrange);
        const east = this.wallMask(CollisionFlag.WALL_EAST, CollisionFlag.WALL_EAST_PROJ_BLOCKER, blockrange);
        const north = this.wallMask(CollisionFlag.WALL_NORTH, CollisionFlag.WALL_NORTH_PROJ_BLOCKER, blockrange);
        const south = this.wallMask(CollisionFlag.WALL_SOUTH, CollisionFlag.WALL_SOUTH_PROJ_BLOCKER, blockrange);

        if (angle === LocAngle.WEST) {
            this.applyWallPair(x, z, y, west, x - 1, z, y, east, add);
        } else if (angle === LocAngle.NORTH) {
            this.applyWallPair(x, z, y, north, x, z + 1, y, south, add);
        } else if (angle === LocAngle.EAST) {
            this.applyWallPair(x, z, y, east, x + 1, z, y, west, add);
        } else if (angle === LocAngle.SOUTH) {
            this.applyWallPair(x, z, y, south, x, z - 1, y, north, add);
        }

        if (blockrange) {
            this.changeWallStraight(x, z, y, angle, false, add);
        }
    }

    private changeWallCorner(x: number, z: number, y: number, angle: number, blockrange: boolean, add: boolean): void {
        const northWest = this.wallMask(CollisionFlag.WALL_NORTH_WEST, CollisionFlag.WALL_NORTH_WEST_PROJ_BLOCKER, blockrange);
        const southEast = this.wallMask(CollisionFlag.WALL_SOUTH_EAST, CollisionFlag.WALL_SOUTH_EAST_PROJ_BLOCKER, blockrange);
        const northEast = this.wallMask(CollisionFlag.WALL_NORTH_EAST, CollisionFlag.WALL_NORTH_EAST_PROJ_BLOCKER, blockrange);
        const southWest = this.wallMask(CollisionFlag.WALL_SOUTH_WEST, CollisionFlag.WALL_SOUTH_WEST_PROJ_BLOCKER, blockrange);

        if (angle === LocAngle.WEST) {
            this.applyWallPair(x, z, y, northWest, x - 1, z + 1, y, southEast, add);
        } else if (angle === LocAngle.NORTH) {
            this.applyWallPair(x, z, y, northEast, x + 1, z + 1, y, southWest, add);
        } else if (angle === LocAngle.EAST) {
            this.applyWallPair(x, z, y, southEast, x + 1, z - 1, y, northWest, add);
        } else if (angle === LocAngle.SOUTH) {
            this.applyWallPair(x, z, y, southWest, x - 1, z - 1, y, northEast, add);
        }

        if (blockrange) {
            this.changeWallCorner(x, z, y, angle, false, add);
        }
    }

    private changeWallL(x: number, z: number, y: number, angle: number, blockrange: boolean, add: boolean): void {
        const west = this.wallMask(CollisionFlag.WALL_WEST, CollisionFlag.WALL_WEST_PROJ_BLOCKER, blockrange);
        const east = this.wallMask(CollisionFlag.WALL_EAST, CollisionFlag.WALL_EAST_PROJ_BLOCKER, blockrange);
        const north = this.wallMask(CollisionFlag.WALL_NORTH, CollisionFlag.WALL_NORTH_PROJ_BLOCKER, blockrange);
        const south = this.wallMask(CollisionFlag.WALL_SOUTH, CollisionFlag.WALL_SOUTH_PROJ_BLOCKER, blockrange);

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

        if (blockrange) {
            this.changeWallL(x, z, y, angle, false, add);
        }
    }

    private wallMask(normal: number, projectile: number, blockrange: boolean): number {
        if (blockrange) {
            return projectile;
        }
        return normal;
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
