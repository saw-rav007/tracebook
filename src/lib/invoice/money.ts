export function parseMoney(value: string): number | null {
  const [whole, fraction, extra] = value.trim().split('.', 3);
  if (extra !== undefined || !/^-?\d{1,16}$/.test(whole) || (fraction !== undefined && !/^\d{1,2}$/.test(fraction))) {
    return null;
  }
  const negative = whole.startsWith('-');
  const magnitude = negative ? whole.slice(1) : whole;
  const cents = BigInt(magnitude) * 100n + BigInt((fraction ?? '').padEnd(2, '0'));
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(negative ? -cents : cents);
}

export function formatMoney(cents: number): string {
  const magnitude = BigInt(Math.abs(cents));
  return `${cents < 0 ? '-' : ''}${magnitude / 100n}.${String(magnitude % 100n).padStart(2, '0')}`;
}
