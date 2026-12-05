import { decodeMessagePack, encodeMessagePack } from './message-pack';

function roundTrip(value: unknown): unknown {
  return decodeMessagePack(encodeMessagePack(value));
}

describe('MessagePack codec', () => {
  it.each([
    ['null', null],
    ['booleans', [true, false]],
    ['small and negative integers', [0, 1, 127, 128, 255, 256, -1, -32, -33]],
    [
      'integers past 32 bits',
      [2 ** 32, -(2 ** 31) - 1, Number.MAX_SAFE_INTEGER],
    ],
    ['floats', [0.5, -1.25, 1e300]],
    ['-0', -0],
    ['non-finite numbers', [NaN, Infinity, -Infinity]],
    [
      'ASCII and unicode strings',
      ['', 'a', 'é', '日本語', '🎉', 'x'.repeat(40)],
    ],
    ['strings past every header size', ['a'.repeat(300), 'b'.repeat(70_000)]],
    ['a Date through toJSON', { at: new Date(0) }],
    ['a custom toJSON', { nested: { toJSON: () => ({ replaced: true }) } }],
    [
      'undefined, functions and symbols in an object',
      { a: undefined, b: () => 1, c: Symbol('c'), d: 1 },
    ],
    [
      'undefined, functions and symbols in an array',
      [undefined, () => 1, Symbol('c')],
    ],
    [
      'maps past 16 and 65536 entries',
      Object.fromEntries(
        Array.from({ length: 70_000 }, (_, i) => [`k${i}`, i])
      ),
    ],
    [
      'arrays past 16 and 65536 items',
      Array.from({ length: 70_000 }, (_, i) => i % 7),
    ],
    [
      'repeated keys and values',
      Array.from({ length: 300 }, (_, i) => ({
        name: `p${i % 3}`,
        root: 'libs',
      })),
    ],
  ])('reads %s as JSON.parse(JSON.stringify(x)) would', (_, value) => {
    expect(roundTrip(value)).toEqual(JSON.parse(JSON.stringify(value)));
  });

  it('writes a safe integer past 32 bits as an integer, not a float', () => {
    // 0xcf is uint64 and 0xd3 is int64; 0xcb would be float64.
    expect(encodeMessagePack(2 ** 40)[1]).toBe(0xcf);
    expect(encodeMessagePack(-(2 ** 40))[1]).toBe(0xd3);
    expect(encodeMessagePack(Number.MAX_SAFE_INTEGER + 2)[1]).toBe(0xcb);
    expect(
      roundTrip([
        2 ** 40,
        -(2 ** 40),
        Number.MAX_SAFE_INTEGER,
        -Number.MAX_SAFE_INTEGER,
      ])
    ).toEqual([
      2 ** 40,
      -(2 ** 40),
      Number.MAX_SAFE_INTEGER,
      -Number.MAX_SAFE_INTEGER,
    ]);
  });

  it('round-trips a BigInt', () => {
    const values = [0n, 1n, -1n, 2n ** 64n, -(2n ** 130n) + 7n];
    expect(roundTrip({ values })).toEqual({ values });
  });

  it('writes a repeated string once', () => {
    const repeated = 'packages/nx/src/index.ts';
    const once = encodeMessagePack([repeated]).length;
    const many = encodeMessagePack(Array(100).fill(repeated)).length;
    expect(many - once).toBeLessThan(100 * 4);
  });

  it('keeps a __proto__ key as an own property', () => {
    const decoded = roundTrip(
      JSON.parse('{"__proto__":{"polluted":1}}')
    ) as object;
    expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
    expect(Object.keys(decoded)).toEqual(['__proto__']);
    expect(({} as { polluted?: number }).polluted).toBeUndefined();
  });

  it('refuses a cycle instead of overflowing the stack', () => {
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    expect(() => encodeMessagePack(cycle)).toThrow(/circular/);
  });

  it('encodes a message from inside a toJSON without corrupting the outer one', () => {
    const inner = { toJSON: () => encodeMessagePack({ inner: 'x' }).length };
    expect(roundTrip({ outer: 'y', inner })).toEqual({
      outer: 'y',
      inner: encodeMessagePack({ inner: 'x' }).length,
    });
  });

  it.each([
    ['a missing marker', Buffer.from([0x90])],
    ['a truncated string', Buffer.from([0xc1, 0xa5, 0x61])],
    ['trailing bytes', Buffer.from([0xc1, 0xc0, 0xc0])],
    [
      'a reference past the strings read',
      Buffer.from([0xc1, 0xd4, 0x02, 0x00]),
    ],
    ['an unknown extension', Buffer.from([0xc1, 0xd4, 0x09, 0x00])],
  ])('refuses %s', (_, payload) => {
    expect(() => decodeMessagePack(payload)).toThrow();
  });
});
