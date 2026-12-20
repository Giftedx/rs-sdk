import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('the bot_delayed varp sends 2 while a delay holds the player and 1 otherwise, once per change', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bot-delayed-'));
    try {
        // Runs against the built pack; isolate engine workers/database from the main suite.
        const result = Bun.spawnSync([process.execPath, 'test', join(import.meta.dir, 'fixtures/bot-delayed.ts')], {
            cwd: join(import.meta.dir, '..'),
            env: { ...process.env, GE_DATABASE: join(dir, 'market.sqlite') },
            stdout: 'pipe',
            stderr: 'pipe'
        });
        if (result.exitCode !== 0) throw new Error(result.stdout.toString() + result.stderr.toString());
        expect(result.stdout.toString()).toContain('bot-delayed checks passed');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}, 60000);
