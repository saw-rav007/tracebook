import { resetDemo } from '../../src/lib/demo/reset';
import { matchesResetToken } from '../../src/lib/demo/reset-token';

export default async function resetDemoBackground(request: Request): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  if (!matchesResetToken(request.headers.get('x-reset-token'), process.env.DEMO_RESET_TOKEN)) {
    return new Response('Unauthorized', { status: 401 });
  }
  if (process.env.DEMO_MODE !== '1') return new Response('Demo reset is disabled', { status: 403 });
  if (!process.env.DEMO_RESET_DATABASE_URL && !process.env.DATABASE_URL) {
    throw new Error('Demo reset requires a Neon database URL');
  }

  try {
    console.info(await resetDemo({ databaseUrl: process.env.DEMO_RESET_DATABASE_URL }));
  } catch {
    // Database errors may contain connection details.
    throw new Error('Demo reset failed');
  }
  return new Response(null, { status: 204 });
}
