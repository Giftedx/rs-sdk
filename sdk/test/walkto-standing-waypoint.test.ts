/**
 * walkTo must not send a walk to a waypoint the player already stands on. The packet changes nothing, and the
 * stepper's wait holds the route until the next state. Route chain 50268358759 seed 7, imp-catcher t472-474: the door
 * at 3109,3166 opened on state 472 with the player on the door tile 3109,3167, the next waypoint; the walk to that tile
 * went on 473 and the walk on to 3109,3163 only on 474.
 */
import { expect, test } from 'bun:test';
import { BotSDK } from '../index';
import { BotActions } from '../actions';

test('walkTo skips a waypoint the player stands on', async () => {
    const sdk = new BotSDK({ botUsername: 'test' });
    let pos = { x: 3109, z: 3167 };
    (sdk as any).getState = () => ({
        player: { worldX: pos.x, worldZ: pos.z, x: pos.x, z: pos.z, level: 0, lifeId: 1, isDead: false },
        tick: 1, gameMessages: [], nearbyLocs: [], nearbyNpcs: [], inventory: [],
        dialog: { isOpen: false, options: [], isWaiting: false }, interface: { isOpen: false },
    });
    const bot = new BotActions(sdk);
    (bot as any).dismissBlockingUI = async () => {};
    const sent: string[] = [];
    (bot as any).helpers.walkStepToward = async (tx: number, tz: number) => {
        sent.push(`${tx},${tz}`);
        pos = { x: tx, z: tz };
        return { status: 'arrived' as const, pos: { ...pos } };
    };
    (sdk as any).sendFindPath = async () => ({
        success: true, reachedDestination: true,
        waypoints: [{ x: 3109, z: 3167, level: 0 }, { x: 3109, z: 3163, level: 0 }, { x: 3107, z: 3161, level: 0 }],
    });
    const r = await bot.walkTo(3107, 3161, 0);
    expect(r.success).toBe(true);
    expect(sent).toEqual(['3109,3163', '3107,3161']);
});
