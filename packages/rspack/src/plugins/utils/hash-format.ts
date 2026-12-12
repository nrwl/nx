import { logger } from '@nx/devkit/utils';

export interface HashFormat {
  chunk: string;
  extract: string;
  file: string;
  script: string;
}

const MAX_HASH_LENGTH = 16;

export function getOutputHashFormat(
  option: string,
  length = MAX_HASH_LENGTH
): HashFormat {
  if (length > MAX_HASH_LENGTH) {
    logger.warn(
      `Hash format length cannot be longer than ${MAX_HASH_LENGTH}. Using default of ${MAX_HASH_LENGTH}.`
    );
    length = MAX_HASH_LENGTH;
  }
  const hashFormats: { [option: string]: HashFormat } = {
    none: { chunk: '', extract: '', file: '', script: '' },
    media: { chunk: '', extract: '', file: `.[hash:${length}]`, script: '' },
    bundles: {
      // [contenthash] is rspack's recommended hash for caching, matching the entry
      // `filename`; [chunkhash] omits module ids and can serve stale chunks (nx#36014).
      chunk: `.[contenthash:${length}]`,
      extract: `.[contenthash:${length}]`,
      file: '',
      script: `.[contenthash:${length}]`,
    },
    all: {
      chunk: `.[contenthash:${length}]`,
      extract: `.[contenthash:${length}]`,
      file: `.[contenthash:${length}]`,
      script: `.[contenthash:${length}]`,
    },
  };
  return hashFormats[option] || hashFormats['none'];
}
