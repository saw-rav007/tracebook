import { createHash, timingSafeEqual } from 'node:crypto';

export function matchesResetToken(provided: string | null, configured: string | undefined): boolean {
  if (!configured || provided === null) return false;
  const digest = (token: string) => createHash('sha256').update(token, 'utf8').digest();
  return timingSafeEqual(digest(provided), digest(configured));
}
