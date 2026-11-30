import { generateKeyPairSync } from 'node:crypto';
import { loadSigningKey, type SigningKey } from '@/lib/chain/core';

export function getSigningKey(): SigningKey {
  const configured = process.env.TRACEBOOK_SIGNING_KEY;
  if (configured) return loadSigningKey(configured);
  if (process.env.VITEST) {
    const { privateKey } = generateKeyPairSync('ed25519');
    return loadSigningKey(privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'));
  }
  throw new Error('TRACEBOOK_SIGNING_KEY missing: run `npm run keys`');
}
