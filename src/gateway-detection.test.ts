// ============================================================================
// AI-Connect - Gateway Detection Tests
// ============================================================================

import { describe, test, expect } from "bun:test";
import { isIPv4Address, detectGateway } from "./gateway-detection.ts";
import { StructuredLogger } from "./logger.ts";

describe("isIPv4Address", () => {
  test("accepts valid IPv4 addresses", () => {
    expect(isIPv4Address("192.168.1.1")).toBe(true);
    expect(isIPv4Address("10.0.0.1")).toBe(true);
    expect(isIPv4Address("0.0.0.0")).toBe(true);
    expect(isIPv4Address("255.255.255.255")).toBe(true);
    expect(isIPv4Address("127.0.0.1")).toBe(true);
  });

  test("rejects invalid IPv4 addresses", () => {
    expect(isIPv4Address("")).toBe(false);
    expect(isIPv4Address("abc")).toBe(false);
    expect(isIPv4Address("192.168.1")).toBe(false);
    expect(isIPv4Address("192.168.1.1.1")).toBe(false);
    expect(isIPv4Address("256.0.0.1")).toBe(false);
    expect(isIPv4Address("192.168.1.-1")).toBe(false);
    expect(isIPv4Address("192.168.01.1")).toBe(false); // leading zero
    expect(isIPv4Address("link#5")).toBe(false);
    expect(isIPv4Address("fe80::1")).toBe(false);
  });
});

describe("detectGateway", () => {
  test("detects gateway on current platform (macOS)", async () => {
    // This test runs on the actual system — it should detect a real gateway
    const logger = new StructuredLogger({ level: "error" }); // suppress output
    const gateway = await detectGateway(logger);

    expect(typeof gateway).toBe("string");
    expect(gateway.length).toBeGreaterThan(0);
    expect(isIPv4Address(gateway)).toBe(true);
  });
});
