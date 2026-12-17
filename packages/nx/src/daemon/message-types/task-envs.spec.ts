import { expandTaskEnvs, shareTaskEnvs } from './task-envs';

describe('shareTaskEnvs', () => {
  it('holds an env shared by many tasks once', () => {
    const shared = shareTaskEnvs({
      'a:build': { PATH: '/bin', CI: 'true' },
      'b:build': { PATH: '/bin', CI: 'true' },
      'c:build': { PATH: '/bin', CI: 'true' },
    });

    expect(shared.envs).toEqual([{ PATH: '/bin', CI: 'true' }]);
    expect(shared.envIndexByTask).toEqual({
      'a:build': 0,
      'b:build': 0,
      'c:build': 0,
    });
  });

  it('keeps envs apart when a value, a key or the key count differs', () => {
    const perTaskEnvs = {
      base: { PATH: '/bin', CI: 'true' },
      otherValue: { PATH: '/bin', CI: 'false' },
      otherKey: { PATH: '/bin', DEBUG: 'true' },
      extraKey: { PATH: '/bin', CI: 'true', DEBUG: 'true' },
      undefinedValue: { PATH: '/bin', CI: 'true', DEBUG: undefined },
    };

    expect(shareTaskEnvs(perTaskEnvs).envs).toHaveLength(4);
    expect(expandTaskEnvs(roundTrip(shareTaskEnvs(perTaskEnvs)))).toEqual(
      roundTrip(perTaskEnvs)
    );
  });

  it('reuses an env seen earlier in the run, not only the previous one', () => {
    const shared = shareTaskEnvs({
      first: { A: '1' },
      second: { A: '2' },
      third: { A: '1' },
    });

    expect(shared.envs).toEqual([{ A: '1' }, { A: '2' }]);
    expect(shared.envIndexByTask).toEqual({ first: 0, second: 1, third: 0 });
  });

  it('gives every task the env it had after the message crosses the socket', () => {
    const perTaskEnvs = {
      'a:build': { PATH: '/bin' },
      'b:build': { PATH: '/bin', FROM_DOTENV: 'b' },
      'c:build': { PATH: '/bin' },
    };

    expect(expandTaskEnvs(roundTrip(shareTaskEnvs(perTaskEnvs)))).toEqual(
      perTaskEnvs
    );
  });
});

function roundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}
