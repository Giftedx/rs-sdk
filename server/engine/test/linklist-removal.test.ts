import { expect, test } from 'bun:test';

import DoublyLinkable from '../src/datastruct/DoublyLinkable';
import DoublyLinkList from '../src/datastruct/DoublyLinkList';
import Linkable from '../src/datastruct/Linkable';
import LinkList from '../src/datastruct/LinkList';

for (const reverse of [false, true]) {
    test(`all(${reverse}) stops at a node that the loop body removed`, () => {
        const list = new LinkList<Linkable>();
        const nodes = [new Linkable(), new Linkable(), new Linkable()];
        nodes.forEach(node => list.addTail(node));
        const seen: Linkable[] = [];
        for (const node of list.all(reverse)) {
            seen.push(node);
            list.clear();
        }
        expect(seen).toEqual([nodes[reverse ? 2 : 0]!]);

        const list2 = new DoublyLinkList<DoublyLinkable>();
        const nodes2 = [new DoublyLinkable(), new DoublyLinkable(), new DoublyLinkable()];
        nodes2.forEach(node => list2.addTail(node));
        const seen2: DoublyLinkable[] = [];
        for (const node of list2.all(reverse)) {
            seen2.push(node);
            nodes2.forEach(other => other.unlink2());
        }
        expect(seen2).toEqual([nodes2[reverse ? 2 : 0]!]);
    });
}

test('forEach stops at a node that the callback removed, and still allows removal of the current node', () => {
    const fill = () => {
        const list = new DoublyLinkList<DoublyLinkable>();
        const nodes = [new DoublyLinkable(), new DoublyLinkable(), new DoublyLinkable()];
        nodes.forEach(node => list.addTail(node));
        return { list, nodes };
    };
    const all = fill();
    const seen: DoublyLinkable[] = [];
    all.list.forEach(node => {
        seen.push(node);
        all.nodes.forEach(other => other.unlink2());
    });
    expect(seen).toEqual([all.nodes[0]!]);

    const own = fill();
    let count = 0;
    own.list.forEach(node => {
        count++;
        node.unlink2();
    });
    expect(count).toBe(3);
    expect(own.list.isEmpty()).toBe(true);
});
