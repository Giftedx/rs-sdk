import { CoordGrid } from '#/engine/CoordGrid.js';
import Zone from '#/engine/zone/Zone.js';
import ZoneGrid from '#/engine/zone/ZoneGrid.js';

export default class ZoneMap {
    static zoneIndex(x: number, z: number, level: number): number {
        return ((x >> 3) & 0x7ff) | (((z >> 3) & 0x7ff) << 11) | ((level & 0x3) << 22);
    }

    static unpackIndex(index: number): CoordGrid {
        const x: number = (index & 0x7ff) << 3;
        const z: number = ((index >> 11) & 0x7ff) << 3;
        const level: number = index >> 22;
        return { x, z, level };
    }

    private readonly pages: ((Zone | undefined)[] | undefined)[] = new Array(4096);
    private readonly zoneList: Zone[] = [];
    private readonly grids: Map<number, ZoneGrid>;

    constructor() {
        this.grids = new Map();
    }

    zone(x: number, z: number, level: number): Zone {
        const zoneIndex: number = ((x >> 3) & 0x7ff) | (((z >> 3) & 0x7ff) << 11) | ((level & 0x3) << 22);
        return this.zoneByIndex(zoneIndex);
    }

    zoneIfPresent(x: number, z: number, level: number): Zone | undefined {
        const zoneIndex: number = ((x >> 3) & 0x7ff) | (((z >> 3) & 0x7ff) << 11) | ((level & 0x3) << 22);
        const page = this.pages[zoneIndex >>> 12];
        return page ? page[zoneIndex & 0xfff] : undefined;
    }

    zoneByIndex(index: number): Zone {
        const hi: number = index >>> 12;
        let page = this.pages[hi];
        if (!page) {
            page = new Array(4096);
            this.pages[hi] = page;
        }
        const lo: number = index & 0xfff;
        let zone: Zone | undefined = page[lo];
        if (typeof zone === 'undefined') {
            zone = new Zone(index);
            page[lo] = zone;
            this.zoneList.push(zone);
        }
        return zone;
    }

    grid(level: number): ZoneGrid {
        let grid: ZoneGrid | undefined = this.grids.get(level);
        if (typeof grid == 'undefined') {
            grid = new ZoneGrid();
            this.grids.set(level, grid);
        }
        return grid;
    }

    zoneCount(): number {
        return this.zoneList.length;
    }

    locCount(): number {
        let total: number = 0;
        for (let i = 0; i < this.zoneList.length; i++) {
            total += this.zoneList[i].totalLocs;
        }
        return total;
    }

    objCount(): number {
        let total: number = 0;
        for (let i = 0; i < this.zoneList.length; i++) {
            total += this.zoneList[i].totalObjs;
        }
        return total;
    }
}
