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

function makeHelpers(locs: NearbyLoc[], player = { worldX: 3200, worldZ: 3200, level: 0 }) {
    const calls: string[] = [];
    let currentLocs = locs;
    const sdk: any = {
        getNearbyLocs: () => currentLocs,
        getState: () => ({
            tick: 1,
            player,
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
    for (const [id, name, x, z] of [
        [3785, 'Arena Exit', 2916, 3629], [3786, 'Arena Exit', 2917, 3629],
        [3782, 'Arena Entrance', 2897, 3618], [3783, 'Arena Entrance', 2897, 3619],
    ] as const) {
        test(`the return route opens ${name} ${id} once from the mountain side`, async () => {
            const door = makeLoc({ id, name, x, z, distance: 0 });
            const player = { worldX: x, worldZ: z, level: 0 };
            const direct = makeHelpers([door], player);
            expect(await direct.helpers.openDoorAt(x, z)).toBe('opened');
            expect(direct.calls).toEqual([`interact:${x},${z},${id},1`]);
            const fallback = makeHelpers([door], player);
            expect(await fallback.helpers.tryOpenBlockingDoor()).toBe(true);
            expect(fallback.calls).toEqual(direct.calls);
        });

        test(`opportunistic routing cannot start the Dad encounter via ${id}`, async () => {
            const door = makeLoc({ id, name, x, z, distance: 1 });
            const h = makeHelpers([door], { worldX: x - 1, worldZ: z - 1, level: 0 });
            expect(await h.helpers.tryOpenBlockingDoor()).toBe(false);
            expect(await h.helpers.openDoorAt(x, z)).toBe('not_found');
            expect(h.calls).toEqual([]);
        });
    }

    test('a distant arena door requires a planned crossing', async () => {
        const door = makeLoc({ id: 3786, name: 'Arena Exit', x: 2917, z: 3629, distance: 4 });
        const h = makeHelpers([door], { worldX: 2916, worldZ: 3633, level: 0 });
        expect(await h.helpers.tryOpenBlockingDoor()).toBe(false);
        expect(h.calls).toEqual([]);
        expect(await h.helpers.openDoorAt(2917, 3629)).toBe('opened');
        expect(h.calls).toEqual(['interact:2917,3629,3786,1']);
    });

    test('a stale plane or unrelated arena object does not trigger a door click', async () => {
        const exit = makeLoc({ id: 3786, name: 'Arena Exit', x: 2917, z: 3629 });
        const h = makeHelpers([{ ...exit, level: 1 }, { ...exit, id: 99, x: 2916 }],
            { worldX: 2917, worldZ: 3629, level: 0 });
        expect(await h.helpers.tryOpenBlockingDoor()).toBe(false);
        expect(await h.helpers.openDoorAt(2917, 3629)).toBe('not_found');
        expect(h.calls).toEqual([]);
    });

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

    test('a closed curtain on the route opens like a door', async () => {
        // loc_1528, 16 of them stand in walls that the path planner treats as doors.
        const curtain = makeLoc({ id: 1528, name: 'Curtain', x: 3291, z: 3031 });
        const planned = makeHelpers([curtain]);
        expect(await planned.helpers.openDoorAt(3291, 3031)).toBe('opened');
        const stuck = makeHelpers([curtain]);
        expect(await stuck.helpers.tryOpenBlockingDoor()).toBe(true);
        expect(stuck.calls).toEqual(['interact:3291,3031,1528,1']);
    });

    test('a wall that opens in a quest or a random event stays closed', async () => {
        for (const [id, name] of [[2606, 'Wall'], [3390, 'Odd looking wall'], [4545, 'Strange wall'], [3626, 'Wall']] as const) {
            const h = makeHelpers([makeLoc({ id, name, x: 3201, z: 3200 })]);
            expect(await h.helpers.openDoorAt(3201, 3200)).toBe('not_found');
            expect(await h.helpers.tryOpenBlockingDoor()).toBe(false);
            expect(h.calls).toEqual([]);
        }
    });
});
