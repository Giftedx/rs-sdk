import { describe, expect, test } from 'bun:test';
import { BotSDK } from '../index';
import { BotActions } from '../actions';

/**
 * The server answers a click on a target the player cannot path to with
 * "I can't reach that!" and no effect. The SDK waits must end on that message
 * and return, so the caller can send the click again: openShop waited its full
 * 10 s (about 17 ticks) on a shopkeeper behind a counter.
 */
function harness() {
    const sdk = new BotSDK({ botUsername: 'test', password: 'test', autoLaunchBrowser: false });
    const internal = sdk as any;
    internal.state = {
        tick: 1, player: { x: 3200, z: 3200, level: 0, animId: -1 }, inventory: [],
        skills: [{ name: 'Smithing', experience: 0, level: 99, baseLevel: 99 }],
        nearbyNpcs: [{ index: 7, name: 'Shop keeper', x: 3201, z: 3200, distance: 1, optionsWithIndex: [{ text: 'Trade', opIndex: 3 }] }],
        nearbyLocs: [{ id: 1276, name: 'Tree', x: 3201, z: 3201, distance: 1, reachable: true, optionsWithIndex: [{ text: 'Chop down', opIndex: 1 }] }],
        nearbyPlayers: [],
        gameMessages: [], dialog: { isOpen: false }, interface: { isOpen: false }, shop: { isOpen: false },
        trade: { isOpen: false },
    };
    const bot = new BotActions(sdk);
    const refuse = () => {
        internal.state.tick += 1;
        internal.state.gameMessages = [{ type: 0, text: "I can't reach that!", tick: internal.state.tick, observationId: 1000 + internal.state.tick }];
        setTimeout(() => { for (const listener of internal.stateListeners) listener(internal.state); }, 5);
        return { success: true, message: 'dispatched' };
    };
    return { sdk, bot, internal, refuse };
}

describe("SDK waits end on \"I can't reach that!\"", () => {
    test('openShop returns cant_reach at once', async () => {
        const h = harness();
        h.sdk.sendInteractNpc = async () => h.refuse();
        const t0 = Date.now();
        const result = await h.bot.openShop(/shop keeper/i);
        expect(result).toMatchObject({ success: false, reason: 'cant_reach', message: 'Cannot reach Shop keeper' });
        expect(Date.now() - t0).toBeLessThan(2000);
    });

    test('openShop still opens the shop when the server opens it', async () => {
        const h = harness();
        h.sdk.sendInteractNpc = async () => {
            h.internal.state.shop = { isOpen: true, title: 'General Store' };
            setTimeout(() => { for (const listener of h.internal.stateListeners) listener(h.internal.state); }, 5);
            return { success: true, message: 'dispatched' };
        };
        expect(await h.bot.openShop(/shop keeper/i)).toMatchObject({ success: true });
    });

    test('openShop ignores a "can\'t reach" message from before the click', async () => {
        const h = harness();
        h.internal.state.gameMessages = [{ type: 0, text: "I can't reach that!", tick: 1, observationId: 900 }];
        h.sdk.sendInteractNpc = async () => {
            h.internal.state.shop = { isOpen: true, title: 'General Store' };
            setTimeout(() => { for (const listener of h.internal.stateListeners) listener(h.internal.state); }, 5);
            return { success: true, message: 'dispatched' };
        };
        expect(await h.bot.openShop(/shop keeper/i)).toMatchObject({ success: true });
    });

    test('chopTree returns at once on a tree it cannot reach', async () => {
        const h = harness();
        h.sdk.sendInteractLoc = async () => h.refuse();
        const t0 = Date.now();
        expect(await h.bot.chopTree(/^tree$/i)).toMatchObject({ success: false, message: 'Cannot reach Tree' });
        expect(Date.now() - t0).toBeLessThan(2000);
    });

    test('the anvil and furnace interface waits and the trade request check the message', async () => {
        const src = await Bun.file(new URL('../actions.ts', import.meta.url)).text();
        expect(src).toContain('|| this.helpers.checkCantReachMessage(anvilMsgBaseline),');
        expect(src).toContain('|| this.helpers.checkCantReachMessage(furnaceMsgBaseline),');
        expect(src).toContain("if (state.trade?.isOpen !== true && this.helpers.checkCantReachMessage(msgBaseline)) {");
    });
});
