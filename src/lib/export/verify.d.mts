// Types for the standalone verifier (verify.mjs is plain JS so it can ship inside the pack).
import type { KeyObject } from 'node:crypto';

export const PACK_FORMAT: string;
export const PACK_FILES: string[];
export function canonicalize(value: unknown): string;
export function crc32(buf: Uint8Array): number;
export function zipStore(entries: { name: string; data: Buffer }[]): Buffer;
export function unzipCanonical(buf: Buffer): { name: string; data: Buffer }[];
export function eventHashHex(prevHex: string, row: Record<string, unknown>): string;
export function keyIdFor(spkiB64: string): string;
export function publicKeyMap(entries: { key_id: string; public_key_spki: string }[]): Map<string, KeyObject>;
export function verifyChain(
  rows: unknown[],
  checkpoints: unknown[],
  keys: Map<string, KeyObject>,
  opts: { tenantId: string; startSeq?: number; startPrevHash?: string; expectedEndSeq?: number },
):
  | { ok: true; checked: number; headSeq: number; headHash: string; checkpointsChecked: number }
  | { ok: false; firstBadSeq: number; kind: string; detail: string; checked: number };
export function manifestMessage(manifest: Record<string, unknown>): Buffer;
export interface PackReport {
  ok: boolean;
  steps: string[];
  failedStep?: 'container' | 'manifest' | 'files' | 'events' | 'chain';
  error?: string;
  chain?: { ok: boolean; firstBadSeq?: number; kind?: string };
  keyId?: string;
}
export function verifyPackBytes(buf: Buffer, opts?: { expectKey?: string }): PackReport;
