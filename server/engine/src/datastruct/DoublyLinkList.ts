import DoublyLinkable from '#/datastruct/DoublyLinkable.js';

const DONE: IteratorResult<never> = { value: undefined as never, done: true };
const EMPTY_ITER: IterableIterator<never> = {
    next() {
        return DONE;
    },
    [Symbol.iterator]() {
        return this;
    }
} as unknown as IterableIterator<never>;

class DoublyLinkListIterator<T extends DoublyLinkable> implements IterableIterator<T> {
    private readonly list: DoublyLinkList<T>;
    private readonly reverse: boolean;
    private started: boolean = false;
    private savedCursor: DoublyLinkable | null = null;

    constructor(list: DoublyLinkList<T>, reverse: boolean) {
        this.list = list;
        this.reverse = reverse;
    }

    [Symbol.iterator](): IterableIterator<T> {
        return this;
    }

    next(): IteratorResult<T> {
        let link: T | null;
        if (!this.started) {
            this.started = true;
            link = this.reverse ? this.list.tail() : this.list.head();
        } else {
            // the loop body may have removed the node we were about to visit
            this.list.cursor = this.savedCursor?.prev2 ? this.savedCursor : null;
            link = this.reverse ? this.list.prev() : this.list.next();
        }
        if (link === null) {
            return DONE;
        }
        this.savedCursor = this.list.cursor;
        return { value: link, done: false };
    }
}

export default class DoublyLinkList<T extends DoublyLinkable> {
    private readonly sentinel: DoublyLinkable = new DoublyLinkable();
    public cursor: DoublyLinkable | null = null;

    constructor() {
        this.sentinel.next2 = this.sentinel;
        this.sentinel.prev2 = this.sentinel;
    }

    addTail(node: T): void {
        if (node.prev2) {
            node.unlink2();
        }
        node.prev2 = this.sentinel.prev2;
        node.next2 = this.sentinel;
        if (node.prev2) {
            node.prev2.next2 = node;
        }
        node.next2.prev2 = node;
    }

    removeHead(): T | null {
        const node: T | null = this.sentinel.next2 as T | null;
        if (node === this.sentinel) {
            return null;
        }
        node?.unlink2();
        return node;
    }

    getSentinel(): DoublyLinkable {
        return this.sentinel;
    }

    head(): T | null {
        const node: T | null = this.sentinel.next2 as T | null;
        if (node === this.sentinel) {
            this.cursor = null;
            return null;
        }
        this.cursor = node?.next2 || null;
        return node;
    }

    tail(): T | null {
        const node: T | null = this.sentinel.prev2 as T | null;
        if (node === this.sentinel) {
            this.cursor = null;
            return null;
        }
        this.cursor = node?.prev2 || null;
        return node;
    }

    next(): T | null {
        const node: T | null = this.cursor as T | null;
        if (node === this.sentinel) {
            this.cursor = null;
            return null;
        }
        this.cursor = node?.next2 || null;
        return node;
    }

    prev(): T | null {
        const node: T | null = this.cursor as T | null;
        if (node === this.sentinel) {
            this.cursor = null;
            return null;
        }
        this.cursor = node?.prev2 || null;
        return node;
    }

    isEmpty(): boolean {
        return this.sentinel.next2 === this.sentinel;
    }

    all(reverse = false): IterableIterator<T> {
        if (this.sentinel.next2 === this.sentinel) {
            this.cursor = null;
            return EMPTY_ITER;
        }
        return new DoublyLinkListIterator(this, reverse);
    }

    forEach(cb: (node: T) => void): void {
        const sentinel = this.sentinel;
        let node = sentinel.next2;
        while (node && node !== sentinel) {
            const next: DoublyLinkable | null = node.next2;
            cb(node as T);
            // the loop body may have removed the node we were about to visit
            node = next?.prev2 ? next : null;
        }
    }
}
