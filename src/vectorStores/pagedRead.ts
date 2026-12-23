/**
 * The page-by-page read of a stored collection index, in one place for the adapters whose database has no
 * aggregation of its own. `distinctSourcePaths` of the Chroma, Qdrant, Weaviate and OpenSearch adapters reads the collection's
 * rows page by page, metadata only, and keeps the distinct values (docs/architecture.md, "An empty search of the
 * named documents is checked before it is answered as empty"); what those loops shared was the loop, its stop
 * and its deadline, not the read.
 *
 * The cursor is the database's own — a row offset, a scroll offset, an object id — and only the page reader knows
 * it, so the reader says what the page holds and the cursor of the next page, or null when this was the last one.
 *
 * The whole read runs under **one** deadline, and not one per page: the caller names the budget of the read (the
 * search's own, with the request's abort folded into it), so an index too large to read in it stops the read rather
 * than the request that asked for it. A deadline per page would give every page the whole budget again, and the
 * caller's wait would end while the read carried on through the rest of the collection.
 */

import { OperationAbortError, withTimeoutAndAbort } from "../observability/timeout.js";

/** One page of a paged read: what it holds and the cursor of the next page, or null when this was the last one. */
export type ReadPage<TCursor, TItem> = { items: readonly TItem[]; next: TCursor | null };

/**
 * Every item of a collection read page by page, in the order the database gives the pages.
 *
 * It stops when the deadline passes or the caller's signal aborts: the caller's wait ends at once with the timeout
 * or the abort, and no further page is asked for. The page that was in flight is not cancelled — a database client
 * cannot be told to stop one — so it finishes on the database and its items are the last the read has.
 */
export async function readAllPages<TCursor, TItem>(input: {
  /** One page. A `null` cursor is the first page: each database starts from wherever it starts. */
  readPage(cursor: TCursor | null): Promise<ReadPage<TCursor, TItem>>;
  /** The deadline of the whole read. Without one the pages run until they are done. */
  timeoutMs?: number;
  label?: string;
  abortSignal?: AbortSignal;
}): Promise<TItem[]> {
  const label = input.label ?? "vector store page read";
  // The read's own stop: the deadline, or the caller's abort. The loop checks it after the page in flight.
  const stopped = new AbortController();
  const onCallerAbort = () => stopped.abort();
  if (input.abortSignal) {
    if (input.abortSignal.aborted) onCallerAbort();
    else input.abortSignal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const timer = input.timeoutMs === undefined ? undefined : setTimeout(() => stopped.abort(), input.timeoutMs);
  const read = async (): Promise<TItem[]> => {
    const items: TItem[] = [];
    let cursor: TCursor | null = null;
    for (;;) {
      const page = await input.readPage(cursor);
      items.push(...page.items);
      if (page.next === null || stopped.signal.aborted) return items;
      cursor = page.next;
    }
  };
  try {
    if (input.timeoutMs === undefined) {
      const items = await read();
      if (stopped.signal.aborted) throw new OperationAbortError(`${label} aborted.`);
      return items;
    }
    return await withTimeoutAndAbort({
      promise: read(),
      timeoutMs: input.timeoutMs,
      label,
      abortSignal: input.abortSignal,
    });
  } finally {
    if (timer) clearTimeout(timer);
    input.abortSignal?.removeEventListener("abort", onCallerAbort);
  }
}
