import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { listenHost } from '../src/util/ListenHost.js';
import { startWebTransportServer } from '../src/web/WebTransportServer.js';

test('a Windows PC listens on loopback, any other host keeps its open address, and LISTEN_HOST decides', () => {
    expect(listenHost('0.0.0.0', {}, 'win32')).toBe('127.0.0.1');
    expect(listenHost(undefined, {}, 'win32')).toBe('127.0.0.1');
    expect(listenHost('0.0.0.0', { LISTEN_HOST: '' }, 'win32')).toBe('127.0.0.1');
    expect(listenHost('0.0.0.0', { LISTEN_HOST: '0.0.0.0' }, 'win32')).toBe('0.0.0.0');
    expect(listenHost('0.0.0.0', {}, 'linux')).toBe('0.0.0.0');
    expect(listenHost(undefined, {}, 'linux')).toBeUndefined();
    expect(listenHost(undefined, { LISTEN_HOST: '127.0.0.1' }, 'linux')).toBe('127.0.0.1');
});

test('the game port on loopback refuses a client that comes through the network address', async () => {
    const network = Object.values(networkInterfaces()).flat().find(a => a?.family === 'IPv4' && !a.internal)?.address;
    const before = process.env.LISTEN_HOST;
    const ask = async (host: string) => {
        const server = startWebTransportServer({
            port: 0, engineOrigin: 'http://127.0.0.1:1', gatewayOrigin: 'ws://127.0.0.1:1', secret: 'test', trustProxy: false,
            worldFeed: { enabled: false, token: '', maxClients: 0 }
        });
        // 502: this listener answered, and no engine runs behind it.
        try { return (await fetch(`http://${host}:${server.port}/`, { signal: AbortSignal.timeout(3000) })).status; } catch { return 'refused'; } finally { server.stop(true); }
    };
    try {
        process.env.LISTEN_HOST = '127.0.0.1';
        expect(await ask('127.0.0.1')).toBe(502);
        if (network) expect(await ask(network)).toBe('refused');
        process.env.LISTEN_HOST = '0.0.0.0';
        if (network && process.platform !== 'win32') expect(await ask(network)).toBe(502);
    } finally {
        if (before === undefined) delete process.env.LISTEN_HOST; else process.env.LISTEN_HOST = before;
    }
});

test('no server of the engine or the gateway picks its address without listenHost', () => {
    const server = resolve(import.meta.dir, '../..');
    const files = ['engine/src', 'gateway'].flatMap(dir => readdirSync(join(server, dir), { recursive: true, encoding: 'utf8' })
        .filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.includes('node_modules'))
        .map(file => join(server, dir, file)));
    const wrong: string[] = [];
    let servers = 0;
    for (const file of files) {
        const text = readFileSync(file, 'utf8');
        if (text.replaceAll("listenHost('0.0.0.0')", '').includes("'0.0.0.0'") && !file.endsWith('ListenHost.ts')) wrong.push(`${file}: open address`);
        for (const call of text.matchAll(/Bun\.serve[<(]|new WebSocketServer\(|\.listen\(/g)) {
            servers++;
            if (!/listenHost\(|GATEWAY_HOSTNAME/.test(text.slice(call.index, call.index + 400))) wrong.push(`${file}: ${call[0]}`);
        }
    }
    expect(wrong).toEqual([]);
    expect(servers).toBeGreaterThanOrEqual(11);
});
