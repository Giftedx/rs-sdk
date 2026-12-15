import { CollisionFlag, LocAngle, LocShape } from '#/engine/routefinder/flags.js';

export default class CollisionEngine {
    private static readonly ZONE_SIZE = 8;
    private static readonly ZONE_TILE_COUNT = CollisionEngine.ZONE_SIZE * CollisionEngine.ZONE_SIZE;

    // 24-bit zoneIndex -> 12-bit hi (4096) x 12-bit lo (4096) sparse page table.
    private readonly pages: ((Uint32Array | undefined)[] | undefined)[] = new Array(4096);
    private count: number = 0;
    private baseline: Map<number, Uint32Array> | null = null;
    private dirtyZones: Set<number> | null = null;

    static zoneIndex(x: number, z: number, y: number): number {
        return ((x >> 3) & 0x7ff) | (((z >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22);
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
        this.dirtyZones = new Set<number>();
    }

    restoreBaseline(): boolean {
        if (this.baseline === null || this.dirtyZones === null) {
            return false;
        }
        const dirty = this.dirtyZones;
        this.dirtyZones = null;
        try {
            for (const idx of dirty) {
                const base = this.baseline.get(idx);
                const hi = idx >>> 12;
                const lo = idx & 0xfff;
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
            dirty.clear();
        } finally {
            this.dirtyZones = dirty;
        }
        return true;
    }

    private static tileIndex(x: number, z: number): number {
        return (x & 0x7) | ((z & 0x7) << 3);
    }

    private allocateIfAbsentByIndex(zoneIndex: number): Uint32Array {
        if (this.dirtyZones !== null) {
            this.dirtyZones.add(zoneIndex);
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
        if (this.dirtyZones !== null) {
            this.dirtyZones.add(idx);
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
                const zone = this.allocateIfAbsentByIndex(oldIdx);
                zone[oldTile] = (zone[oldTile] & invMask) >>> 0;
                zone[newTile] = (zone[newTile] | mask) >>> 0;
            } else {
                const oldZone = this.allocateIfAbsentByIndex(oldIdx);
                oldZone[oldTile] = (oldZone[oldTile] & invMask) >>> 0;
                const newZone = this.allocateIfAbsentByIndex(newIdx);
                newZone[newTile] = (newZone[newTile] | mask) >>> 0;
            }
            return;
        }
        this.changeSquare(oldX, oldZ, oldY, size, mask, false);
        this.changeSquare(newX, newZ, newY, size, mask, true);
    }

    ensureSquare(x: number, z: number, y: number, size: number, mask: number): void {
        if (size === 1) {
            const idx = ((x >> 3) & 0x7ff) | (((z >> 3) & 0x7ff) << 11) | ((y & 0x3) << 22);
            const zone = this.allocateIfAbsentByIndex(idx);
            const tile = (x & 0x7) | ((z & 0x7) << 3);
            if ((zone[tile] & mask) !== mask) {
                zone[tile] = (zone[tile] | mask) >>> 0;
            }
            return;
        }
        this.changeSquare(x, z, y, size, mask, true);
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
