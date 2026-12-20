import { describe, expect, test } from 'bun:test';
import { BotSDK } from '../index';
import { BotActions } from '../actions';

/**
 * pickupItem acts on the first free tick: it sends the click on the tick it is called, and it returns on the state that
 * shows the item in the inventory. A fixed wait of one tick before the click and one after the gain cost 2 ticks a
 * pickup (route chain 50261125121 seed 7, tourist-trap t12174-12176: the gain showed at t12175, the next walk went at
 * t12176). The server needs neither wait: content player/scripts/pickup.rs2:10-26.
 */
function harness(item = { id: 314, name: 'Feather', x: 3201, z: 3200, distance: 1, count: 1 }) {
    const sdk = new BotSDK({ botUsername: 'test', password: 'test', autoLaunchBrowser: false });
    const internal = sdk as any;
    internal.state = {
        tick: 1, player: { x: 3200, z: 3200, worldX: 3200, worldZ: 3200, level: 0, animId: -1 }, inventory: [],
        skills: [], nearbyNpcs: [], nearbyLocs: [], nearbyPlayers: [], groundItems: [item],
        gameMessages: [], dialog: { isOpen: false, options: [] }, interface: { isOpen: false }, shop: { isOpen: false },
        bank: { isOpen: false }, trade: { isOpen: false },
    };
    let next: (() => void)[] = [];
    // One server tick every 5 ms: the effects queued by a click land in the next tick's state.
    const clock = setInterval(() => {
        internal.state = { ...internal.state, tick: internal.state.tick + 1 };
        for (const f of next) f();
        next = [];
        for (const listener of internal.stateListeners) listener(internal.state);
    }, 5);
    const sent: number[] = [];
    sdk.sendPickup = async () => {
        sent.push(internal.state.tick);
        next.push(() => {
            internal.state.inventory = [{ slot: 0, id: item.id, name: item.name, count: item.count }];
            internal.state.groundItems = [];
        });
        return { success: true, message: 'dispatched' };
    };
    return { sdk, bot: new BotActions(sdk), internal, sent, stop: () => clearInterval(clock) };
}

describe('pickupItem acts on the first free tick', () => {
    test('it sends the click at once and returns on the state that shows the gain', async () => {
        const h = harness();
        try {
            const result = await h.bot.pickupItem(/feather/i);
            expect(result).toMatchObject({ success: true });
            expect(h.sent).toEqual([1]);
            // The click goes in tick 1, the server takes the item in tick 2, and the call returns on that state.
            expect(h.internal.state.tick).toBe(2);
        } finally {
            h.stop();
        }
    });
});

describe('walkTo acts on the first free tick after a door', () => {
    test('it walks on the state that shows the door open, with no fixed wait', async () => {
        // The walk loop needs a large stub, so this checks the source: openDoorAt returns on the state that shows the
        // door open, and no door script holds the player after the loc change (doors.rs2:6-20,
        // open_and_close_doors.rs2:9-35, doubledoors.rs2:40-51).
        const src = (await Bun.file(new URL('../actions.ts', import.meta.url)).text()).replace(/\r\n/g, '\n');
        const route = src.slice(src.indexOf('private async _walkToRoute'), src.indexOf('private async _walkToRoute') + 12000);
        expect(route).toContain("if (result === 'opened' || result === 'already_open') {\n                                        // No wait");
        expect(route).not.toMatch(/doorRetryCount\+\+;\s*await this\.sdk\.waitForTicks\(1\);/);
        expect(route).not.toMatch(/requiredDoorKeys\.delete\(dk\);\s*await this\.sdk\.waitForTicks\(1\);/);
    });
});
