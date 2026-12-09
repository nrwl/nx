import { LinterType } from '@nx/js';

export interface StorybookConfigureSchema {
  project: string;
  interactionTests?: boolean;
  js?: boolean;
  tsConfiguration?: boolean;
  linter?: LinterType;
  configureStaticServe?: boolean;
  skipFormat?: boolean;
}
