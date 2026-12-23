import Linkable from '#/datastruct/Linkable.js';

const DONE: IteratorResult<never> = { value: undefined as never, done: true };
const EMPTY_ITER: IterableIterator<never> = {
    next() {
        return DONE;
    },
    [Symbol.iterator]() {
        return this;
    }
} as unknown as IterableIterator<never>;

class LinkListIterator<T extends Linkable> implements IterableIterator<T> {
    private readonly list: LinkList<T>;
    private readonly reverse: boolean;
    private started: boolean = false;
    private savedCursor: Linkable | null = null;

    constructor(list: LinkList<T>, reverse: boolean) {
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
            this.list.cursor = this.savedCursor?.prev ? this.savedCursor : null;
            link = this.reverse ? this.list.prev() : this.list.next();
        }
        if (link === null) {
            return DONE;
        }
        this.savedCursor = this.list.cursor;
        return { value: link, done: false };
    }
}

export default class LinkList<T extends Linkable> {
    private readonly sentinel: Linkable = new Linkable();
    public cursor: Linkable | null = null;

    constructor() {
        this.sentinel.next = this.sentinel;
        this.sentinel.prev = this.sentinel;
    }

    // push
    addTail(node: T): void {
        if (node.prev) {
            node.unlink();
        }
        node.prev = this.sentinel.prev;
        node.next = this.sentinel;
        if (node.prev) {
            node.prev.next = node;
        }
        node.next.prev = node;
    }

    addHead(node: T): void {
        if (node.prev) {
            node.unlink();
        }
        node.prev = this.sentinel;
        node.next = this.sentinel.next;
        node.prev.next = node;
        if (node.next) {
            node.next.prev = node;
        }
    }

    // pop
    removeHead(): T | null {
        const node: T | null = this.sentinel.next as T | null;
        if (node === this.sentinel) {
            return null;
        }
        node?.unlink();
        return node;
    }

    head(): T | null {
        const node: T | null = this.sentinel.next as T | null;
        if (node === this.sentinel) {
            this.cursor = null;
            return null;
        }
        this.cursor = node?.next || null;
        return node;
    }

    isEmpty(): boolean {
        return this.sentinel.next === this.sentinel;
    }

    tail(): T | null {
        const node: T | null = this.sentinel.prev as T | null;
        if (node === this.sentinel) {
            this.cursor = null;
            return null;
        }
        this.cursor = node?.prev || null;
        return node;
    }

    next(): T | null {
        const node: T | null = this.cursor as T | null;
        if (node === this.sentinel) {
            this.cursor = null;
            return null;
        }
        this.cursor = node?.next || null;
        return node;
    }

    prev(): T | null {
        const node: T | null = this.cursor as T | null;
        if (node === this.sentinel) {
            this.cursor = null;
            return null;
        }
        this.cursor = node?.prev || null;
        return node;
    }

    clear(): void {
        while (true) {
            const node: T | null = this.sentinel.next as T | null;
            if (node === this.sentinel) {
                return;
            }
            node?.unlink();
        }
    }

    all(reverse = false): IterableIterator<T> {
        if (this.sentinel.next === this.sentinel) {
            this.cursor = null;
            return EMPTY_ITER;
        }
        return new LinkListIterator(this, reverse);
    }
}
