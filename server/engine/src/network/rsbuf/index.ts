import { CoordGrid } from './coord.js';
import { ZoneMap } from './grid.js';
import { clearObservedNpc, decNpcObservers, getObservedNpcIds, NPC_OBSERVERS, Npc } from './npc.js';
export { getObservedNpcIds, NPC_OBSERVERS };
import { NpcInfoEncoder, PlayerInfoEncoder } from './info.js';
import { Player, Chat, ExactMove } from './player.js';
import { NpcInfoProt, PlayerInfoProt } from './prot.js';
import { NpcRenderer, PlayerRenderer } from './renderer.js';
import { Visibility } from './visibility.js';

const PLAYERS: Array<Player | null> = Array<Player | null>(2048).fill(null);
const PLAYER_GRID = new Map<number, number[]>();
const PLAYER_RENDERER = new PlayerRenderer();
const PLAYER_INFO = new PlayerInfoEncoder();

const NPCS: Array<Npc | null> = Array<Npc | null>(16384).fill(null);
const DIRTY_PLAYERS: Player[] = [];
const DIRTY_NPCS: Npc[] = [];
const NPC_RENDERER = new NpcRenderer();
const NPC_INFO = new NpcInfoEncoder();

const ZONE_MAP = new ZoneMap();

export { NpcInfoProt, PlayerInfoProt, Visibility };

export function computePlayer(
    x: number,
    y: number,
    z: number,
    originX: number,
    originZ: number,
    pid: number,
    tele: boolean,
    jump: boolean,
    runDir: number,
    walkDir: number,
    visibility: Visibility,
    active: boolean,
    masks: number,
    appearance: Uint8Array,
    lastAppearance: number,
    faceEntity: number,
    faceX: number,
    faceZ: number,
    orientationX: number,
    orientationZ: number,
    damageTaken: number,
    damageType: number,
    damageTaken2: number,
    damageType2: number,
    currentHitpoints: number,
    baseHitpoints: number,
    animId: number,
    animDelay: number,
    say: string | null | undefined,
    message: Uint8Array | null | undefined,
    color: number,
    effect: number,
    ignored: number,
    graphicId: number,
    graphicHeight: number,
    graphicDelay: number,
    exactStartX: number,
    exactStartZ: number,
    exactEndX: number,
    exactEndZ: number,
    exactMoveStart: number,
    exactMoveEnd: number,
    exactMoveDirection: number
): void {
    if (pid === -1) {
        return;
    }

    const player = PLAYERS[pid];
    if (!player) {
        return;
    }

    const origin = CoordGrid.from(originX, y, originZ);
    const coord = CoordGrid.from(x, y, z);
    const exactMove = exactStartX === -1 ? null : new ExactMove(exactStartX, exactStartZ, exactEndX, exactEndZ, exactMoveStart, exactMoveEnd, exactMoveDirection);
    const chat = message == null ? null : new Chat(message.slice(), color, effect, ignored);

    if (coord.packed !== player.coord.packed && (CoordGrid.zone(coord.x()) !== CoordGrid.zone(player.coord.x()) || CoordGrid.zone(coord.z()) !== CoordGrid.zone(player.coord.z()) || coord.y() !== player.coord.y())) {
        ZONE_MAP.zone(player.coord.x(), player.coord.y(), player.coord.z()).removePlayer(pid);
        ZONE_MAP.zone(coord.x(), coord.y(), coord.z()).addPlayer(pid);
    }

    player.coord = coord;
    player.origin = origin;
    player.tele = tele;
    player.jump = jump;
    player.runDir = runDir;
    player.walkDir = walkDir;
    player.visibility = visibility;
    player.active = active;
    player.masks = masks >>> 0;
    player.appearance = appearance.slice();
    player.lastAppearance = lastAppearance;
    player.faceEntity = faceEntity;
    player.faceX = faceX;
    player.faceZ = faceZ;
    player.orientationX = orientationX;
    player.orientationZ = orientationZ;
    player.damageTaken = damageTaken;
    player.damageType = damageType;
    player.damageTaken2 = damageTaken2;
    player.damageType2 = damageType2;
    player.currentHitpoints = currentHitpoints;
    player.baseHitpoints = baseHitpoints;
    player.animId = animId;
    player.animDelay = animDelay;
    player.say = say ?? null;
    player.chat = chat;
    player.graphicId = graphicId;
    player.graphicHeight = graphicHeight;
    player.graphicDelay = graphicDelay;
    player.exactMove = exactMove;

    PLAYER_RENDERER.computeInfo(player);
    if (!player.dirty) {
        player.dirty = true;
        DIRTY_PLAYERS.push(player);
    }

    const list = PLAYER_GRID.get(player.coord.packed);
    if (list) {
        list.push(pid);
    } else {
        PLAYER_GRID.set(player.coord.packed, [pid]);
    }
}

export function playerInfo(pos: number, pid: number, dx: number, dz: number, rebuild: boolean): Uint8Array {
    if (pid === -1) {
        return new Uint8Array(0);
    }

    const player = PLAYERS[pid];
    if (!player) {
        return new Uint8Array(0);
    }

    return PLAYER_INFO.encode(pos, PLAYER_RENDERER, PLAYERS, ZONE_MAP, PLAYER_GRID, player, dx, dz, rebuild);
}

export function addPlayer(pid: number): void {
    if (pid === -1) {
        return;
    }
    PLAYERS[pid] = new Player(pid);
}

export function removePlayer(pid: number): void {
    if (pid === -1) {
        return;
    }

    const player = PLAYERS[pid];
    if (player) {
        ZONE_MAP.zone(player.coord.x(), player.coord.y(), player.coord.z()).removePlayer(pid);
        for (const nid of player.build.npcs.iter()) {
            const npc = NPCS[nid];
            if (npc) {
                decNpcObservers(npc);
            }
        }
        player.build.cleanup();
    }

    PLAYER_RENDERER.removePermanent(pid);
    PLAYERS[pid] = null;
}

export function hasPlayer(pid: number, other: number): boolean {
    if (pid === -1 || other === -1) {
        return false;
    }
    return PLAYERS[pid]?.build.players.contains(other) ?? false;
}

export function computeNpc(
    x: number,
    y: number,
    z: number,
    nid: number,
    ntype: number,
    tele: boolean,
    jump: boolean,
    runDir: number,
    walkDir: number,
    active: boolean,
    masks: number,
    faceEntity: number,
    faceX: number,
    faceZ: number,
    orientationX: number,
    orientationZ: number,
    damageTaken: number,
    damageType: number,
    damageTaken2: number,
    damageType2: number,
    currentHitpoints: number,
    baseHitpoints: number,
    animId: number,
    animDelay: number,
    say: string | null | undefined,
    graphicId: number,
    graphicHeight: number,
    graphicDelay: number
): void {
    if (nid === -1 || ntype === -1) {
        return;
    }

    const npc = NPCS[nid];
    if (!npc) {
        return;
    }

    const packed = ((z & 0x3fff) | ((x & 0x3fff) << 14) | ((y & 0x3) << 28)) >>> 0;
    if (!npc.inZone) {
        ZONE_MAP.zone(x, y, z).addNpc(nid);
        npc.inZone = true;
        npc.coord.packed = packed;
    } else {
        const oldPacked = npc.coord.packed;
        if (packed !== oldPacked) {
            const oldX = (oldPacked >>> 14) & 0x3fff;
            const oldY = (oldPacked >>> 28) & 0x3;
            const oldZ = oldPacked & 0x3fff;
            if ((x >> 3) !== (oldX >> 3) || (z >> 3) !== (oldZ >> 3) || y !== oldY) {
                ZONE_MAP.zone(oldX, oldY, oldZ).removeNpc(nid);
                ZONE_MAP.zone(x, y, z).addNpc(nid);
            }
            npc.coord.packed = packed;
        }
    }

    npc.ntype = ntype;
    npc.tele = tele;
    npc.jump = jump;
    npc.runDir = runDir;
    npc.walkDir = walkDir;
    npc.active = active;
    const uMasks = masks >>> 0;
    npc.masks = uMasks;
    npc.faceEntity = faceEntity;
    npc.faceX = faceX;
    npc.faceZ = faceZ;
    npc.orientationX = orientationX;
    npc.orientationZ = orientationZ;
    npc.damageTaken = damageTaken;
    npc.damageType = damageType;
    npc.damageTaken2 = damageTaken2;
    npc.damageType2 = damageType2;
    npc.currentHitpoints = currentHitpoints;
    npc.baseHitpoints = baseHitpoints;
    npc.animId = animId;
    npc.animDelay = animDelay;
    npc.say = say ?? null;
    npc.graphicId = graphicId;
    npc.graphicHeight = graphicHeight;
    npc.graphicDelay = graphicDelay;

    if (uMasks !== 0) {
        NPC_RENDERER.computeInfo(npc);
    }

    if (!npc.dirty && (
        uMasks !== 0 || tele || jump || runDir !== -1 || walkDir !== -1 ||
        faceX !== -1 || faceZ !== -1 ||
        damageTaken !== -1 || damageType !== -1 || damageTaken2 !== -1 || damageType2 !== -1 ||
        currentHitpoints !== -1 || baseHitpoints !== -1 || animId !== -1 || animDelay !== -1 ||
        say != null || graphicId !== -1 || graphicHeight !== -1 || graphicDelay !== -1
    )) {
        npc.dirty = true;
        DIRTY_NPCS.push(npc);
    }
}

/**
 * Update only zone-map membership and coord for an unobserved, unmasked NPC outside
 * every online player's view zones. Caller invalidates its full-sync cache so the NPC
 * resyncs completely if it later enters a player's view zones.
 */
export function moveNpcZone(nid: number, x: number, y: number, z: number): void {
    if (nid === -1) {
        return;
    }
    const npc = NPCS[nid];
    if (!npc) {
        return;
    }
    const packed = ((z & 0x3fff) | ((x & 0x3fff) << 14) | ((y & 0x3) << 28)) >>> 0;
    if (!npc.inZone) {
        ZONE_MAP.zone(x, y, z).addNpc(nid);
        npc.inZone = true;
        npc.coord.packed = packed;
        return;
    }
    const oldPacked = npc.coord.packed;
    if (packed !== oldPacked) {
        const oldX = (oldPacked >>> 14) & 0x3fff;
        const oldY = (oldPacked >>> 28) & 0x3;
        const oldZ = oldPacked & 0x3fff;
        if ((x >> 3) !== (oldX >> 3) || (z >> 3) !== (oldZ >> 3) || y !== oldY) {
            ZONE_MAP.zone(oldX, oldY, oldZ).removeNpc(nid);
            ZONE_MAP.zone(x, y, z).addNpc(nid);
        }
        npc.coord.packed = packed;
    }
}

export function evictNpcZone(nid: number): void {
    if (nid === -1) {
        return;
    }
    const npc = NPCS[nid];
    if (!npc || !npc.inZone) {
        return;
    }
    const oldPacked = npc.coord.packed;
    ZONE_MAP.zone((oldPacked >>> 14) & 0x3fff, (oldPacked >>> 28) & 0x3, oldPacked & 0x3fff).removeNpc(nid);
    npc.inZone = false;
}

export function npcInfo(pos: number, pid: number, dx: number, dz: number, rebuild: boolean): Uint8Array {
    if (pid === -1) {
        return new Uint8Array(0);
    }

    const player = PLAYERS[pid];
    if (!player) {
        return new Uint8Array(0);
    }

    return NPC_INFO.encode(pos, NPC_RENDERER, NPCS, ZONE_MAP, player, dx, dz, rebuild);
}

export function addNpc(nid: number, ntype: number): void {
    if (nid === -1 || ntype === -1) {
        return;
    }
    NPC_OBSERVERS[nid] = 0;
    NPCS[nid] = new Npc(nid, ntype);
}

export function removeNpc(nid: number): void {
    if (nid === -1) {
        return;
    }

    clearObservedNpc(nid);
    const npc = NPCS[nid];
    if (npc && npc.inZone) {
        ZONE_MAP.zone(npc.coord.x(), npc.coord.y(), npc.coord.z()).removeNpc(nid);
        npc.inZone = false;
    }
    NPC_RENDERER.removePermanent(nid);
    NPCS[nid] = null;
}

export function hasNpc(pid: number, nid: number): boolean {
    if (pid === -1 || nid === -1) {
        return false;
    }
    return PLAYERS[pid]?.build.npcs.contains(nid) ?? false;
}

export function getNpcObservers(nid: number): number {
    if (nid === -1) {
        return 0;
    }
    return NPCS[nid]?.observers ?? 0;
}

export function cleanup(): void {
    PLAYER_GRID.clear();
    PLAYER_RENDERER.removeTemporary();
    NPC_RENDERER.removeTemporary();

    for (let i = 0; i < DIRTY_PLAYERS.length; i++) {
        const player = DIRTY_PLAYERS[i];
        player.dirty = false;
        player.cleanup();
    }
    DIRTY_PLAYERS.length = 0;

    for (let i = 0; i < DIRTY_NPCS.length; i++) {
        const npc = DIRTY_NPCS[i];
        npc.dirty = false;
        npc.cleanup();
    }
    DIRTY_NPCS.length = 0;
}

export function cleanupPlayerBuildArea(pid: number): void {
    if (pid === -1) {
        return;
    }
    PLAYERS[pid]?.build.cleanup();
}
