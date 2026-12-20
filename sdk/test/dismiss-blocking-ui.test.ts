/**
 * Logic test for bot.dismissBlockingUI() — no bot required.
 *
 * Regression for the harvested report msqgybjn: the helper used to hardcode
 * sendClickDialog(0), but "Click here to continue" is published at the
 * server-assigned index 1, so every dismiss attempt was rejected and any
 * continue-dialog silently wedged all subsequent BotActions calls.
 */

import { describe, expect, test } from 'bun:test';
import { BotSDK } from '../index';
import { BotActions } from '../actions';
import type { ActionResult, BotWorldState, DialogOption } from '../types';

function makeOption(index: number, text: string): DialogOption {
    return { index, text, componentId: 6224, buttonType: 6 };
}

function makeState(opts: { dialogOpen: boolean; options?: DialogOption[] }): BotWorldState {
    // Only the dialog field matters — dismissBlockingUI reads dialog first and
    // the stub closes it after one click, so interface/shop/bank never gate.
    return {
        dialog: {
            isOpen: opts.dialogOpen,
            options: opts.options ?? [],
            isWaiting: false,
        },
    } as unknown as BotWorldState;
}

function mount(states: BotWorldState[]): { bot: BotActions; calls: number[] } {
    const sdk = new BotSDK({ botUsername: 'test' });

    // Each getState() call consumes the next snapshot; the last one repeats.
    let i = 0;
    (sdk as any).getState = () => states[Math.min(i, states.length - 1)];

    const calls: number[] = [];
    (sdk as any).sendClickDialog = async (option: number): Promise<ActionResult> => {
        calls.push(option);
        i++; // clicking advances to the next snapshot
        return { success: true, message: 'stub-clicked' };
    };
    (sdk as any).waitForStateChange = async () => states[Math.min(i, states.length - 1)];

    return { bot: new BotActions(sdk), calls };
}

describe('openBank()', () => {
    for (const during of ['continue', 'walk', 'booth', 'stale', 'staleAfterWalk'] as const) {
        test(`sends only the necessary interactions for bank state: ${during}`, async () => {
            const sdk = new BotSDK({ botUsername: 'test' });
            const bot = new BotActions(sdk);
            let bankOpen = false;
            const calls: string[] = [];
            const walk = during === 'walk' || during === 'staleAfterWalk';
            const booth = { name: 'Bank booth', x: 2655, z: 3284, id: 1, distance: walk ? 3 : 1,
                optionsWithIndex: [{ text: 'Bank', opIndex: 2 }] };
            Object.assign(sdk, {
                getState: () => ({
                    dialog: { isOpen: calls.length === 0 && !walk && during !== 'stale', options: [makeOption(1, 'Continue')] },
                    interface: { isOpen: bankOpen },
                    bank: { isOpen: bankOpen || during === 'stale' || (during === 'staleAfterWalk' && calls.includes('walk')) },
                    gameMessages: [],
                }),
                findNearbyNpc: () => undefined,
                getNearbyLocs: () => [booth],
                sendClickDialog: async () => { calls.push('continue'); bankOpen = during === 'continue'; },
                waitForStateChange: async () => sdk.getState(),
                waitForCondition: async () => sdk.getState(),
                sendInteractLoc: async () => { calls.push('booth'); bankOpen = true; },
            });
            Object.assign(bot, {
                walkTo: async () => { calls.push('walk'); bankOpen = during === 'walk'; return { success: true }; },
            });
            expect((await bot.openBank()).success).toBe(true);
            expect(calls).toEqual(during === 'booth' ? ['continue', 'booth']
                : during === 'stale' ? ['booth'] : during === 'staleAfterWalk' ? ['walk', 'booth'] : [during]);
            expect(bankOpen).toBe(true);
        });
    }
});

describe('dismissBlockingUI()', () => {
    test('clicks the server-assigned index, not array position 0', async () => {
        const { bot, calls } = mount([
            makeState({ dialogOpen: true, options: [makeOption(1, 'Click here to continue')] }),
            makeState({ dialogOpen: false }),
        ]);
        await bot.dismissBlockingUI();

        expect(calls).toEqual([1]);
    });

    test('falls back to 0 for an optionless dialog mid-transition', async () => {
        const { bot, calls } = mount([
            makeState({ dialogOpen: true, options: [] }),
            makeState({ dialogOpen: false }),
        ]);
        await bot.dismissBlockingUI();

        expect(calls).toEqual([0]);
    });

    test('does not click when no dialog is open', async () => {
        const { bot, calls } = mount([makeState({ dialogOpen: false })]);
        await bot.dismissBlockingUI();

        expect(calls).toEqual([]);
    });

    test('clicks each page of a multi-page dialog at its published index', async () => {
        const { bot, calls } = mount([
            makeState({ dialogOpen: true, options: [makeOption(1, 'Click here to continue')] }),
            makeState({ dialogOpen: true, options: [makeOption(2, 'Click here to continue')] }),
            makeState({ dialogOpen: false }),
        ]);
        await bot.dismissBlockingUI();

        expect(calls).toEqual([1, 2]);
    });

    // Regression for the harvested reports msw80ivq/mswmz7f3/mswa5fca/mswjr44j:
    // dismissBlockingUI runs before every BotActions call, and clicking the
    // first option of a p_choice menu ANSWERS the choice as option 1 on the
    // server — the caller's intended click then silently no-ops and the wrong
    // quest branch runs. A multi-option dialog is a decision, not blocking UI.
    test('never clicks a multi-option choice dialog', async () => {
        const { bot, calls } = mount([
            makeState({
                dialogOpen: true,
                options: [
                    makeOption(1, "Who's Saradomin?"),
                    makeOption(2, 'Nice place you have here.'),
                    makeOption(3, "I'm looking for a quest!"),
                ],
            }),
        ]);
        await bot.dismissBlockingUI();

        expect(calls).toEqual([]);
    });

    test('still clears a continue page that precedes a choice, then stops', async () => {
        const { bot, calls } = mount([
            makeState({ dialogOpen: true, options: [makeOption(1, 'Click here to continue')] }),
            makeState({
                dialogOpen: true,
                options: [
                    makeOption(1, "No thank you, I'll walk around."),
                    makeOption(2, 'Who does my money go to?'),
                    makeOption(3, 'Yes, ok.'),
                ],
            }),
        ]);
        await bot.dismissBlockingUI();

        expect(calls).toEqual([1]);
    });
});
