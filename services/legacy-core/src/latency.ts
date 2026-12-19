import { config } from './config';

/** Simulates mainframe batch-window / monolith processing latency (default 150-300ms). */
export const simulateLatency = (): Promise<void> => {
  const { minLatencyMs: lo, maxLatencyMs: hi } = config;
  const ms = lo + Math.floor(Math.random() * (hi - lo + 1));
  return new Promise((resolve) => setTimeout(resolve, ms));
};
