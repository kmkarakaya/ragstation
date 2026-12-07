/**
 * Turns the lines of `docker compose --progress json pull` into one growing percentage. Docker names a layer's size
 * only when its download starts, so the sum of the known sizes alone would jump to 100 % too early: `expectedBytes`
 * (the size in the catalog) is the least the total can be.
 */
export function createPullProgress(expectedBytes = 0) {
  const layers = new Map<string, { done: number; total: number }>();
  let highest = 0;
  return {
    /** Takes one output line; returns what to report, or null when the line says nothing about the download. */
    read(line: string): { percent: number; doneBytes: number; totalBytes: number } | null {
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
      const { id, parent_id: parent, text, status, current, total } = event;
      if (typeof id !== "string" || typeof parent !== "string") return null;
      const layer = layers.get(id);
      if (text === "Downloading" && typeof current === "number" && typeof total === "number" && total > 0) {
        layers.set(id, { done: Math.max(layer?.done ?? 0, Math.min(current, total)), total });
      } else if (layer && (status === "Done" || text === "Download complete" || text === "Extracting" || text === "Pull complete")) {
        layer.done = layer.total;
      } else {
        return null;
      }
      let doneBytes = 0;
      let knownBytes = 0;
      for (const entry of layers.values()) {
        doneBytes += entry.done;
        knownBytes += entry.total;
      }
      const totalBytes = Math.max(knownBytes, expectedBytes);
      // 100 is for the finished image: unpacking the last layer takes a while after its download.
      highest = Math.max(highest, Math.min(99, Math.floor((doneBytes / totalBytes) * 100)));
      return { percent: highest, doneBytes, totalBytes };
    },
  };
}
