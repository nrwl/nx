import * as pc from 'picocolors';
import { logger } from '@nx/devkit/utils';
import type { RenderedChunk } from 'rollup';

const formatBytes = (bytes: number) => {
  if (bytes === 0) return '0 Byte';
  const k = 1000;
  const dm = 3;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
};

export function analyze() {
  return {
    name: 'rollup-plugin-nx-analyzer',
    renderChunk(source: string, chunk: RenderedChunk) {
      const sourceBytes = formatBytes(source.length);
      const fileName = chunk.fileName;
      logger.info(`  ${pc.bold(fileName)} ${pc.cyan(sourceBytes)}`);
    },
  };
}
