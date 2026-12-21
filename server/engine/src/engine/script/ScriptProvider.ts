import { TargetOp } from '#/engine/entity/PathingEntity.js';
import ScriptFile from '#/engine/script/ScriptFile.js';
import ServerTriggerType from '#/engine/script/ServerTriggerType.js';
import Packet from '#/io/Packet.js';
import { printFatalError, printWarning } from '#/util/Logger.js';

// maintains a list of scripts (id <-> name)
export default class ScriptProvider {
    /**
     * The expected version of the script compiler that the runtime should be loading scripts from.
     */
    public static readonly COMPILER_VERSION = 27;

    /**
     * Array of decoded scripts (populated lazily on first access).
     */
    private static scripts: ScriptFile[] = [];

    /**
     * Raw script.dat backing buffer and per-id slices for lazy ScriptFile.decode.
     */
    private static rawDat: Uint8Array = new Uint8Array(0);
    private static rawOffsets: Int32Array = new Int32Array(0);
    private static rawSizes: Int32Array = new Int32Array(0);

    /**
     * Mapping of unique trigger + type/category/global key to script id.
     */
    private static scriptLookupId = new Map<number, number>();

    /**
     * Mapping of script names to its id.
     */
    private static scriptNames = new Map<string, number>();

    /**
     * Loads all scripts from `dir`.
     *
     * @param dir The directory that holds the script.{dat,idx} files.
     * @returns The number of scripts loaded.
     */
    static load(dir: string): number {
        const dat = Packet.load(`${dir}/server/script.dat`);
        const idx = Packet.load(`${dir}/server/script.idx`);
        return this.parse(dat, idx);
    }

    static parse(dat: Packet, idx: Packet): number {
        if (!dat.data.length || !idx.data.length) {
            printFatalError('No server cache found. Please build the cache first.');
        }

        const entries = dat.g4s();
        idx.pos += 4;

        const version = dat.g4s();
        if (version !== ScriptProvider.COMPILER_VERSION) {
            printFatalError('\nFatal: Scripts were compiled with an incompatible script compiler. Please run `npm install`, then `npm run build`, and restart the server.');
        }

        const raw = dat.data;
        const rawBuf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
        const scripts = new Array<ScriptFile>(entries);
        const rawOffsets = new Int32Array(entries);
        const rawSizes = new Int32Array(entries);
        const scriptNames = new Map<string, number>();
        const scriptLookupId = new Map<number, number>();

        let offset = dat.pos;
        let loaded = 0;
        for (let id = 0; id < entries; id++) {
            const size = idx.g4s();
            if (size === 0) {
                continue;
            }

            try {
                const end = offset + size;
                if (size < 16 || end > raw.length) {
                    throw new Error('Invalid script file (minimum length)');
                }
                const trailerLen = (raw[end - 2] << 8) | raw[end - 1];
                const trailerPos = size - trailerLen - 12 - 2;
                if (trailerPos < 0 || trailerPos >= size) {
                    throw new Error('Invalid script file (bad trailer pos)');
                }

                const nameEnd = raw.indexOf(0, offset);
                if (nameEnd === -1 || nameEnd >= end) {
                    throw new Error('Invalid script file (missing name)');
                }
                const pathEnd = raw.indexOf(0, nameEnd + 1);
                if (pathEnd === -1 || pathEnd + 5 > end) {
                    throw new Error('Invalid script file (missing source path)');
                }

                const scriptName = nameEnd > offset ? rawBuf.toString('latin1', offset, nameEnd) : '';
                const kp = pathEnd + 1;
                const lookupKey = (raw[kp] << 24) | (raw[kp + 1] << 16) | (raw[kp + 2] << 8) | raw[kp + 3];

                rawOffsets[id] = offset;
                rawSizes[id] = size;
                offset = end;

                scriptNames.set(scriptName, id);
                if (lookupKey !== 0xffffffff) {
                    scriptLookupId.set(lookupKey, id);
                }

                loaded++;
            } catch (err) {
                console.error(err);
                printWarning(`Warning: Failed to load script ${id}, something may have been partially written`);
                return -1;
            }
        }

        dat.pos = offset;
        ScriptProvider.scripts = scripts;
        ScriptProvider.rawDat = raw;
        ScriptProvider.rawOffsets = rawOffsets;
        ScriptProvider.rawSizes = rawSizes;
        ScriptProvider.scriptNames = scriptNames;
        ScriptProvider.scriptLookupId = scriptLookupId;
        return loaded;
    }

    private static decodeLazy(id: number): ScriptFile | undefined {
        if (id < 0 || id >= this.rawSizes.length) {
            return undefined;
        }
        const size = this.rawSizes[id];
        if (size === 0) {
            return undefined;
        }
        const off = this.rawOffsets[id];
        const script = ScriptFile.decode(id, new Packet(this.rawDat.subarray(off, off + size)));
        this.scripts[id] = script;
        return script;
    }

    /**
     * Finds a script by `id`.
     * @param id The script id to find.
     * @returns The script.
     */
    static get(id: number): ScriptFile | undefined {
        const script = this.scripts[id];
        if (script !== undefined) {
            return script;
        }
        return this.decodeLazy(id);
    }

    /**
     * Finds a script by `name`.
     * @param name The script name to find.
     * @returns The script.
     */
    static getByName(name: string): ScriptFile | undefined {
        const id = ScriptProvider.scriptNames.get(name);
        if (id === undefined) {
            return undefined;
        }
        return ScriptProvider.get(id);
    }

    /**
     * Used to look up a script by the `type` and `category`.
     *
     * This function will attempt to search for a script given the specific `type`,
     * if one is not found it attempts one for `category`, and if still not found
     * it will attempt for the global script.
     *
     * @param trigger The script trigger to find.
     * @param type The script subject type id.
     * @param category The script subject category id.
     */
    static getByTrigger(trigger: TargetOp, type: number = -1, category: number = -1): ScriptFile | undefined {
        let id = ScriptProvider.scriptLookupId.get(trigger | (0x2 << 8) | (type << 10));
        if (id !== undefined) {
            return ScriptProvider.get(id);
        }
        id = ScriptProvider.scriptLookupId.get(trigger | (0x1 << 8) | (category << 10));
        if (id !== undefined) {
            return ScriptProvider.get(id);
        }
        id = ScriptProvider.scriptLookupId.get(trigger);
        return id !== undefined ? ScriptProvider.get(id) : undefined;
    }

    /**
     * Used to look up a script by a specific combo. Does not attempt any other combinations.
     *
     * If `type` is not `-1`, only the `type` specific script will be looked up. Likewise
     * for `category`. If both `type` and `category` are `-1`, then only the global script
     * will be looked up.
     *
     * @param trigger The script trigger to find.
     * @param type The script subject type id.
     * @param category The script subject category id.
     */
    static getByTriggerSpecific(trigger: ServerTriggerType, type: number = -1, category: number = -1): ScriptFile | undefined {
        let id: number | undefined;
        if (type !== -1) {
            id = ScriptProvider.scriptLookupId.get(trigger | (0x2 << 8) | (type << 10));
        } else if (category !== -1) {
            id = ScriptProvider.scriptLookupId.get(trigger | (0x1 << 8) | (category << 10));
        } else {
            id = ScriptProvider.scriptLookupId.get(trigger);
        }
        return id !== undefined ? ScriptProvider.get(id) : undefined;
    }
}
