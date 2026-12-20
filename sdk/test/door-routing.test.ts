import { describe, expect, test } from 'bun:test';
import { ActionHelpers } from '../actions-helpers';
import type { NearbyLoc } from '../types';

function makeLoc(overrides: Partial<NearbyLoc> & Pick<NearbyLoc, 'id' | 'name' | 'x' | 'z'>): NearbyLoc {
    return {
        distance: 2,
        level: 0,
        reachable: true,
        options: ['Open'],
        optionsWithIndex: [{ text: 'Open', opIndex: 1 }],
        ...overrides,
    };
}

function makeHelpers(locs: NearbyLoc[]) {
    const calls: string[] = [];
    let currentLocs = locs;
    const sdk: any = {
        getNearbyLocs: () => currentLocs,
        getState: () => ({
            tick: 1,
            player: { worldX: 3200, worldZ: 3200, level: 0 },
            nearbyLocs: currentLocs,
            gameMessages: [],
        }),
        sendInteractLoc: async (x: number, z: number, id: number, op: number) => {
            calls.push(`interact:${x},${z},${id},${op}`);
            currentLocs = currentLocs.map(l =>
                l.x === x && l.z === z && l.id === id
                    ? { ...l, optionsWithIndex: [{ text: 'Close', opIndex: 1 }] }
                    : l,
            );
            return { success: true };
        },
        waitForCondition: async (pred: (state: any) => boolean) => {
            const state = sdk.getState();
            if (pred(state)) return state;
            throw new Error('timeout');
        },
    };
    const helpers = new ActionHelpers(sdk);
    return {
        helpers,
        calls,
        setLocs: (next: NearbyLoc[]) => { currentLocs = next; },
    };
}

describe('door routing helpers', () => {
    test('tryOpenBlockingDoor ignores furniture and unreachable doors', async () => {
        const drawer = makeLoc({ id: 1, name: 'Drawers', x: 3201, z: 3200, distance: 1 });
        const chest = makeLoc({ id: 2, name: 'Chest', x: 3200, z: 3201, distance: 1 });
        const blockedDoor = makeLoc({ id: 3, name: 'Door', x: 3202, z: 3200, distance: 2, reachable: false });
        const reachableDoor = makeLoc({ id: 4, name: 'Gate', x: 3204, z: 3200, distance: 4, reachable: true });
        const h = makeHelpers([drawer, chest, blockedDoor, reachableDoor]);

        const opened = await h.helpers.tryOpenBlockingDoor(10);

        expect(opened).toBe(true);
        expect(h.calls).toEqual(['interact:3204,3200,4,1']);
    });

    test('openDoorAt returns not_found for non-passage furniture without sending interactLoc', async () => {
        const drawer = makeLoc({ id: 10, name: 'Drawers', x: 2655, z: 3299, distance: 1 });
        const h = makeHelpers([drawer]);

        const result = await h.helpers.openDoorAt(2655, 3299);

        expect(result).toBe('not_found');
        expect(h.calls).toEqual([]);
    });

    test('openDoorAt walks adjacent before interacting when door is explicitly unreachable', async () => {
        const door = makeLoc({ id: 20, name: 'Door', x: 2611, z: 3394, distance: 5, reachable: false });
        const h = makeHelpers([door]);
        (h.helpers as any).walkAdjacentTo = async (x: number, z: number) => {
            h.calls.push(`walkAdjacent:${x},${z}`);
            h.setLocs([{ ...door, distance: 1, reachable: true }]);
            return true;
        };

        const result = await h.helpers.openDoorAt(2611, 3394);

        expect(result).toBe('opened');
        expect(h.calls).toEqual(['walkAdjacent:2611,3394', 'interact:2611,3394,20,1']);
    });

    test('openDoorAt keeps direct single-click interact when door is reachable', async () => {
        const door = makeLoc({ id: 30, name: 'Door', x: 3205, z: 3200, distance: 5, reachable: true });
        const h = makeHelpers([door]);
        (h.helpers as any).walkAdjacentTo = async (x: number, z: number) => {
            h.calls.push(`walkAdjacent:${x},${z}`);
            return true;
        };

        const result = await h.helpers.openDoorAt(3205, 3200);

        expect(result).toBe('opened');
        expect(h.calls).toEqual(['interact:3205,3200,30,1']);
    });
});
