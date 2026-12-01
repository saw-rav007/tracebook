import { existsSync } from 'node:fs';

if (existsSync('.env.local')) process.loadEnvFile('.env.local');

const remote = process.argv.slice(2).includes('--remote');
if (remote) {
  if (process.env.DEMO_MODE !== '1') throw new Error('Remote seeding requires DEMO_MODE=1');
  if (!process.env.DATABASE_URL) throw new Error('Remote seeding requires DATABASE_URL');
} else {
  process.env.DATABASE_URL = '';
}

const { getDbHandle } = await import('../src/lib/db/client');
const handle = getDbHandle();

try {
  if (remote) {
    // Wipes the demo schema (refuses foreign tenants), migrates, builds locally and bulk-loads.
    // Safe to re-run on a partially seeded database.
    const { resetDemo } = await import('../src/lib/demo/reset');
    console.log(await resetDemo());
  } else {
    const { seedDemo } = await import('../src/lib/demo/seed');
    console.log(await seedDemo());
  }
} finally {
  if (handle.driver === 'pglite') await handle.db.$client.close();
  else await handle.db.$client.end();
}
