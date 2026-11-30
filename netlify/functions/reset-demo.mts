export const config = { schedule: '0 3 * * *' };

export default async function resetDemoScheduled(): Promise<Response> {
  const { URL, DEMO_RESET_TOKEN } = process.env;
  if (!URL || !DEMO_RESET_TOKEN) return new Response('Demo reset is not configured', { status: 503 });

  const response = await fetch(URL + '/.netlify/functions/reset-demo-background', {
    method: 'POST',
    headers: { 'x-reset-token': DEMO_RESET_TOKEN },
  });
  if (!response.ok) throw new Error(`Demo reset dispatch failed with HTTP ${response.status}`);
  return new Response(null, { status: 204 });
}
