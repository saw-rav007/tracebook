import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const paths = ['/', '/demo', '/review', '/scorecard', '/decisions', '/integrity', '/export', '/docs'];

for (const path of paths) {
  test(`${path} loads with one h1, no browser errors, and no axe violations`, async ({ page }) => {
    const errors: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    page.on('pageerror', (error) => errors.push(error.message));
    await page.exposeFunction('recordCspViolation', (message: string) => errors.push(message));
    await page.addInitScript(() => {
      const browser = window as Window & { recordCspViolation?: (message: string) => Promise<void> };
      document.addEventListener('securitypolicyviolation', (event) => {
        void browser.recordCspViolation?.(`CSP ${event.violatedDirective}: ${event.blockedURI}`);
      });
    });

    const response = await page.goto(path);
    expect(response?.status()).toBe(200);
    await expect(page.locator('h1')).toHaveCount(1);
    const { violations } = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze();
    expect.soft(errors, `Browser errors on ${path}`).toEqual([]);
    expect(violations.map(({ id, nodes }) => ({ id, targets: nodes.map(({ target }) => target) }))).toEqual([]);
  });
}

test('the home walkthrough links to the invoice demo, decisions, and integrity', async ({ page }) => {
  await page.goto('/');
  const walkthrough = page.getByRole('region', { name: 'Start here: try it in 60 seconds' });
  await expect(walkthrough.getByRole('heading', { level: 2, name: 'Start here: try it in 60 seconds' })).toBeVisible();
  await expect(walkthrough.getByRole('link', { name: 'Watch the agent process an invoice' })).toHaveAttribute('href', '/demo');
  await expect(walkthrough.getByRole('link', { name: "Open an invoice's decision trail" })).toHaveAttribute('href', '/decisions');
  const integrityLink = walkthrough.getByRole('link', { name: 'Try tampering and watch the chain break' });
  await expect(integrityLink).toHaveAttribute('href', '/integrity');
  await integrityLink.click();
  await expect(page).toHaveURL(/\/integrity$/);
});
