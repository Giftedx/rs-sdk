import { defineConfig } from '@prisma/prisma7/config';
import { database } from './database';

export default defineConfig({
    schema: 'schema.prisma',
    migrations: { path: 'migrations' },
    datasource: { url: `file:${database}` }
});
