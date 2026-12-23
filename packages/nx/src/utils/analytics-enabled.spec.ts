import { isAnalyticsEnabled } from './analytics-enabled';

describe('isAnalyticsEnabled', () => {
  const originalDoNotTrack = process.env.DO_NOT_TRACK;

  beforeEach(() => {
    delete process.env.DO_NOT_TRACK;
  });

  afterEach(() => {
    if (originalDoNotTrack === undefined) {
      delete process.env.DO_NOT_TRACK;
    } else {
      process.env.DO_NOT_TRACK = originalDoNotTrack;
    }
  });

  it('returns false when DO_NOT_TRACK=1 even if analytics is enabled', () => {
    process.env.DO_NOT_TRACK = '1';
    expect(isAnalyticsEnabled({ analytics: true })).toBe(false);
  });

  it.each([undefined, '', '0', 'false'])(
    'follows nx.json when DO_NOT_TRACK is %j',
    (value) => {
      if (value !== undefined) {
        process.env.DO_NOT_TRACK = value;
      }
      expect(isAnalyticsEnabled({ analytics: true })).toBe(true);
      expect(isAnalyticsEnabled({ analytics: false })).toBe(false);
      expect(isAnalyticsEnabled({})).toBe(false);
      expect(isAnalyticsEnabled(null)).toBe(false);
    }
  );
});
