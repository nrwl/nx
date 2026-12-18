export interface PublishExecutorSchema {
  packageRoot?: string;
  registry?: string;
  tag?: string;
  otp?: string;
  dryRun?: boolean;
  access?: 'public' | 'restricted';
  firstRelease?: boolean;
  nxReleaseVersionData?: Record<
    string,
    { currentVersion: string; newVersion: string | null; [key: string]: any }
  >;
}
