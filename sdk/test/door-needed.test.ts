import { describe, expect, test } from 'bun:test';
import { findDoorsAlongPath, findLongPath } from '../pathfinding';

// The Yanille druid room door loc_2559 at 2601,9482 is a wall on the south edge
// of its tile, locked from outside (lock_inversed) and open from inside. From
// inside the room the path to 2613,9485 goes north and does not go through it,
// but it is beside the first waypoint. Opening it from inside puts the player
// outside, where it is locked.
const key = (d: { x: number; z: number }) => `${d.x},${d.z}`;
const ROOM = { x: 2613, z: 9485 };

describe('findDoorsAlongPath with a start', () => {
    test('drops a door beside the path that the path does not go through', () => {
        const start = { x: 2601, z: 9482 };
        const path = findLongPath(0, start.x, start.z, ROOM.x, ROOM.z);
        expect(findDoorsAlongPath(path).map(key)).toContain('2601,9482');
        expect(findDoorsAlongPath(path, start).map(key)).not.toContain('2601,9482');
    });

    test('keeps a door the path goes through', () => {
        const start = { x: 2601, z: 9481 };
        const path = findLongPath(0, start.x, start.z, ROOM.x, ROOM.z);
        expect(findDoorsAlongPath(path, start).map(key)).toContain('2601,9482');
    });

    test('keeps a diagonal door the path goes through', () => {
        const start = { x: 3109, z: 3172 };
        const path = findLongPath(0, start.x, start.z, 3106, 3161);
        expect(findDoorsAlongPath(path, start).map(key)).toContain('3107,3162');
    });
});
