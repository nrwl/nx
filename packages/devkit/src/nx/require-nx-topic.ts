// TODO(v26): import the topic files directly once every supported nx ships them.
export function requireNxTopic<T>(topicPath: string, barrelPath: string): T {
  let resolved: string;
  try {
    resolved = require.resolve(topicPath);
  } catch {
    return require(barrelPath);
  }
  return require(resolved);
}
