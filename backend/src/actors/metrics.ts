// Metrics actor: per-minute buckets for the last 60 minutes, one instance
// per deployment (named "global" in production; a single [[actors]] binding
// in telnyx.toml). Each bucket holds, per kind:name (`webhook:variables`,
// `mcp:<tool>`, `mcp:unauthorized`, `dep:kv`, `dep:actor`): a count, an
// error count, a refused count and a small latency histogram.
//
// State transitions are exported as pure functions over a small storage
// interface so unit tests can exercise them against in-memory fakes (the
// actor class below is a thin wrapper over the same logic, as in parcel.ts
// and deliverySlot.ts).

import { StatefulActor } from "@telnyx/edge-runtime";
import type { MetricSample } from "../metrics.ts";

export const METRICS_STATE_KEY = "state";

// Upper edges of the latency histogram (ms). A sample lands in bucket i
// when edges[i-1] <= ms < edges[i]; the bucket above the last edge is
// open-ended.
export const HISTOGRAM_EDGES = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000] as const;

export interface BucketCounts {
  count: number;
  errors: number;
  refused: number;
  histogram: number[]; // one slot per edge, plus the open-ended top bucket
}

export interface MetricsState {
  // minute index (epoch ms / 60000, floored) -> name -> counts
  buckets: Record<string, Record<string, BucketCounts>>;
}

export function emptyMetrics(): MetricsState {
  return { buckets: {} };
}

export function emptyCounts(): BucketCounts {
  return {
    count: 0,
    errors: 0,
    refused: 0,
    histogram: new Array<number>(HISTOGRAM_EDGES.length + 1).fill(0),
  };
}

export function minuteKey(now: number): number {
  return Math.floor(now / 60_000);
}

export function histogramIndex(ms: number): number {
  for (let i = 0; i < HISTOGRAM_EDGES.length; i++) {
    if (ms < HISTOGRAM_EDGES[i]) return i;
  }
  return HISTOGRAM_EDGES.length;
}

// Keep only buckets from the last 60 minutes (a bucket is dropped once its
// minute index is more than 60 behind the current one).
export function purgeBuckets(state: MetricsState, now: number): MetricsState {
  const cutoff = minuteKey(now) - 60;
  const buckets: Record<string, Record<string, BucketCounts>> = {};
  for (const [key, names] of Object.entries(state.buckets)) {
    if (Number(key) >= cutoff) buckets[key] = names;
  }
  return { buckets };
}

export function applyRecord(
  state: MetricsState,
  samples: MetricSample[],
  now: number,
): MetricsState {
  const purged = purgeBuckets(state, now);
  if (samples.length === 0) return purged;
  const key = String(minuteKey(now));
  const names: Record<string, BucketCounts> = { ...(purged.buckets[key] ?? {}) };
  for (const sample of samples) {
    const base = names[sample.name] ?? emptyCounts();
    const histogram = [...base.histogram];
    histogram[histogramIndex(sample.ms)] += 1;
    names[sample.name] = {
      count: base.count + 1,
      errors: base.errors + (sample.error ? 1 : 0),
      refused: base.refused + (sample.refused ? 1 : 0),
      histogram,
    };
  }
  return { buckets: { ...purged.buckets, [key]: names } };
}

export interface NameAggregate {
  count: number;
  errors: number;
  refused: number;
  p50: number | null; // ms
  p95: number | null; // ms
}

// Nearest-rank percentile over a histogram: the p-th value's rank is
// ceil(p * total); inside the containing bucket values are assumed evenly
// spread (linear interpolation between the bucket's edges). A percentile
// falling into the open-ended top bucket reports its lower edge — the
// samples are known to be at least that large.
export function percentile(
  histogram: readonly number[],
  fraction: number,
): number | null {
  const total = histogram.reduce((sum, n) => sum + n, 0);
  if (total === 0) return null;
  const target = Math.max(1, Math.ceil(fraction * total));
  let cumulative = 0;
  for (let i = 0; i < histogram.length; i++) {
    const count = histogram[i]!;
    if (count === 0) continue;
    if (cumulative + count >= target) {
      const low = i === 0 ? 0 : HISTOGRAM_EDGES[i - 1]!;
      if (i === histogram.length - 1) return low;
      const offset = (target - cumulative - 0.5) / count;
      return low + Math.round(offset * (HISTOGRAM_EDGES[i]! - low));
    }
    cumulative += count;
  }
  return null;
}

export function aggregate(
  state: MetricsState,
  now: number,
  windowMs: number,
): Record<string, NameAggregate> {
  const cutoff = now - windowMs;
  const merged: Record<string, BucketCounts> = {};
  for (const [key, names] of Object.entries(state.buckets)) {
    if (Number(key) * 60_000 < cutoff) continue;
    for (const [name, counts] of Object.entries(names)) {
      const base = merged[name] ?? emptyCounts();
      merged[name] = {
        count: base.count + counts.count,
        errors: base.errors + counts.errors,
        refused: base.refused + counts.refused,
        histogram: base.histogram.map((n, i) => n + counts.histogram[i]!),
      };
    }
  }
  const out: Record<string, NameAggregate> = {};
  for (const [name, counts] of Object.entries(merged)) {
    out[name] = {
      count: counts.count,
      errors: counts.errors,
      refused: counts.refused,
      p50: percentile(counts.histogram, 0.5),
      p95: percentile(counts.histogram, 0.95),
    };
  }
  return out;
}

export interface MetricsReport {
  last_5_minutes: Record<string, NameAggregate>;
  last_60_minutes: Record<string, NameAggregate>;
}

export class Metrics extends StatefulActor {
  private async load(): Promise<MetricsState> {
    const existing = await this.ctx.storage.get<MetricsState>(METRICS_STATE_KEY);
    if (existing !== undefined && existing !== null) return existing;
    return emptyMetrics();
  }

  async record(
    samples: MetricSample[],
    now: number,
  ): Promise<{ recorded: true }> {
    if (samples.length === 0) return { recorded: true };
    await this.ctx.storage.put(
      METRICS_STATE_KEY,
      applyRecord(await this.load(), samples, now),
    );
    return { recorded: true };
  }

  async snapshot(now: number): Promise<MetricsReport> {
    const state = purgeBuckets(await this.load(), now);
    return {
      last_5_minutes: aggregate(state, now, 5 * 60_000),
      last_60_minutes: aggregate(state, now, 60 * 60_000),
    };
  }
}
