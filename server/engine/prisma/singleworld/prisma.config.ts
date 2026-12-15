import { defineConfig } from 'prisma/config';
import { database } from './database';

export default defineConfig({
    schema: 'schema.prisma',
    migrations: { path: 'migrations' },
    datasource: { url: `file:${database}` }
});
