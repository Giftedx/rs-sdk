// The bot_delayed varp follows player.delayed at the end of each player turn: 1 at the first turn, 2 while a delay
// holds the player, 1 again on the turn the delay ends. Each value goes out once, as VARP_SMALL.
import { expect, mock } from 'bun:test';
import { EventEmitter } from 'node:events';

class TestWorker extends EventEmitter {
    postMessage() {}
}
mock.module('worker_threads', () => ({ Worker: TestWorker }));

const { default: World } = await import('../../src/engine/World.js');
const { default: Packet } = await import('../../src/io/Packet.js');
const { default: VarPlayerType } = await import('../../src/cache/config/VarPlayerType.js');
const { default: VarpSmall } = await import('../../src/network/game/server/model/VarpSmall.js');
const { PlayerLoading } = await import('../../src/engine/entity/PlayerLoading.js');

World.reload(false);
const id = VarPlayerType.getId('bot_delayed');
expect(id).toBe(1003);
expect(VarPlayerType.get(id).transmit).toBe(true);

const p = PlayerLoading.load('delaytester', new Packet(new Uint8Array()), null);
p.x = 3200; p.z = 3200; p.level = 0;
const sent: number[] = [];
p.write = ((message: unknown) => {
    if (message instanceof VarpSmall && message.varp === id) sent.push(message.value);
}) as typeof p.write;
World.playerLoop.add(1n, p);
const tick = () => {
    World.currentTick++;
    (World as any).processPlayers();
    return p.vars[id];
};

const values = [tick()];
// What p_delay(2) does (PlayerOps.ts p_delay): delayed until the turn of the tick 3 ticks on.
p.delayed = true;
p.delayedUntil = World.currentTick + 3;
for (let i = 0; i < 4; i++) values.push(tick());
expect(values).toEqual([1, 2, 2, 1, 1]);
expect(sent).toEqual([1, 2, 1]);
console.log('bot-delayed checks passed');
process.exit(0);
