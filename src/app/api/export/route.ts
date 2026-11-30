import { z } from 'zod';
import { getApp } from '@/lib/app';
import { buildEvidencePack } from '@/lib/export/pack';
import { DEMO_TENANT } from '@/lib/tenants';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const day = z.iso.date().refine((date) => !date.startsWith('0000'));
const rangeSchema = z.object({ from: day.optional(), to: day.optional() })
  .refine(({ from, to }) => !from || !to || from <= to);
const minuteMs = 60_000;
const requests = new Map<string, number[]>();
let nextCleanup = 0;

function takeExport(ip: string, now: number) {
  const cutoff = now - minuteMs;
  if (now >= nextCleanup) {
    for (const [key, times] of requests) {
      if (times[times.length - 1] <= cutoff) requests.delete(key);
    }
    nextCleanup = now + minuteMs;
  }
  const times = (requests.get(ip) ?? []).filter((time) => time > cutoff);
  if (times.length >= 10) return Math.ceil((times[0] - cutoff) / 1000);
  times.push(now);
  requests.set(ip, times);
  return 0;
}

const responseHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const parsed = rangeSchema.safeParse({
    from: params.get('from') === '' ? undefined : params.get('from') ?? undefined,
    to: params.get('to') === '' ? undefined : params.get('to') ?? undefined,
  });
  if (!parsed.success || params.getAll('from').length > 1 || params.getAll('to').length > 1) {
    return Response.json({ error: 'Enter valid YYYY-MM-DD dates with From on or before To.' }, {
      status: 400, headers: responseHeaders,
    });
  }

  const ip = request.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'local';
  const retryAfter = takeExport(ip, Date.now());
  if (retryAfter) {
    return Response.json({ error: 'Export rate limit reached. Try again shortly.' }, {
      status: 429, headers: { ...responseHeaders, 'Retry-After': String(retryAfter) },
    });
  }

  const { from, to } = parsed.data;
  const fromUtc = from ? `${from}T00:00:00.000Z` : undefined;
  const toUtc = to
    ? new Date(Date.parse(`${to}T00:00:00.000Z`) + 86_400_000).toISOString().replace(/^\+0/, '')
    : undefined;
  const { db, signingKey } = await getApp();
  const { zip, filename } = await buildEvidencePack(db, DEMO_TENANT.id, { key: signingKey, from: fromUtc, to: toUtc });
  return new Response(new Uint8Array(zip), {
    headers: {
      ...responseHeaders,
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  });
}
