import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { verifyPackBytes } from '../src/lib/export/verify.mjs';

test('filter decisions to posted invoices and inspect the ordered trace', async ({ page }) => {
  await page.goto('/decisions');
  const decisions = page.getByRole('table', { name: 'Results' });
  await expect(decisions.locator('tbody').getByRole('link').first()).toBeVisible();

  await page.getByLabel('Outcome').selectOption('posted');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page).toHaveURL(/outcome=posted/);
  const outcomes = decisions.locator('tbody tr td:nth-child(2)');
  await expect(outcomes.first()).toHaveText(/Posted$/);
  for (const outcome of await outcomes.all()) await expect(outcome).toHaveText(/Posted$/);

  await decisions.getByRole('link', { name: /^nb-inv-/ }).first().click();
  await expect(page.getByRole('heading', { name: 'Decision timeline' })).toBeVisible();
  const timeline = page.getByRole('heading', { level: 3 });
  await expect(timeline).toHaveText([
    /^Seq \d+\s*input$/,
    /^Seq \d+\s*model_call$/,
    /^Seq \d+\s*output$/,
    /^Seq \d+\s*tool_call\s*·\s*run_checks$/,
    /^Seq \d+\s*output\s*·\s*run_checks$/,
    /^Seq \d+\s*human_review$/,
    /^Seq \d+\s*tool_call\s*·\s*post_invoice$/,
    /^Seq \d+\s*output\s*·\s*post_invoice$/,
  ]);
});

async function acknowledgeFlags(page: Page) {
  for (const flag of await page.getByRole('checkbox', { name: /^Acknowledge flag:/ }).all()) {
    await flag.check();
  }
}

test('approve and post a queued invoice whose blocking checks pass', async ({ page }) => {
  await page.goto('/review');
  await page.getByRole('row').filter({ hasText: 'No failing checks' }).first()
    .getByRole('link', { name: /^nb-inv-/ }).click();
  await acknowledgeFlags(page);
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  const post = page.getByRole('button', { name: 'Post to AP ledger' });
  // Approval rechecks the current ledger and can uncover a new flag since intake.
  const approval = page.locator('#main-content').getByRole('alert').or(post);
  await expect(approval).toBeVisible();
  if (await page.locator('#main-content').getByRole('alert').isVisible()) {
    await expect(page.locator('#main-content').getByRole('alert')).toHaveText(/Acknowledge the flagged checks/);
    await acknowledgeFlags(page);
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
  }
  await post.click();
  await expect(page.getByText('Posted to the synthetic AP ledger.', { exact: true })).toBeVisible();
  await expect(page.getByText(/^Status\s*posted$/)).toBeVisible();
});

test('refuse approval of proposed values that fail a blocking check', async ({ page }) => {
  const failedTotal = /subtotal \+ tax = .+, total says /;
  await page.goto('/review');
  await page.getByRole('row').filter({ hasText: failedTotal }).first()
    .getByRole('link', { name: /^nb-inv-/ }).click();
  await acknowledgeFlags(page);
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.locator('#main-content').getByRole('alert')).toHaveText(/Approval refused by code/);
  await expect(page.getByRole('listitem').filter({ hasText: /Blocked.*subtotal \+ tax = .+, total says / })).toBeVisible();
});

test('reject a different queued invoice with a reason and see it on the decision page', async ({ page }) => {
  const reason = 'Synthetic e2e review: supporting documentation is missing.';
  await page.goto('/review');
  await page.getByRole('row').filter({ hasNotText: /subtotal \+ tax = .+, total says / })
    .getByRole('link', { name: /^nb-inv-/ }).first().click();
  await page.getByLabel('Reason for rejection').fill(reason);
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await expect(page.getByText(`Rejection reason: ${reason}`, { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'View decision timeline' }).click();
  await expect(page.getByRole('heading', { name: 'Decision timeline' })).toBeVisible();
  await expect(page.getByText('Rejected', { exact: true })).toBeVisible();
  const review = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: /human_review$/ }) });
  await review.getByText('Redacted payload', { exact: true }).click();
  await expect(review.getByText(reason, { exact: false })).toBeVisible();
});

test('process the next 10 invoices and increase the processed count', async ({ page }) => {
  await page.goto('/demo');
  const processed = page.getByText('Processed', { exact: true }).locator('xpath=following-sibling::dd');
  await expect(processed).toHaveText(/^\d+$/);
  const before = Number(await processed.textContent());
  await page.getByRole('button', { name: 'Process next 10 invoices' }).click();
  await expect.poll(async () => Number(await processed.textContent()), { timeout: 30_000 }).toBeGreaterThan(before);
});

test('verify the stored chain and detect simulated tamper at sequence 5', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/integrity');
  await page.getByRole('button', { name: 'Verify now' }).click();
  await expect(page.getByText('Verification passed', { exact: true })).toBeVisible({ timeout: 45_000 });
  await page.getByLabel('Event sequence').fill('5');
  await page.getByLabel('Attack').selectOption({ label: 'Modify payload' });
  await page.getByRole('button', { name: 'Run simulation' }).click();
  await expect(page.getByText(/^Break detected at seq 5\b/)).toBeVisible({ timeout: 45_000 });
});

test('download and verify the signed evidence ZIP in Node', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await page.goto('/export');
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 90_000 }),
    page.getByRole('button', { name: 'Download evidence ZIP' }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/\.zip$/);
  const path = testInfo.outputPath('pack.zip');
  await download.saveAs(path);
  const report = verifyPackBytes(await readFile(path));
  expect(report.ok, report.error).toBe(true);
});

test('serve security headers and a strict nonce-bearing script policy', async ({ request }) => {
  const response = await request.get('/');
  expect(response.status()).toBe(200);
  const headers = response.headers();
  for (const name of [
    'content-security-policy', 'strict-transport-security', 'x-content-type-options',
    'referrer-policy', 'permissions-policy', 'x-frame-options',
  ]) expect(headers[name], name).toBeTruthy();

  const directives = headers['content-security-policy'].split(';').map((directive) => directive.trim());
  const script = directives.find((directive) => directive.startsWith('script-src '));
  expect(script).toMatch(/(?:^|\s)'nonce-[\w+/_=-]+'(?:\s|$)/);
  expect(script).not.toContain("'unsafe-inline'");
  expect(directives).toContain("frame-ancestors 'none'");
});
