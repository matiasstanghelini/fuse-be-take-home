import { describe, expect, it, vi } from "vitest";
import { withRetry } from "../../src/vendor/retry.js";

describe("withRetry", () => {
  it("retries transient errors and eventually succeeds", async () => {
    const sleep = vi.fn(async () => {});
    let attempts = 0;

    const result = await withRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          throw new Error("transient");
        }
        return "ok";
      },
      {
        maxRetries: 3,
        baseDelayMs: 100,
        shouldRetry: () => true,
        sleep,
        random: () => 0.5,
      },
    );

    expect(result).toBe("ok");
    expect(attempts).toBe(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenNthCalledWith(1, 50);
    expect(sleep).toHaveBeenNthCalledWith(2, 100);
  });

  it("does not retry non-retryable errors", async () => {
    const sleep = vi.fn(async () => {});
    let attempts = 0;

    await expect(
      withRetry(
        async () => {
          attempts += 1;
          throw new Error("fatal");
        },
        {
          maxRetries: 3,
          baseDelayMs: 100,
          shouldRetry: () => false,
          sleep,
        },
      ),
    ).rejects.toThrow("fatal");

    expect(attempts).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("rethrows after exhausting maxRetries", async () => {
    const sleep = vi.fn(async () => {});
    let attempts = 0;

    await expect(
      withRetry(
        async () => {
          attempts += 1;
          throw new Error("always-fails");
        },
        {
          maxRetries: 2,
          baseDelayMs: 50,
          shouldRetry: () => true,
          sleep,
          random: () => 1,
        },
      ),
    ).rejects.toThrow("always-fails");

    expect(attempts).toBe(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });
});
