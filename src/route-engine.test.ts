import { describe, test, expect } from "bun:test";
import { RouteEngine } from "./route-engine.ts";
import type { RoutingRule } from "./types.ts";

describe("RouteEngine", () => {
  // --- Domain wildcard matching ---

  describe("domain wildcard matching", () => {
    test("*.github.com matches sub.github.com", () => {
      const engine = new RouteEngine("direct");
      engine.addRule({ match: "*.github.com", action: "proxy" });
      const result = engine.match("sub.github.com", 443);
      expect(result.action).toBe("proxy");
      expect(result.rule).not.toBeNull();
    });

    test("*.github.com matches a.b.github.com (nested subdomain)", () => {
      const engine = new RouteEngine("direct");
      engine.addRule({ match: "*.github.com", action: "proxy" });
      const result = engine.match("a.b.github.com", 443);
      expect(result.action).toBe("proxy");
    });

    test("*.github.com does NOT match github.com itself", () => {
      const engine = new RouteEngine("direct");
      engine.addRule({ match: "*.github.com", action: "proxy" });
      const result = engine.match("github.com", 443);
      expect(result.action).toBe("direct"); // falls through to default
      expect(result.rule).toBeNull();
    });

    test("wildcard matching is case-insensitive", () => {
      const engine = new RouteEngine("direct");
      engine.addRule({ match: "*.GitHub.COM", action: "proxy" });
      const result = engine.match("Sub.GITHUB.com", 443);
      expect(result.action).toBe("proxy");
    });
  });

  // --- Exact domain matching ---

  describe("exact domain matching", () => {
    test("google.com matches google.com", () => {
      const engine = new RouteEngine("direct");
      engine.addRule({ match: "google.com", action: "proxy" });
      const result = engine.match("google.com", 443);
      expect(result.action).toBe("proxy");
    });

    test("google.com does NOT match sub.google.com", () => {
      const engine = new RouteEngine("direct");
      engine.addRule({ match: "google.com", action: "proxy" });
      const result = engine.match("sub.google.com", 443);
      expect(result.action).toBe("direct"); // default
    });

    test("exact domain matching is case-insensitive", () => {
      const engine = new RouteEngine("direct");
      engine.addRule({ match: "Google.COM", action: "proxy" });
      const result = engine.match("google.com", 443);
      expect(result.action).toBe("proxy");
    });
  });

  // --- IP address matching ---

  describe("IP address matching", () => {
    test("exact IP 10.0.0.1 matches 10.0.0.1", () => {
      const engine = new RouteEngine("direct");
      engine.addRule({ match: "10.0.0.1", action: "reject" });
      const result = engine.match("10.0.0.1", 80);
      expect(result.action).toBe("reject");
    });

    test("exact IP 10.0.0.1 does NOT match 10.0.0.2", () => {
      const engine = new RouteEngine("direct");
      engine.addRule({ match: "10.0.0.1", action: "reject" });
      const result = engine.match("10.0.0.2", 80);
      expect(result.action).toBe("direct");
    });

    test("IP rule does not match domain names", () => {
      const engine = new RouteEngine("direct");
      engine.addRule({ match: "10.0.0.1", action: "reject" });
      const result = engine.match("example.com", 80);
      expect(result.action).toBe("direct");
    });
  });

  // --- CIDR matching ---

  describe("CIDR matching", () => {
    test("192.168.0.0/16 matches 192.168.1.100", () => {
      const engine = new RouteEngine("proxy");
      engine.addRule({ match: "192.168.0.0/16", action: "direct" });
      const result = engine.match("192.168.1.100", 80);
      expect(result.action).toBe("direct");
    });

    test("192.168.0.0/16 matches 192.168.255.255", () => {
      const engine = new RouteEngine("proxy");
      engine.addRule({ match: "192.168.0.0/16", action: "direct" });
      const result = engine.match("192.168.255.255", 80);
      expect(result.action).toBe("direct");
    });

    test("192.168.0.0/16 does NOT match 10.0.0.1", () => {
      const engine = new RouteEngine("proxy");
      engine.addRule({ match: "192.168.0.0/16", action: "direct" });
      const result = engine.match("10.0.0.1", 80);
      expect(result.action).toBe("proxy"); // default
    });

    test("10.0.0.0/8 matches any 10.x.x.x address", () => {
      const engine = new RouteEngine("proxy");
      engine.addRule({ match: "10.0.0.0/8", action: "direct" });
      expect(engine.match("10.0.0.1", 80).action).toBe("direct");
      expect(engine.match("10.255.255.255", 80).action).toBe("direct");
      expect(engine.match("10.100.50.25", 80).action).toBe("direct");
    });

    test("CIDR /32 matches only the exact IP", () => {
      const engine = new RouteEngine("proxy");
      engine.addRule({ match: "192.168.1.1/32", action: "direct" });
      expect(engine.match("192.168.1.1", 80).action).toBe("direct");
      expect(engine.match("192.168.1.2", 80).action).toBe("proxy");
    });

    test("CIDR /0 matches all IPs", () => {
      const engine = new RouteEngine("proxy");
      engine.addRule({ match: "0.0.0.0/0", action: "direct" });
      expect(engine.match("1.2.3.4", 80).action).toBe("direct");
      expect(engine.match("255.255.255.255", 80).action).toBe("direct");
    });

    test("CIDR does not match domain names", () => {
      const engine = new RouteEngine("proxy");
      engine.addRule({ match: "192.168.0.0/16", action: "direct" });
      const result = engine.match("example.com", 80);
      expect(result.action).toBe("proxy");
    });
  });

  // --- First-match-wins ordering ---

  describe("first-match-wins ordering", () => {
    test("first matching rule wins when multiple rules match", () => {
      const engine = new RouteEngine("direct");
      engine.addRule({ name: "first", match: "*.example.com", action: "proxy" });
      engine.addRule({ name: "second", match: "*.example.com", action: "reject" });
      const result = engine.match("sub.example.com", 443);
      expect(result.action).toBe("proxy");
      expect(result.rule?.name).toBe("first");
    });

    test("more specific rule wins if placed first", () => {
      const engine = new RouteEngine("direct");
      engine.addRule({ name: "specific", match: "api.github.com", action: "reject" });
      engine.addRule({ name: "wildcard", match: "*.github.com", action: "proxy" });

      // api.github.com matches the first (exact) rule
      const result1 = engine.match("api.github.com", 443);
      expect(result1.action).toBe("reject");
      expect(result1.rule?.name).toBe("specific");

      // other.github.com matches the second (wildcard) rule
      const result2 = engine.match("other.github.com", 443);
      expect(result2.action).toBe("proxy");
      expect(result2.rule?.name).toBe("wildcard");
    });

    test("IP rule before CIDR rule takes precedence", () => {
      const engine = new RouteEngine("proxy");
      engine.addRule({ name: "exact-ip", match: "192.168.1.1", action: "reject" });
      engine.addRule({ name: "cidr", match: "192.168.0.0/16", action: "direct" });

      const result1 = engine.match("192.168.1.1", 80);
      expect(result1.action).toBe("reject");
      expect(result1.rule?.name).toBe("exact-ip");

      const result2 = engine.match("192.168.1.2", 80);
      expect(result2.action).toBe("direct");
      expect(result2.rule?.name).toBe("cidr");
    });
  });

  // --- Default action fallback ---

  describe("default action fallback", () => {
    test("returns default action when no rules match", () => {
      const engine = new RouteEngine("proxy");
      engine.addRule({ match: "*.github.com", action: "direct" });
      const result = engine.match("google.com", 443);
      expect(result.action).toBe("proxy");
      expect(result.rule).toBeNull();
    });

    test("default action is configurable", () => {
      const engine = new RouteEngine("reject");
      const result = engine.match("anything.com", 443);
      expect(result.action).toBe("reject");
      expect(result.rule).toBeNull();
    });

    test("default action can be changed via setDefaultAction", () => {
      const engine = new RouteEngine("proxy");
      engine.setDefaultAction("direct");
      const result = engine.match("anything.com", 443);
      expect(result.action).toBe("direct");
    });

    test("returns default when engine has no rules", () => {
      const engine = new RouteEngine("direct");
      const result = engine.match("example.com", 80);
      expect(result.action).toBe("direct");
      expect(result.rule).toBeNull();
    });
  });

  // --- RouteMatch includes upstream and fallback info ---

  describe("upstream and fallback chain in RouteMatch", () => {
    test("match returns upstreamName from rule", () => {
      const engine = new RouteEngine("direct");
      engine.addRule({
        name: "github",
        match: "*.github.com",
        action: "proxy",
        upstream: "primary",
      });
      const result = engine.match("api.github.com", 443);
      expect(result.upstreamName).toBe("primary");
    });

    test("match returns fallbackChain from rule", () => {
      const engine = new RouteEngine("direct");
      engine.addRule({
        name: "github",
        match: "*.github.com",
        action: "proxy",
        upstream: "primary",
        fallback: ["backup1", "backup2"],
      });
      const result = engine.match("api.github.com", 443);
      expect(result.fallbackChain).toEqual(["backup1", "backup2"]);
    });

    test("default match has no upstream or fallback", () => {
      const engine = new RouteEngine("proxy");
      const result = engine.match("unknown.com", 443);
      expect(result.upstreamName).toBeUndefined();
      expect(result.fallbackChain).toBeUndefined();
    });
  });

  // --- validateRules ---

  describe("validateRules", () => {
    test("returns no errors for valid rules", () => {
      const engine = new RouteEngine();
      const rules: RoutingRule[] = [
        { name: "github", match: "*.github.com", action: "proxy", upstream: "primary" },
        { name: "local", match: "192.168.0.0/16", action: "direct" },
      ];
      const errors = engine.validateRules(rules, ["primary"]);
      expect(errors).toHaveLength(0);
    });

    test("reports error for unknown upstream reference", () => {
      const engine = new RouteEngine();
      const rules: RoutingRule[] = [
        { match: "*.github.com", action: "proxy", upstream: "nonexistent" },
      ];
      const errors = engine.validateRules(rules, ["primary"]);
      expect(errors).toHaveLength(1);
      expect(errors[0].field).toBe("upstream");
      expect(errors[0].message).toContain("nonexistent");
    });

    test("reports error for unknown fallback reference", () => {
      const engine = new RouteEngine();
      const rules: RoutingRule[] = [
        {
          match: "*.github.com",
          action: "proxy",
          upstream: "primary",
          fallback: ["backup", "unknown"],
        },
      ];
      const errors = engine.validateRules(rules, ["primary", "backup"]);
      expect(errors).toHaveLength(1);
      expect(errors[0].field).toBe("fallback");
      expect(errors[0].message).toContain("unknown");
    });

    test("reports error for empty match pattern", () => {
      const engine = new RouteEngine();
      const rules: RoutingRule[] = [
        { match: "", action: "proxy" },
      ];
      const errors = engine.validateRules(rules, []);
      expect(errors).toHaveLength(1);
      expect(errors[0].field).toBe("match");
    });

    test("reports multiple errors for multiple invalid rules", () => {
      const engine = new RouteEngine();
      const rules: RoutingRule[] = [
        { match: "*.github.com", action: "proxy", upstream: "missing1" },
        { match: "*.example.com", action: "proxy", upstream: "missing2", fallback: ["also-missing"] },
      ];
      const errors = engine.validateRules(rules, []);
      // missing1, missing2, also-missing = 3 errors
      expect(errors).toHaveLength(3);
    });

    test("valid rules with no upstreams pass validation", () => {
      const engine = new RouteEngine();
      const rules: RoutingRule[] = [
        { match: "*.local", action: "direct" },
        { match: "10.0.0.0/8", action: "direct" },
      ];
      const errors = engine.validateRules(rules, []);
      expect(errors).toHaveLength(0);
    });
  });

  // --- Utility methods ---

  describe("utility methods", () => {
    test("getRuleCount returns correct count", () => {
      const engine = new RouteEngine();
      expect(engine.getRuleCount()).toBe(0);
      engine.addRule({ match: "*.github.com", action: "proxy" });
      expect(engine.getRuleCount()).toBe(1);
      engine.addRule({ match: "google.com", action: "direct" });
      expect(engine.getRuleCount()).toBe(2);
    });

    test("clearRules removes all rules", () => {
      const engine = new RouteEngine("reject");
      engine.addRule({ match: "*.github.com", action: "proxy" });
      engine.addRule({ match: "google.com", action: "direct" });
      engine.clearRules();
      expect(engine.getRuleCount()).toBe(0);
      // After clearing, everything falls through to default
      const result = engine.match("sub.github.com", 443);
      expect(result.action).toBe("reject");
    });

    test("getDefaultAction returns current default", () => {
      const engine = new RouteEngine("direct");
      expect(engine.getDefaultAction()).toBe("direct");
    });
  });
});
