import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simNpcHash } from '../src/simseed';
import { NpcList } from '../src/engine/entity/EntityList';

test('lockstep trace appends once per flush, reuses its descriptor and drains the last partial batch on exit', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sim-action-'));
    const target = join(dir, 'test.actions');
    try {
        writeFileSync(target, 'prior\n');
        const child = Bun.spawnSync([process.execPath, '-e', String.raw`
            import fs from 'node:fs';
            import {simAction,simActionFlush} from './src/simseed.ts';
            const target = process.env.SIM_ACTION_FILE;
            const open = fs.openSync, close = fs.closeSync;
            let opens = 0, closes = 0, fd;
            fs.openSync = (path, ...args) => {
                const result = open(path, ...args);
                if (path === target) { opens++; fd = result; }
                return result;
            };
            fs.closeSync = id => { if (id === fd) closes++; return close(id); };
            simActionFlush();
            if (opens) throw Error('opened without data');
            simAction('tick');
            simActionFlush();
            if (fs.readFileSync(target,'utf8') !== 'prior\ntick\n') throw Error('tick boundary');
            for (let i = 0; i < 20; i++) simAction(String(i));
            if (opens !== 1 || !fs.readFileSync(target,'utf8').endsWith('19\n')) throw Error('batch');
            simAction('last');
            process.once('exit', () => { if (opens !== 1 || closes !== 1) process.exitCode = 2; });
        `], {
            cwd: join(import.meta.dir, '..'), windowsHide: true, timeout: 3000,
            env: { ...process.env, SIM_LOCKSTEP: '1', SIM_ACTION_FILE: target, SIM_SEED: '' },
        });
        expect(child.stderr.toString()).toBe('');
        expect(child.exitCode).toBe(0);
        expect(readFileSync(target, 'utf8')).toBe(['prior', 'tick', ...Array.from({ length: 20 }, (_, i) => i), 'last', ''].join('\n'));
    } finally {
        rmSync(target, { force: true });
        rmdirSync(dir);
    }
});

test('trace hash retains active slot order and the original arithmetic across changes', () => {
    const list = new NpcList(24);
    const check = () => {
        let hash = 0, count = 0;
        list.forEachActive(n => {
            count++;
            hash = (Math.imul(hash ^ ((n.x << 16) | (n.z << 2) | n.level), 0x85ebca6b) + n.nid) >>> 0;
        });
        const snapshot = list.prepareActiveCache();
        expect(snapshot.length).toBe(count);
        expect(simNpcHash(snapshot)).toBe(hash);
    };
    check();
    for (const nid of [19, 0, 2, 16]) list.set(nid, { nid, x: 3349, z: 10240 + nid, level: nid % 4 } as Parameters<NpcList['set']>[1]);
    check();
    list.remove(2);
    list.get(19)!.x++;
    check();
    list.reset();
    check();
});
