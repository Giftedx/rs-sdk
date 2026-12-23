import { expect, test } from 'bun:test';
import { join } from 'node:path';

const engine = join(import.meta.dir, '..');
const child = (env: Record<string, string>) => {
    const code = `
        import { simReseed, simSeed } from './src/simseed.ts';
        import { drawsFromSimSeed, scriptRandom, secureRandom } from './src/util/SecureRandom.ts';
        const first = [];
        for (const n of [0, 1, 7, 250000]) {
            if (simSeed !== null) simReseed(n);
            first.push([n, [secureRandom(), secureRandom()], [scriptRandom(), scriptRandom(), scriptRandom()]]);
        }
        let hash = 0;
        for (let n = 0; n < 20000; n++) {
            if (simSeed !== null) simReseed(n);
            for (let i = 0; i < 40; i++) hash = (Math.imul(hash, 31) + Math.floor(scriptRandom() * 1e9) + Math.floor(secureRandom() * 1e9)) | 0;
        }
        console.log(JSON.stringify({ seeded: drawsFromSimSeed(), first, hash }));
    `;
    const run = Bun.spawnSync([process.execPath, '-e', code], {
        cwd: engine, windowsHide: true, env: { ...process.env, SIM_LOCKSTEP: '', SIM_SEED: '', ...env },
        stdout: 'pipe', stderr: 'pipe'
    });
    expect(run.stderr.toString()).toBe('');
    return JSON.parse(run.stdout.toString().trim().split('\n').at(-1)!);
};

test('a practice seed repeats every roll, with the script rolls on their own java.util.Random stream', () => {
    const a = child({ SIM_LOCKSTEP: '1', SIM_SEED: '7' });
    expect(child({ SIM_LOCKSTEP: '1', SIM_SEED: '7' })).toEqual(a);
    // These values keep results with a seed comparable across SDK updates.
    expect(a).toEqual({
        seeded: true,
        first: [
            [0, [0.7393704270943999, 0.6706468367483467], [0.6297785062938474, 0.04910514828392165, 0.8223003925669227]],
            [1, [0.13684419239871204, 0.9301685178652406], [0.19036824906444472, 0.47039625828592435, 0.1880731644722754]],
            [7, [0.5880676358938217, 0.955843378091231], [0.4986439506516027, 0.5876234498522253, 0.26279083681293114]],
            [250000, [0.11319001880474389, 0.6401430144906044], [0.26311113991519364, 0.6966267322456484, 0.6422033212003918]]
        ],
        hash: -994872929
    });
    expect(child({ SIM_LOCKSTEP: '1', SIM_SEED: '8' }).hash).not.toBe(a.hash);
});

test('an engine without lockstep and a seed takes every roll from the OS source', () => {
    for (const env of [{}, { SIM_SEED: '7' }, { SIM_LOCKSTEP: '1' }]) {
        const a = child(env);
        expect(a.seeded).toBe(false);
        expect(child(env).hash).not.toBe(a.hash);
    }
});
