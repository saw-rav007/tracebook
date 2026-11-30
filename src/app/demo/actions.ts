'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { processNextInvoices, replayInbox, runDemoMutation } from '@/lib/invoice/pipeline';

export async function processInboxAction(data: FormData) {
  const parsed = z.enum(['next', 'replay']).safeParse(data.get('batch'));
  if (!parsed.success) redirect('/demo');
  await runDemoMutation(() => parsed.data === 'next' ? processNextInvoices() : replayInbox());
  revalidatePath('/demo');
  revalidatePath('/review');
  redirect('/demo');
}
