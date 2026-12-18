import { describe, expect, it } from "vitest";
import { mobileHostChoices, mobilePairingUrl, tokenHint } from "./mobilePairing";

describe("mobile pairing helpers", () => {
  it("keeps the token in the fragment and triage routing in the query", () => {
    const url = mobilePairingUrl("100.64.1.2", 4242, "secret token");
    expect(url).toBe("http://100.64.1.2:4242/?triage=1#token=secret%20token");
    expect(url.indexOf("#token=")).toBeGreaterThan(url.indexOf("?triage=1"));
  });

  it("brackets ipv6 hosts", () => {
    expect(mobilePairingUrl("fd7a:115c:a1e0::1", 4242, "abc")).toContain("http://[fd7a:115c:a1e0::1]:4242/");
  });

  it("preserves an explicit https pairing scheme and rejects paths", () => {
    expect(mobilePairingUrl("https://canvas.example.com", null, "abc")).toBe("https://canvas.example.com/?triage=1#token=abc");
    expect(() => mobilePairingUrl("canvas.example.com/admin", null, "abc")).toThrow("without a path");
  });

  it("orders tailscale before lan and dedupes the current host", () => {
    const choices = mobileHostChoices({
      bind_host: "0.0.0.0",
      port: 4242,
      exposed: true,
      tailscale_ipv4: "100.64.1.2",
      lan_ipv4: "192.168.1.20",
    }, "192.168.1.20:4242");
    expect(choices.map((choice) => choice.kind)).toEqual(["tailscale", "lan"]);
    expect(choices[0]).toMatchObject({ host: "100.64.1.2", port: 4242 });
  });

  it("falls back to a non-loopback current browser host", () => {
    expect(mobileHostChoices(null, "canvas.example.com")).toEqual([
      { kind: "current", label: "This browser address", host: "canvas.example.com", port: null },
    ]);
  });

  it("does not mint direct-address choices while the daemon is loopback-only", () => {
    expect(mobileHostChoices({
      bind_host: "127.0.0.1",
      port: 4242,
      exposed: false,
      tailscale_ipv4: "100.64.1.2",
      lan_ipv4: "192.168.1.20",
    }, "localhost:4242")).toEqual([]);
  });

  it("redacts token display to a short suffix", () => {
    expect(tokenHint("abcdef1234567890")).toBe("…34567890");
  });
});
