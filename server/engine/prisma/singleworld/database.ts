import { closeSync, openSync } from 'node:fs';
import { resolve } from 'node:path';

// Match src/db/query.ts, including the engine/db.sqlite symlink in Docker.
export const database = resolve(process.env.DB_SQLITE_PATH?.trim() || 'db.sqlite');

// Prisma 7 deploy needs an existing file. Append mode preserves existing data.
if (import.meta.main) closeSync(openSync(database, 'a'));
