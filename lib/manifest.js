// Manifest build/read and local-plugin archive helpers.

/**
 * Build the manifest object from a list of bundle infos.
 * @param {Array<{name: string, version?: string, source?: string}>} bundles
 * @param {Array<{name: string}>} localPlugins  local (file/path) plugins to bundle sources
 * @param {'third-party'|'all'} scope  which bundles the manifest covers
 */
export function buildManifest(bundles, localPlugins = [], scope = 'third-party') {
  return {
    schemaVersion: 1,
    scope,
    generatedAt: new Date().toISOString(),
    bundles: bundles.map((b) => ({
      name: b.name,
      version: b.version ?? null,
      ...(b.source ? { source: b.source } : {}),
    })),
    localPlugins: localPlugins.map((p) => ({ name: p.name })),
  };
}
