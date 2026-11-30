import { describe, expect, it } from 'vitest';
import { canonicalize, canonicalBytes, CanonicalizationError } from '@/lib/canonical';

const fromHex = (hex: string) => {
  const dv = new DataView(new ArrayBuffer(8));
  dv.setBigUint64(0, BigInt('0x' + hex));
  return dv.getFloat64(0);
};

describe('RFC 8785 §3.2.2 main example', () => {
  it('matches the published canonical form', () => {
    const source = String.raw`{
      "numbers": [333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001],
      "string": "\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"\/",
      "literals": [null, true, false]
    }`;
    const expected = String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\u000f\nA'B\"\\\\\"/"}`;
    expect(canonicalize(JSON.parse(source))).toBe(expected);
  });
});

describe('RFC 8785 §3.2.3 property sorting', () => {
  it('sorts by UTF-16 code units', () => {
    const input = {
      '€': 'Euro Sign',
      '\r': 'Carriage Return',
      'דּ': 'Hebrew Letter Dalet With Dagesh',
      '1': 'One',
      '😀': 'Emoji: Grinning Face',
      '\u0080': 'Control',
      'ö': 'Latin Small Letter O With Diaeresis',
    };
    const text = canonicalize(input);
    const order = ['\r', '1', '\u0080', 'ö', '€', '😀', 'דּ'].map((k) =>
      text.indexOf(JSON.stringify(k) + ':'),
    );
    expect(order.every((pos, i) => pos >= 0 && (i === 0 || pos > order[i - 1]!))).toBe(true);
  });
});

describe('RFC 8785 Appendix B number serialisation', () => {
  const vectors: [string, string][] = [
    ['0000000000000000', '0'],
    ['8000000000000000', '0'],
    ['0000000000000001', '5e-324'],
    ['8000000000000001', '-5e-324'],
    ['7fefffffffffffff', '1.7976931348623157e+308'],
    ['ffefffffffffffff', '-1.7976931348623157e+308'],
    ['4340000000000000', '9007199254740992'],
    ['c340000000000000', '-9007199254740992'],
    ['4430000000000000', '295147905179352830000'],
    ['44b52d02c7e14af5', '9.999999999999997e+22'],
    ['44b52d02c7e14af6', '1e+23'],
    ['44b52d02c7e14af7', '1.0000000000000001e+23'],
    ['444b1ae4d6e2ef4e', '999999999999999700000'],
    ['444b1ae4d6e2ef4f', '999999999999999900000'],
    ['444b1ae4d6e2ef50', '1e+21'],
    ['3eb0c6f7a0b5ed8c', '9.999999999999997e-7'],
    ['3eb0c6f7a0b5ed8d', '0.000001'],
    ['41b3de4355555553', '333333333.3333332'],
    ['41b3de4355555554', '333333333.33333325'],
    ['41b3de4355555555', '333333333.3333333'],
    ['41b3de4355555556', '333333333.3333334'],
    ['41b3de4355555557', '333333333.33333343'],
    ['becbf647612f3696', '-0.0000033333333333333333'],
    ['43143ff3c1cb0959', '1424953923781206.2'],
  ];
  it.each(vectors)('0x%s -> %s', (hex, expected) => {
    expect(canonicalize(fromHex(hex))).toBe(expected);
  });
  it.each(['7fffffffffffffff', '7ff0000000000000'])('0x%s (NaN/Infinity) is rejected', (hex) => {
    expect(() => canonicalize(fromHex(hex))).toThrow(CanonicalizationError);
  });
});

describe('strictness', () => {
  it('nests and sorts deeply, no whitespace', () => {
    expect(canonicalize({ b: [{ z: 1, a: 2 }], a: { y: null, x: 'é' } })).toBe(
      '{"a":{"x":"é","y":null},"b":[{"a":2,"z":1}]}',
    );
  });
  const sparse = [1, , 3];
  it.each([
    ['undefined member', { a: undefined }],
    ['bigint', { a: 1n }],
    ['function', { a: () => 1 }],
    ['Date', { a: new Date(0) }],
    ['lone high surrogate', { a: '\ud800' }],
    ['lone low surrogate key', { '\udc00': 1 }],
    ['sparse array', sparse],
  ])('rejects %s', (_label, value) => {
    expect(() => canonicalize(value)).toThrow(CanonicalizationError);
  });
  it('rejects cycles', () => {
    const a: Record<string, unknown> = {};
    a.self = a;
    expect(() => canonicalize(a)).toThrow(/cycle/);
  });
  it('allows the same object twice when not cyclic', () => {
    const shared = { k: 1 };
    expect(canonicalize([shared, shared])).toBe('[{"k":1},{"k":1}]');
  });
  it('accepts null-prototype objects', () => {
    const o = Object.create(null) as Record<string, number>;
    o.b = 2;
    o.a = 1;
    expect(canonicalize(o)).toBe('{"a":1,"b":2}');
  });
  it('encodes to UTF-8 bytes', () => {
    expect(Array.from(canonicalBytes('€'))).toEqual([0x22, 0xe2, 0x82, 0xac, 0x22]);
  });
});
