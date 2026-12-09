export interface ComponentGeneratorSchema {
  path: string;
  /**
   * Custom element tag name. Must contain a hyphen. Defaults to
   * `<prefix>-<file-name>` when the file name has no hyphen.
   */
  tagName?: string;
  /**
   * Prefix used to build the tag name when `--tagName` is not given and
   * the file name contains no hyphen. Defaults to the workspace npm
   * scope, or `app`.
   */
  prefix?: string;
  js?: boolean;
  skipTests?: boolean;
  export?: boolean;
  inSourceTests?: boolean;
  skipFormat?: boolean;
}

export interface NormalizedSchema extends ComponentGeneratorSchema {
  directory: string;
  projectName: string;
  projectSourceRoot?: string;
  fileName: string;
  className: string;
  filePath: string;
  tagName: string;
}
