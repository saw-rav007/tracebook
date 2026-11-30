import { getIngestHandler } from '@/lib/app';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  try {
    return await (await getIngestHandler())(req);
  } catch {
    console.error('Ingest route failed');
    return Response.json({ error: 'internal_error', message: 'Could not ingest events' }, {
      status: 500, headers: { 'Cache-Control': 'no-store' },
    });
  }
}
