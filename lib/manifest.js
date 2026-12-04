// Manifest build/read and local-plugin archive helpers.

/**
 * Build the manifest object from a list of bundle infos.
 * @param {Array<{name: string, version?: string}>} bundles
 * @param {Array<{name: string}>} localPlugins  local (file/path) plugins to bundle sources
 */
export function buildManifest(bundles, localPlugins = []) {
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    bundles: bundles.map((b) => ({
      name: b.name,
      version: b.version ?? null,
    })),
    localPlugins: localPlugins.map((p) => ({ name: p.name })),
  };
}
