import child_process from 'child_process';
import { fileURLToPath } from 'node:url';

import { getDatabaseUrl, loadWorldConfig } from '#/util/WorldConfig.js';

const args = process.argv.slice(2);

if (!args.some(arg => arg === '--config' || arg.startsWith('--config='))) {
    args.push('--config', 'prisma/multiworld/prisma.config.ts');
}

const config = loadWorldConfig();
const databaseUrl = getDatabaseUrl(config);

const prismaCli = fileURLToPath(new URL('./build/prisma7.js', import.meta.resolve('@prisma/prisma7/package.json')));

const result = child_process.spawnSync(process.execPath, [prismaCli, ...args], {
    windowsHide: true,
    stdio: 'inherit',
    env: {
        ...process.env,
        DATABASE_URL: databaseUrl
    }
});

if (result.error) {
    throw result.error;
}

process.exit(result.status ?? 1);
