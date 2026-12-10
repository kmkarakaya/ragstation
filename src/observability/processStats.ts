import os from "node:os";
import { monitorEventLoopDelay, type ELDHistogram } from "node:perf_hooks";

export interface ProcessStats {
  /** Share of one core used by this process over the last ~10 s (can exceed 100 with several busy threads). */
  cpuPercent: number;
  rssMb: number;
  heapUsedMb: number;
  /** Main-thread event loop delay over the last ~10 s, in milliseconds. */
  eventLoopLagMs: { p50: number; p99: number; max: number };
  cores: number;
}

interface Snapshot {
  at: number;
  cpuMicros: number;
  lag: { p50: number; p99: number; max: number };
}

const SAMPLE_INTERVAL_MS = 1000;
const WINDOW_SAMPLES = 10;
const LAG_RESOLUTION_MS = 10;

const round1 = (value: number) => Math.round(value * 10) / 10;
const toMb = (bytes: number) => round1(bytes / (1024 * 1024));

/**
 * Samples this process once a second: CPU time deltas and event loop delay percentiles, kept for a short
 * rolling window. Started on the first read; the timer is unref'd so it never keeps the process alive.
 */
export function createProcessStatsSampler() {
  let timer: NodeJS.Timeout | null = null;
  let histogram: ELDHistogram | null = null;
  const snapshots: Snapshot[] = [];

  const cpuMicros = () => {
    const usage = process.cpuUsage();
    return usage.user + usage.system;
  };
  // The delay the histogram records includes the timer resolution itself; an idle loop reads about that value.
  const lagMs = (nanos: number) => Math.max(0, nanos / 1e6 - LAG_RESOLUTION_MS);

  function sample() {
    if (!histogram) return;
    const lag = histogram.count > 0
      ? { p50: lagMs(histogram.percentile(50)), p99: lagMs(histogram.percentile(99)), max: lagMs(histogram.max) }
      : { p50: 0, p99: 0, max: 0 };
    histogram.reset();
    snapshots.push({ at: Date.now(), cpuMicros: cpuMicros(), lag });
    while (snapshots.length > WINDOW_SAMPLES + 1) snapshots.shift();
  }

  function start() {
    if (timer) return;
    histogram = monitorEventLoopDelay({ resolution: LAG_RESOLUTION_MS });
    histogram.enable();
    snapshots.push({ at: Date.now(), cpuMicros: cpuMicros(), lag: { p50: 0, p99: 0, max: 0 } });
    timer = setInterval(sample, SAMPLE_INTERVAL_MS);
    timer.unref();
  }

  function read(): ProcessStats {
    start();
    const memory = process.memoryUsage();
    const first = snapshots[0];
    const last = snapshots[snapshots.length - 1];
    const elapsedMs = last.at - first.at;
    // Until the first sample exists there is no window yet; report zero rather than a made-up number.
    const cpuPercent = elapsedMs > 0 ? ((last.cpuMicros - first.cpuMicros) / 1000 / elapsedMs) * 100 : 0;
    const lags = snapshots.slice(1).map((snapshot) => snapshot.lag);
    const p50s = lags.map((lag) => lag.p50).sort((a, b) => a - b);
    return {
      cpuPercent: round1(cpuPercent),
      rssMb: toMb(memory.rss),
      heapUsedMb: toMb(memory.heapUsed),
      eventLoopLagMs: {
        p50: round1(p50s.length ? p50s[Math.floor(p50s.length / 2)] : 0),
        p99: round1(Math.max(0, ...lags.map((lag) => lag.p99))),
        max: round1(Math.max(0, ...lags.map((lag) => lag.max))),
      },
      cores: os.availableParallelism?.() ?? os.cpus().length,
    };
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    histogram?.disable();
    histogram = null;
    snapshots.length = 0;
  }

  return { read, stop };
}

/** One sampler per process: the numbers describe the process, not an app instance. */
export const processStats = createProcessStatsSampler();
