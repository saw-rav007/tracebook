import { getApp } from '@/lib/app';
import { readCheckpoints, readPublicKeys } from '@/lib/chain/store';
import { DEMO_TENANT } from '@/lib/tenants';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  const headers = { 'Cache-Control': 'no-store' };
  try {
    const tenant = new URL(req.url).searchParams.get('tenant') ?? DEMO_TENANT.id;
    const { db } = await getApp();
    const [checkpoints, public_keys] = await Promise.all([readCheckpoints(db, tenant), readPublicKeys(db)]);
    return Response.json({ tenant, checkpoints, public_keys }, { headers });
  } catch {
    console.error('Checkpoint route failed');
    return Response.json({ error: 'internal_error', message: 'Could not read checkpoints' }, { status: 500, headers });
  }
}
