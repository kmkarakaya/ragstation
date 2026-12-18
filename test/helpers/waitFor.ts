import assert from "node:assert/strict";

/**
 * Waits for an event a test cannot await directly, instead of sleeping a fixed time and hoping the machine was
 * fast enough. Two cases need it here: work the server does after the response was already sent (the operational
 * log middleware in src/observability/logger.ts writes its row on `res.on("finish")` / `res.on("close")`), and
 * state a fake or a worker reaches on its own schedule.
 *
 * The wait ends on the event. `timeoutMs` only bounds how long a broken build takes to fail: when the event
 * never comes the test fails with `label` instead of hanging.
 */
export async function waitFor(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 5_000,
  intervalMs = 2,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() >= deadline) assert.fail(`timed out after ${timeoutMs} ms waiting for: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
