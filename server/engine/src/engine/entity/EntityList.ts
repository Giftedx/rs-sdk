import Entity from '#/engine/entity/Entity.js';
import Npc from '#/engine/entity/Npc.js';

// inspired by https://github.com/rsmod/rsmod/blob/master/game/src/main/kotlin/org/rsmod/game/model/mob/list/MobList.kt
abstract class EntityList<T extends Entity> extends Array<T | undefined> {
    // constructor
    private readonly free: Set<number>;
    protected readonly indexPadding: number;
    protected readonly ids: Int32Array;

    // runtime
    protected lastUsedIndex: number = 0;
    private activeVersion: number = 0;
    private activeCacheVersion: number = -1;
    private activeCache: T[] = [];
    private activeIds: Int32Array = new Int32Array(0);

    protected constructor(size: number, indexPadding: number) {
        super(size);
        this.ids = new Int32Array(size).fill(-1);
        this.free = new Set<number>(Array.from({ length: size }, (_, index) => index));
        this.indexPadding = indexPadding;
    }

    next(_: boolean = false, start: number = this.lastUsedIndex + 1): number {
        const length: number = this.ids.length;
        for (let index: number = start; index < length; index++) {
            if (this.ids[index] === -1) {
                return index;
            }
        }
        for (let index: number = this.indexPadding; index < start; index++) {
            if (this.ids[index] === -1) {
                return index;
            }
        }
        throw new Error('[EntityList] no space for new entities');
    }

    *[Symbol.iterator](): ArrayIterator<T> {
        for (const index of this.ids) {
            if (index === -1) {
                continue;
            }
            const entity: T | undefined = this[index];
            if (typeof entity === 'undefined') {
                continue;
            }
            yield entity;
        }
    }

    prepareActiveCache(): T[] {
        if (this.activeCacheVersion !== this.activeVersion) {
            const cache: T[] = [];
            const idsArr: number[] = [];
            const ids = this.ids;
            for (let id = 0; id < ids.length; id++) {
                const index = ids[id];
                if (index === -1) {
                    continue;
                }
                const entity = this[index];
                if (typeof entity === 'undefined') {
                    continue;
                }
                cache.push(entity);
                idsArr.push(id);
            }
            this.activeCache = cache;
            this.activeIds = Int32Array.from(idsArr);
            this.activeCacheVersion = this.activeVersion;
        }
        return this.activeCache;
    }

    getActiveVersion(): number {
        return this.activeVersion;
    }

    getActiveIds(): Int32Array {
        return this.activeIds;
    }

    getSlotIds(): Int32Array {
        return this.ids;
    }

    forEachActive(fn: (entity: T) => void): void {
        const cache = this.prepareActiveCache();
        const v = this.activeVersion;
        const cachedIds = this.activeIds;
        for (let i = 0; i < cache.length; i++) {
            fn(cache[i]);
            if (this.activeVersion !== v) {
                const ids = this.ids;
                for (let id = cachedIds[i] + 1; id < ids.length; id++) {
                    const index = ids[id];
                    if (index === -1) {
                        continue;
                    }
                    const entity = this[index];
                    if (typeof entity !== 'undefined') {
                        fn(entity);
                    }
                }
                return;
            }
        }
    }

    get count(): number {
        return Math.max(this.length - this.free.size, 0);
    }

    get(id: number): T | undefined {
        if (id < 0 || id >= this.ids.length) {
            return;
        }

        const index: number = this.ids[id];
        return index !== -1 ? this[index] : undefined;
    }

    set(id: number, entity: T): void {
        if (id < 0 || id >= this.ids.length || this.ids[id] !== -1) {
            throw new Error(`[EntityList] invalid or occupied id ${id}`);
        }

        if (!this.free.size) {
            throw new Error('[EntityList] cannot find available entities slot.');
        }

        const index = this.free.values().next().value!;
        this.free.delete(index);
        this.ids[id] = index;
        this[index] = entity;
        this.lastUsedIndex = id;
        this.activeVersion++;
    }

    remove(id: number): void {
        if (id < 0 || id >= this.ids.length) {
            return;
        }

        const index: number = this.ids[id];
        if (index !== -1) {
            this.ids[id] = -1;
            this.free.add(index);
            delete this[index];
            this.activeVersion++;
        }
    }

    reset(): void {
        this.length = 0;
        this.ids.fill(-1);
        this.free.clear();
        for (let i: number = 0; i < this.ids.length; i++) {
            this.free.add(i);
        }
        this.activeVersion++;
    }
}

export class NpcList extends EntityList<Npc> {
    constructor(size: number) {
        super(size, 0);
    }
}
