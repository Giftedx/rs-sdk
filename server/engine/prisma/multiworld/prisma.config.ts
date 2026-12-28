import { defineConfig, env } from '@prisma/prisma7/config';

export default defineConfig({
    schema: 'schema.prisma',
    migrations: { path: 'migrations' },
    datasource: { url: env('DATABASE_URL') }
});
