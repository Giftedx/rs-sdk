// The address that a server of the engine or the gateway listens on. A Windows PC runs a private world, so only
// programs on that PC reach it. A container or a rented host must answer from outside: there each server keeps its
// own open address, `open` (undefined is Bun's default, which answers on IPv4 and IPv6).
// LISTEN_HOST decides on every host: LISTEN_HOST=0.0.0.0 opens the world of a PC to the devices in its network.
export function listenHost<T extends string | undefined>(open: T, env: Record<string, string | undefined> = process.env, platform: string = process.platform): string | T {
    return env.LISTEN_HOST || (platform === 'win32' ? '127.0.0.1' : open);
}
