import { describe, expect, it } from "vitest";
import {
  CircuitBreaker,
  CircuitBreakerOpenError,
} from "../../src/vendor/circuitBreaker.js";

describe("CircuitBreaker", () => {
  it("opens after reaching failure threshold and recovers after resetTimeoutMs", async () => {
    let currentTime = 1_000;
    const cb = new CircuitBreaker({
      failureThreshold: 3,
      resetTimeoutMs: 10_000,
      now: () => currentTime,
    });

    expect(cb.getState()).toBe("CLOSED");

    for (let i = 0; i < 3; i += 1) {
      await expect(
        cb.execute(async () => {
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
    }

    expect(cb.getState()).toBe("OPEN");

    await expect(cb.execute(async () => "ok")).rejects.toBeInstanceOf(
      CircuitBreakerOpenError,
    );

    // Advance clock past resetTimeoutMs -> HALF_OPEN
    currentTime += 10_000;
    expect(cb.getState()).toBe("HALF_OPEN");

    const value = await cb.execute(async () => "recovered");
    expect(value).toBe("recovered");
    expect(cb.getState()).toBe("CLOSED");
  });

  it("re-opens immediately if probe fails in HALF_OPEN", async () => {
    let currentTime = 5_000;
    const cb = new CircuitBreaker({
      failureThreshold: 1,
      resetTimeoutMs: 5_000,
      now: () => currentTime,
    });

    await expect(
      cb.execute(async () => {
        throw new Error("fail-1");
      }),
    ).rejects.toThrow("fail-1");
    expect(cb.getState()).toBe("OPEN");

    currentTime += 5_000;
    expect(cb.getState()).toBe("HALF_OPEN");

    await expect(
      cb.execute(async () => {
        throw new Error("fail-probe");
      }),
    ).rejects.toThrow("fail-probe");
    expect(cb.getState()).toBe("OPEN");
  });

  it("does not trip on non-countable business errors", async () => {
    const cb = new CircuitBreaker({
      failureThreshold: 2,
      resetTimeoutMs: 10_000,
    });

    for (let i = 0; i < 5; i += 1) {
      await expect(
        cb.execute(
          async () => {
            throw new Error("422 price mismatch");
          },
          () => false,
        ),
      ).rejects.toThrow("422 price mismatch");
    }

    expect(cb.getState()).toBe("CLOSED");
  });
});
