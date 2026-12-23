export interface RetryOptions {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs?: number;
  shouldRetry: (error: unknown) => boolean;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

export async function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const maxDelayMs = options.maxDelayMs ?? 5000;

  let attempt = 0;
  while (true) {
    try {
      return await operation(attempt);
    } catch (error) {
      if (attempt >= options.maxRetries || !options.shouldRetry(error)) {
        throw error;
      }
      // Full jitter exponential backoff prevents thundering-herd retries
      const expDelay = Math.min(maxDelayMs, options.baseDelayMs * 2 ** attempt);
      const jitteredDelay = Math.max(1, Math.floor(random() * expDelay));
      attempt += 1;
      await sleep(jitteredDelay);
    }
  }
}
