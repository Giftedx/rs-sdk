import { describe, expect, test } from 'bun:test';
import { type DoorInfo, findDoorsAlongPath, findLongPath, getDoorAt, neededDoors } from '../pathfinding';

const key = (d: { x: number; z: number }) => `${d.x},${d.z}`;
type Step = { x: number; z: number };

// One query with a fixed set of shut doors, as a walker's own path query.
const query = (start: Step, goal: Step, shut: DoorInfo[]) => {
    const path = findLongPath(0, start.x, start.z, goal.x, goal.z, 500, shut);
    const shutPath = async (door: DoorInfo) => findLongPath(0, start.x, start.z, goal.x, goal.z, 500, [...shut, door]);
    return { path, needed: () => neededDoors(findDoorsAlongPath(path), start, path, goal, 1, shutPath) };
};

describe('neededDoors', () => {
    // The Yanille druid room door loc_2559 at 2601,9482 is a wall on the south edge of its tile, locked from outside
    // (lock_inversed) and open from inside. From inside, the path to 2613,9485 goes north, beside the door.
    const ROOM = { x: 2613, z: 9485 };

    test('drops a door beside the path that the path does not go through', async () => {
        const q = query({ x: 2601, z: 9482 }, ROOM, []);
        expect(findDoorsAlongPath(q.path).map(key)).toContain('2601,9482');
        expect((await q.needed()).map(key)).not.toContain('2601,9482');
    });

    test('keeps a door the path goes through', async () => {
        expect((await query({ x: 2601, z: 9481 }, ROOM, []).needed()).map(key)).toContain('2601,9482');
        expect((await query({ x: 3109, z: 3172 }, { x: 3106, z: 3161 }, []).needed()).map(key)).toContain('3107,3162');
    });

    test('answers from the query the walker uses, so a door policy that shuts more doors keeps the only exit', async () => {
        // Clock Tower: with every door open the path leaves by the closet door at 2566,3237 and does not need
        // 2567,3245. With the closet door shut, as a door policy for an account without its key does, 2567,3245 is
        // the only exit.
        const start = { x: 2566, z: 3245 }, goal = { x: 2566, z: 3271 };
        const closet = getDoorAt(0, 2566, 3237)!;
        expect((await query(start, goal, []).needed()).map(key)).not.toContain('2567,3245');
        expect((await query(start, goal, [closet]).needed()).map(key)).toContain('2567,3245');
    });

    test('keeps every door when the path stops short, a door cannot be shut, or the shut path differs', async () => {
        const door = getDoorAt(0, 2601, 9482)!;
        const start = { x: 0, z: 0 }, goal = { x: 5, z: 0 };
        const path = [{ x: 5, z: 0 }];
        const same = async () => [{ x: 5, z: 0 }];
        expect(await neededDoors([door], start, path, goal, 0, same)).toEqual([]);
        expect(await neededDoors([door], start, [{ x: 3, z: 0 }], goal, 1, async () => [{ x: 3, z: 0 }])).toEqual([door]);
        expect(await neededDoors([door], start, path, goal, 0, async () => null)).toEqual([door]);
        expect(await neededDoors([door], start, path, goal, 0, async () => [])).toEqual([door]);
        expect(await neededDoors([door], start, path, goal, 0, async () => [{ x: 5, z: 1 }])).toEqual([door]);
        expect(await neededDoors([door], start, path, goal, 0, async () => [{ x: 5, z: 3 }, { x: 5, z: 0 }])).toEqual([door]);
    });
});
