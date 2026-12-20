import './test-browser.js';
import { describe, expect, test } from 'bun:test';
import { ActionExecutor } from './ActionExecutor.js';
import { ClientProt } from '#/io/ClientProt.js';
import Packet from '#/io/Packet.js';
import { ServerProt } from '#/io/ServerProt.js';
import { LiteClient } from '#/lite/LiteClient.js';
import { captureBaseInterfaces, resetBaseInterfaces } from '#/lite/interfaces.js';
import { dispatch } from '#/lite/protocol/incoming.js';

describe('ActionExecutor interaction routing', () => {
    test('surfaces an unreachable route instead of reporting packet dispatch', () => {
        const client = {
            interactNpc: () => ({ success: false, reason: 'cant_reach' as const }),
            projectNpcToScreen: () => null
        };
        const executor = new ActionExecutor(client as any);

        const result = executor.execute({
            type: 'interactNpc',
            npcIndex: 42,
            optionIndex: 1,
            reason: 'test'
        });

        expect(result).toEqual({
            success: false,
            message: 'Failed to interact with NPC: cant_reach',
            phase: 'routing',
            reason: 'cant_reach'
        });
    });

    test('describes successful primitive interactions as dispatch, not completion', () => {
        const client = {
            interactLoc: () => ({ success: true as const }),
            projectTileToScreen: () => null
        };
        const executor = new ActionExecutor(client as any);

        const result = executor.execute({
            type: 'interactLoc',
            x: 3200,
            z: 3200,
            locId: 1,
            optionIndex: 1,
            reason: 'test'
        });

        expect(result).toMatchObject({ success: true, phase: 'dispatch' });
    });

    test('submitCountDialog wakes via waitForChatBackInput without 50ms poll sleep and defers past synchronous tick work', async () => {
        const order: string[] = [];
        let open = false;
        const waiters = new Set<() => void>();
        const client = {
            isChatBackInputOpen: () => open,
            submitCountDialog: (v: number) => {
                order.push(`submit:${v}`);
                open = false;
                return true;
            },
            waitForChatBackInput: (ms: number) =>
                open || ms <= 0
                    ? Promise.resolve()
                    : new Promise<void>(resolve => {
                          const wake = () => {
                              clearTimeout(t);
                              waiters.delete(wake);
                              resolve();
                          };
                          const t = setTimeout(wake, ms);
                          waiters.add(wake);
                      }),
            notifyOpen() {
                open = true;
                setImmediate(() => {
                    for (const w of Array.from(waiters)) w();
                });
            }
        };
        const executor = new ActionExecutor(client as any);

        const t0 = performance.now();
        const pending = executor.execute({ type: 'submitCountDialog', value: 14, reason: 'test' });
        client.notifyOpen();
        order.push('after-sync-publish');
        const result = await pending;
        const elapsedMs = performance.now() - t0;

        expect(result).toEqual({ success: true, message: 'Submitted 14 to count dialog' });
        expect(order).toEqual(['after-sync-publish', 'submit:14']);
        expect(elapsedMs).toBeLessThan(40);
    });

    test('real LiteClient P_COUNTDIALOG wakes ActionExecutor after sync tick work and encodes RESUME_P_COUNTDIALOG', async () => {
        resetBaseInterfaces();
        captureBaseInterfaces();
        const out = new Packet(new Uint8Array(64));
        const client = new LiteClient({
            connection: { out, isClosed: false, send: () => {} } as never,
            locIndex: {} as never,
            username: 'countbot',
            password: 'x'
        });
        const executor = new ActionExecutor(client as any);

        const order: string[] = [];
        const origSubmit = client.submitCountDialog.bind(client);
        client.submitCountDialog = (v: number) => {
            order.push(`submit:${v}`);
            return origSubmit(v);
        };

        const t0 = performance.now();
        const pending = executor.execute({ type: 'submitCountDialog', value: 27, reason: 'test' });
        // Simulate P_COUNTDIALOG arriving during packet pump, followed by synchronous publishTick work.
        dispatch(client, ServerProt.P_COUNTDIALOG, new Packet(new Uint8Array(0)), 0);
        order.push('after-sync-publish');

        const result = await pending;
        const elapsedMs = performance.now() - t0;

        expect(result).toEqual({ success: true, message: 'Submitted 27 to count dialog' });
        expect(order).toEqual(['after-sync-publish', 'submit:27']);
        expect(client.isChatBackInputOpen()).toBe(false);
        expect(out.pos).toBe(5);
        expect(out.data[0]).toBe(ClientProt.RESUME_P_COUNTDIALOG);
        expect(new DataView(out.data.buffer, out.data.byteOffset + 1, 4).getInt32(0)).toBe(27);
        expect(elapsedMs).toBeLessThan(40);
    });
});
