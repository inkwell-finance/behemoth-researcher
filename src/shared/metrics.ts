/**
 * Simple metrics collection for behemoth-researcher.
 * Provides Prometheus-style counters and histograms without external dependencies.
 */

export interface Counter {
  inc(value?: number): void;
  value(): number;
}

export interface Histogram {
  observe(value: number): void;
  values(): number[];
  mean(): number;
  min(): number;
  max(): number;
}

/**
 * Create a simple counter metric.
 */
export function createCounter(): Counter {
  let count = 0;
  return {
    inc(value = 1) {
      count += value;
    },
    value() {
      return count;
    },
  };
}

/**
 * Create a histogram metric for tracking distributions.
 */
export function createHistogram(): Histogram {
  const observations: number[] = [];
  return {
    observe(value: number) {
      observations.push(value);
    },
    values() {
      return [...observations];
    },
    mean() {
      if (observations.length === 0) return 0;
      return observations.reduce((a, b) => a + b, 0) / observations.length;
    },
    min() {
      return observations.length === 0 ? 0 : Math.min(...observations);
    },
    max() {
      return observations.length === 0 ? 0 : Math.max(...observations);
    },
  };
}

/**
 * Metrics registry for job handler.
 */
export class JobMetrics {
  completedJobs: Counter;
  failedJobs: Counter;
  jobDuration: Histogram;

  constructor() {
    this.completedJobs = createCounter();
    this.failedJobs = createCounter();
    this.jobDuration = createHistogram();
  }

  /**
   * Get current metrics snapshot.
   */
  snapshot() {
    return {
      completedJobs: this.completedJobs.value(),
      failedJobs: this.failedJobs.value(),
      jobDuration: {
        count: this.jobDuration.values().length,
        mean: this.jobDuration.mean(),
        min: this.jobDuration.min(),
        max: this.jobDuration.max(),
      },
    };
  }
}
