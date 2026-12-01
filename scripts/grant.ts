// One-time setup as the OWNER role: grants the restricted app role (TRACEBOOK_APP_ROLE) its
// least-privilege access. Run after the schema exists (`npm run seed -- --remote` migrates it).
// Reads DATABASE_URL (owner) and TRACEBOOK_APP_ROLE from the environment; prints no secrets.
const appRole = process.env.TRACEBOOK_APP_ROLE;
if (!appRole) throw new Error('TRACEBOOK_APP_ROLE is required');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL (owner) is required');

const { getDbHandle } = await import('../src/lib/db/client');
const { grantAppRole } = await import('../src/lib/demo/grants');
const handle = getDbHandle();
if (handle.driver !== 'neon') throw new Error('Grants apply to a Postgres (Neon) database');
try {
  await grantAppRole(handle.db, appRole);
  console.log(`Granted least-privilege access to role ${appRole}`);
} finally {
  await handle.db.$client.end();
}
export {};
