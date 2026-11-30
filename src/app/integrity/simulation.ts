import { generateKeyPairSync } from 'node:crypto';
import { loadSigningKey, signCheckpoint, verifyChain, type VerifyResult } from '@/lib/chain/core';
import { readCheckpoints, readEvents, readPublicKeys, type SqlRunner } from '@/lib/chain/store';

export const attacks = {
  modify: 'Modify payload',
  delete: 'Delete event',
  reorder: 'Reorder with next',
  truncate: 'Truncate after N',
  forge: 'Forge latest checkpoint',
} as const;

export async function simulateTamper(
  db: SqlRunner, tenantId: string, seq: number, attack: keyof typeof attacks,
): Promise<{ message: string } | { result: VerifyResult; expectedSeq: number }> {
  const [storedEvents, storedCheckpoints, keys] = await Promise.all([
    readEvents(db, tenantId),
    readCheckpoints(db, tenantId),
    readPublicKeys(db),
  ]);
  const events = storedEvents.slice();
  const checkpoints = storedCheckpoints.slice();
  const index = events.findIndex((event) => event.seq === seq);
  if (index === -1) return { message: 'That event sequence does not exist.' };

  let expectedSeq = seq;
  switch (attack) {
    case 'modify':
      events[index] = { ...events[index], payload: { simulated_change: true, original: events[index].payload } };
      break;
    case 'delete':
      events.splice(index, 1);
      break;
    case 'reorder':
      if (!events[index + 1]) return { message: 'Select an event that has a following event.' };
      [events[index], events[index + 1]] = [events[index + 1], events[index]];
      break;
    case 'truncate':
      if (!events[index + 1]) return { message: 'Select a sequence before the head to truncate the tail.' };
      events.splice(index + 1);
      expectedSeq = seq + 1;
      break;
    case 'forge': {
      const checkpoint = checkpoints.at(-1);
      if (!checkpoint) return { message: 'Seal the head to create a checkpoint for this simulation.' };
      const { privateKey } = generateKeyPairSync('ed25519');
      const throwawayKey = loadSigningKey(privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'));
      const { signature } = signCheckpoint({ ...throwawayKey, keyId: checkpoint.key_id }, checkpoint);
      checkpoints[checkpoints.length - 1] = { ...checkpoint, signature };
      expectedSeq = checkpoint.seq;
      break;
    }
  }
  return { result: verifyChain(events, checkpoints, keys, { tenantId }), expectedSeq };
}
