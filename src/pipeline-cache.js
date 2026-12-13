// Full pipeline data shared by all lanes and refreshes: key `project#iid` -> { updatedAt, raw }.
// GitLab changes a pipeline's updatedAt when its status or a job changes, so an entry with the
// same updatedAt is still right. Entries not used for idleMs are removed by sweep().

export const PIPELINE_CACHE_IDLE_MS = 1_800_000;

export function createPipelineCache({ now = Date.now, idleMs = PIPELINE_CACHE_IDLE_MS } = {}) {
  const entries = new Map();
  return {
    get(key) {
      const hit = entries.get(key);
      if (!hit) return undefined;
      hit.usedAt = now();
      return { updatedAt: hit.updatedAt, raw: hit.raw };
    },
    set(key, { updatedAt, raw }) {
      entries.set(key, { updatedAt, raw, usedAt: now() });
    },
    // [[key, { updatedAt, raw }]] for the snapshot.
    dump() {
      return [...entries].map(([key, { updatedAt, raw }]) => [key, { updatedAt, raw }]);
    },
    // Entries from a snapshot count as used now, so sweep() keeps them for idleMs.
    load(list) {
      for (const [key, { updatedAt, raw }] of list) entries.set(key, { updatedAt, raw, usedAt: now() });
    },
    sweep() {
      for (const [key, hit] of entries) if (now() - hit.usedAt >= idleMs) entries.delete(key);
    },
  };
}
