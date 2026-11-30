import { resolve } from 'node:path';
import { resetDataDir, root, run } from './local-run.mjs';

const env = {
  ...process.env, DATABASE_URL: '', DEMO_MODE: '1', NEXT_TELEMETRY_DISABLED: '1',
  PGLITE_DATA_DIR: resolve(root, resetDataDir('e2e-pglite')),
};
await run(process.execPath, ['scripts/keys.mjs'], { env });
await run('npm', ['run', 'seed'], { env });
