// TODO(v26): import the subject files directly once every supported nx ships them.
export function requireNxSubject<T>(
  subjectPath: string,
  barrelPath: string
): T {
  let resolved: string;
  try {
    resolved = require.resolve(subjectPath);
  } catch {
    return require(barrelPath);
  }
  return require(resolved);
}
