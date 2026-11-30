import type { Proposal } from '@/lib/invoice/types';

export interface LlmProvider {
  readonly name: string;
  readonly version: string;
  extractInvoice(text: string): Promise<Proposal>;
}
