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
      'boxed primitives',
      // eslint-disable-next-line no-new-wrappers
      [new String('ab'), new Number(3), new Boolean(false)],
    ],
    [
      'boxed primitives with their own conversions',
      [
        // eslint-disable-next-line no-new-wrappers
        Object.assign(new Boolean(false), { valueOf: () => true }),
        // eslint-disable-next-line no-new-wrappers
        Object.assign(new Number(1), { valueOf: () => 2 }),
        // eslint-disable-next-line no-new-wrappers
        Object.assign(new String('a'), { toString: () => 'b' }),
      ],
    ],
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

  it('reads map16 and array16 headers, which the Rust writer uses', () => {
    // rmpv writes a map or array of 16 to 65535 entries with a 16-bit length.
    const entries = Array.from({ length: 16 }, (_, i) => [`k${i}`, i] as const);
    const map = Buffer.concat([
      Buffer.from([0xc1, 0xde, 0x00, 0x10]),
      ...entries.map(([k, v]) =>
        Buffer.from([0xa0 | k.length, ...Buffer.from(k), v])
      ),
    ]);
    expect(decodeMessagePack(map)).toEqual(Object.fromEntries(entries));

    const array = Buffer.from([
      0xc1,
      0xdc,
      0x00,
      0x10,
      ...Array(16).fill(0x07),
    ]);
    expect(decodeMessagePack(array)).toEqual(Array(16).fill(7));
  });

  it('refuses a payload nested past the depth limit', () => {
    const nested = Buffer.from([0xc1, ...Array(600).fill(0x91), 0xc0]);
    expect(() => decodeMessagePack(nested)).toThrow(/nested deeper/);
  });

  it('round-trips a BigInt', () => {
    const values = [0n, 1n, -1n, 2n ** 64n, -(2n ** 130n) + 7n];
    expect(roundTrip({ values })).toEqual({ values });
  });

  it('writes the bytes the Rust reader pins in message_pack.rs', () => {
    const value = {
      nodes: {
        app: { name: 'app', root: 'apps/app' },
        lib: { name: 'lib', root: 'apps/app' },
      },
      deps: ['app', 'lib'],
      computedAt: 2 ** 40,
      ratio: 0.5,
      size: 7n,
      label: 'café',
    };
    expect(encodeMessagePack(value).toString('hex')).toBe(
      'c186a56e6f64657382a361707082a46e616d65d40201a4726f6f74a8617070732f617070a36c696282d40202d40205d40203d40204a46465707392d40201d40205aa636f6d70757465644174cf0000010000000000a5726174696fcb3fe0000000000000a473697a65c70901000700000000000000a56c6162656ca5636166c3a9'
    );
  });

  it('round-trips a BigInt spanning many words', () => {
    const value = 2n ** 4000n - 12345n;
    expect(roundTrip([value, -value])).toEqual([value, -value]);
  });

  it('writes a repeated string once', () => {
    const repeated = 'packages/nx/src/index.ts';
    const once = encodeMessagePack([repeated]).length;
    const many = encodeMessagePack(Array(100).fill(repeated)).length;
    expect(many - once).toBeLessThan(100 * 4);
  });

  it('shrinks a map header when JSON leaves keys out', () => {
    const object: Record<string, unknown> = { skipped: undefined };
    for (let i = 0; i < 15; i++) {
      object[`key${i}`] = i;
    }
    const encoded = encodeMessagePack(object);
    expect(encoded[1]).toBe(0x8f);
    expect(decodeMessagePack(encoded)).toEqual(
      JSON.parse(JSON.stringify(object))
    );
  });

  it('numbers the long strings it stops tracking', () => {
    const unique = Array.from(
      { length: 4096 },
      (_, i) => `libs/project-${i}/src/a-file.ts`
    );
    const long = 'libs/a-path-longer-than-sixteen-bytes';
    const value = [...unique, long, 'x', long, 'x'];
    const encoded = encodeMessagePack(value);
    expect(encoded.toString('latin1').split(long).length - 1).toBe(2);
    expect(decodeMessagePack(encoded)).toEqual(value);
  });

  it('keeps a __proto__ key as an own property', () => {
    const decoded = roundTrip(
      JSON.parse('{"__proto__":{"polluted":1}}')
    ) as object;
    expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
    expect(Object.keys(decoded)).toEqual(['__proto__']);
    expect(({} as { polluted?: number }).polluted).toBeUndefined();
  });

  it.each([
    ['a value', { path: 'a\uD800b' }, { path: 'a\uFFFDb' }],
    ['a key', { ['\uDC00'.repeat(40)]: 1 }, { ['\uFFFD'.repeat(40)]: 1 }],
  ])(
    'writes an unpaired surrogate in %s as U+FFFD, as UTF-8 does',
    (_, value, expected) => {
      expect(roundTrip(value)).toEqual(expected);
    }
  );

  it.each([
    ['shrinks', (items: unknown[]) => items.pop()],
    ['grows', (items: unknown[]) => items.push('extra')],
  ])(
    'writes as many elements as its header when an element %s the array',
    (_, resize) => {
      const items: unknown[] = [];
      items.push({ toJSON: () => (resize(items), 'first') }, 'second');
      const expected = JSON.parse(JSON.stringify(items));
      items.length = 0;
      items.push({ toJSON: () => (resize(items), 'first') }, 'second');

      expect(roundTrip(items)).toEqual(expected);
    }
  );

  it('keeps a surrogate pair', () => {
    expect(roundTrip({ emoji: '\uD83D\uDE00' })).toEqual({
      emoji: '\uD83D\uDE00',
    });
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
