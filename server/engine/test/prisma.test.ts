import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

test('Prisma validates both schemas, generates Kysely types and deploys SQLite twice in a clean engine', () => {
    // Keep the fixture below the engine so Prisma resolves its installed dependencies.
    const engine = join(import.meta.dir, '..');
    const cwd = mkdtempSync(join(engine, '.prisma-check-'));
    const types = join(cwd, 'src/db/types.ts');
    const shared = 'export type SharedEngineDeclarations = true;\n';
    const file = join(cwd, 'db.sqlite');
    const env = { ...process.env, DB_SQLITE_PATH: '', DATABASE_URL: 'mysql://localhost:1/validate_only', CHECKPOINT_DISABLE: '1' };
    const run = (...args: string[]) => execFileSync(process.execPath, args, {
        cwd, timeout: 15000, windowsHide: true, stdio: 'inherit',
        env
    });
    try {
        for (const path of ['prisma', 'package.json', 'tools/server/prisma-multi.ts', 'src/util/WorldConfig.ts', 'src/util/TryParse.ts']) {
            cpSync(join(engine, path), join(cwd, path), { recursive: true });
        }
        mkdirSync(join(cwd, 'src/db'));
        writeFileSync(types, shared);
        for (const world of ['singleworld', 'multiworld']) {
            const config = `prisma/${world}/prisma.config.ts`;
            run('--bun', 'prisma7', 'validate', '--config', config);
            run('run', world === 'singleworld' ? 'sqlite:generate' : 'db:generate');
            expect(readFileSync(join(cwd, 'out', world, 'types.ts'), 'utf8')).toContain('account_login');
            expect(readFileSync(types, 'utf8')).toBe(shared);
        }
        expect(existsSync(file)).toBe(false);
        if (process.platform === 'linux') {
            // The server entrypoint links db.sqlite to the persistent volume before deploy.
            mkdirSync(join(cwd, 'volume'));
            symlinkSync(join(cwd, 'volume/db.sqlite'), file);
        }
        run('run', 'sqlite:migrate');
        const migrations = readdirSync(join(cwd, 'prisma/singleworld/migrations'), { withFileTypes: true }).filter(e => e.isDirectory());
        const applied = () => {
            const db = new Database(file, { readonly: true });
            try {
                return db.query('SELECT id, migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name').all();
            } finally {
                db.close();
            }
        };
        const first = applied();
        expect(first.length).toBeGreaterThan(0);
        expect(first).toHaveLength(migrations.length);
        env.DB_SQLITE_PATH = process.platform === 'linux' ? 'volume/db.sqlite' : file;
        expect(existsSync(join(cwd, 'volume/db.sqlite'))).toBe(process.platform === 'linux');
        run('run', 'sqlite:migrate');
        expect(applied()).toEqual(first);
        expect(readFileSync(types, 'utf8')).toBe(shared);
    } finally {
        rmSync(cwd, { recursive: true, force: true });
    }
}, 30000);
