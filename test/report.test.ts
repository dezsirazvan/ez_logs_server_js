import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pathPattern, scrub } from "../src/report";

// A fresh module per test: the fetch wrapper is installed when the module is imported.
const PATCHED = Symbol.for("ezlogs.server.fetch.v3");
const KEY = "ezlsrv_abcdefghijklmnopqrstuv";
type Sent = { url: string; init?: RequestInit };

describe("reporting what the server did (only with the server key)", () => {
  let sent: Sent[];
  let waited: Promise<unknown>[];
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    vi.resetModules();
    delete (globalThis as Record<symbol, unknown>)[PATCHED];
    sent = [];
    waited = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      sent.push({ url, init });
      if (url.includes("unreachable")) throw new TypeError("error sending request");
      if (url.includes("stripe.com")) return new Response("{}", { status: 402 });
      return new Response("ok");
    }) as typeof fetch;
    (globalThis as Record<string, unknown>).EdgeRuntime = { waitUntil: (p: Promise<unknown>) => waited.push(p) };
    process.env.SUPABASE_URL = "https://abc.supabase.co";
    process.env.EZLOGS_SERVER_KEY = KEY;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    delete (globalThis as Record<symbol, unknown>)[PATCHED];
    delete (globalThis as Record<string, unknown>).EdgeRuntime;
    delete process.env.SUPABASE_URL;
    delete process.env.EZLOGS_SERVER_KEY;
  });

  const reports = () => sent.filter((s) => s.url === "https://app.ezlogs.io/api/events");
  const eventsOf = (s: Sent) => (JSON.parse(String(s.init?.body)) as { events: Array<Record<string, any>> }).events;
  const webhook = () => new Request("https://abc.supabase.co/functions/v1/stripe-webhook?x=1", { method: "POST" });

  it("sends a webhook's own step and its outside calls after the answer, in the agents' wire format", async () => {
    const { withEzlogs } = await import("../src/index");
    const handler = withEzlogs(async () => {
      await fetch("https://abc.supabase.co/rest/v1/orders", { method: "PATCH" }); // own database: never an outside call
      await fetch("https://api.stripe.com/v1/customers/cus_ana123/charges?expand=x", { method: "POST" });
      await fetch("https://unreachable.example-mail.com/send").catch(() => null);
      return new Response("ok");
    });
    const response = await handler(webhook());
    expect(response.status).toBe(200);
    await Promise.all(waited);
    expect(waited).toHaveLength(1);
    const [report] = reports();
    expect(new Headers(report!.init?.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    const events = eventsOf(report!);
    expect(events.map((e) => e.source_type)).toEqual(["http_request", "outbound_call", "outbound_call"]);
    const [step, stripe, mail] = events;
    expect(Object.keys(step!)).toEqual(["timestamp", "source_type", "source_data", "outcome", "correlation_id", "resource_ids", "context", "duration_ms", "error_message"]);
    expect(step!.source_data).toEqual({ method: "POST", path: "/__server-action/stripe-webhook", status_code: 200, controller: "server-action", action: "stripe-webhook" });
    expect(step!.outcome).toBe("success");
    expect(stripe!.source_data).toEqual({ kind: "http", host: "stripe.com", method: "POST", path: "/v1/customers/:id/charges", status_code: 402 });
    expect(stripe!.outcome).toBe("failure");
    expect(stripe!.error_message).toBe("HTTP 402");
    expect(mail!.source_data).toMatchObject({ host: "example-mail.com", status_code: 0, error_class: "TypeError" });
    expect(new Set(events.map((e) => e.correlation_id)).size).toBe(1);
    expect(JSON.stringify(events)).not.toMatch(/cus_ana123|expand|x=1/);
  });

  it("adds no step for a call a browser made (the browser module reports it), only its outside calls", async () => {
    const { withEzlogs } = await import("../src/index");
    const handler = withEzlogs(async () => {
      await fetch("https://api.stripe.com/v1/refunds", { method: "POST" });
      return new Response("ok");
    });
    await handler(new Request("https://abc.supabase.co/functions/v1/refund", { method: "POST", headers: { origin: "https://shop.example.com" } }));
    await Promise.all(waited);
    expect(eventsOf(reports()[0]!).map((e) => e.source_type)).toEqual(["outbound_call"]);
  });

  it("a webhook that throws: its step failed with the error's class and a masked message, and the error still reaches the app", async () => {
    const { withEzlogs } = await import("../src/index");
    const handler = withEzlogs(async () => {
      throw new RangeError('No customer "Ana Pop" for ana@example.com, card 4242 4242 4242 4242\n  at line 2');
    });
    await expect(handler(webhook())).rejects.toThrow(RangeError);
    await Promise.all(waited);
    const [step] = eventsOf(reports()[0]!);
    expect(step!.outcome).toBe("failure");
    expect(step!.source_data.status_code).toBe(500);
    expect(step!.error_message).toBe("RangeError: No customer … for [FILTERED], card [FILTERED]");
  });

  it("sends nothing and notes nothing without the server key (or with another kind of key)", async () => {
    for (const key of [undefined, "ezldb_abcdefghijklmnopqrstuv", "ezlpub_abcdefghijklmnopqrstuv"]) {
      vi.resetModules();
      delete (globalThis as Record<symbol, unknown>)[PATCHED];
      if (key) process.env.EZLOGS_SERVER_KEY = key;
      else delete process.env.EZLOGS_SERVER_KEY;
      const { withEzlogs } = await import("../src/index");
      await withEzlogs(async () => {
        await fetch("https://api.stripe.com/v1/charges", { method: "POST" });
        return new Response("ok");
      })(webhook());
    }
    expect(reports()).toHaveLength(0);
    expect(waited).toHaveLength(0);
  });

  it("never fails the app when sending fails", async () => {
    const { withEzlogs } = await import("../src/index");
    globalThis.fetch = (async () => { throw new Error("down"); }) as typeof fetch;
    const response = await withEzlogs(async () => new Response("fine"))(webhook());
    expect(await response.text()).toBe("fine");
  });

  it("keeps concurrent requests' calls and ids apart, caps a request at 50 calls, and rethrows the very same error", async () => {
    const boom = new TypeError("down");
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      sent.push({ url, init });
      if (url.includes("broken")) throw boom;
      await new Promise((r) => setTimeout(r, url.includes("slow") ? 20 : 1));
      return new Response("ok");
    }) as typeof fetch;
    const { withEzlogs: fresh } = await import("../src/index"); // installed over this test's fetch
    const one = fresh(async () => {
      await fetch("https://api.slow-one.com/v1/charges", { method: "POST" });
      await expect(fetch("https://broken.example-two.com/x")).rejects.toBe(boom);
      return new Response("1");
    });
    const two = fresh(async () => {
      for (let i = 0; i < 60; i++) await fetch("https://api.fast-two.com/v1/events");
      return new Response("2");
    });
    await Promise.all([one(webhook()), two(webhook())]);
    await Promise.all(waited);
    const [a, b] = reports().map(eventsOf).sort((x, y) => x.length - y.length);
    expect(a!.filter((e) => e.source_type === "outbound_call").map((e) => e.source_data.host)).toEqual(["slow-one.com", "example-two.com"]);
    expect(b!.filter((e) => e.source_type === "outbound_call")).toHaveLength(50);
    expect(b!.every((e) => e.source_data.host !== "slow-one.com" || e.source_type !== "outbound_call")).toBe(true);
    expect(new Set(a!.map((e) => e.correlation_id)).size).toBe(1);
    expect(a![0]!.correlation_id).not.toBe(b![0]!.correlation_id);
  });

  it("gives another server's call (a click id, no Origin) its own step, and leaves telemetry and own stores out", async () => {
    process.env.UPSTASH_REDIS_REST_URL = "https://eu1-cache.upstash.io";
    const { withEzlogs } = await import("../src/index");
    const handler = withEzlogs(async () => {
      await fetch("https://o123.ingest.sentry.io/api/4507/envelope/", { method: "POST" });
      await fetch("https://eu1-cache.upstash.io/get/x");
      await fetch("https://api.resend.com/emails", { method: "POST" });
      return new Response("ok");
    });
    await handler(new Request("https://abc.supabase.co/functions/v1/charge", { method: "POST", headers: { "x-correlation-id": `ezl_${Date.now()}_0a1b2c3d` } }));
    await Promise.all(waited);
    delete process.env.UPSTASH_REDIS_REST_URL;
    const events = eventsOf(reports()[0]!);
    expect(events.map((e) => [e.source_type, e.source_data.action ?? e.source_data.host])).toEqual([["http_request", "charge"], ["outbound_call", "resend.com"]]);
  });

  it("names a step only from an Edge Function's own URL, never from a path that looks like an id or a token", async () => {
    const { functionName } = await import("../src/report");
    const named = (url: string) => functionName(new Request(url));
    expect(named("https://x.supabase.co/functions/v1/send-invoice")).toBe("send-invoice");
    expect(named("https://x.supabase.co/functions/v1/9f8e7d6c5b4a39281706f5e4d3c2b1a0")).toBeUndefined();
    expect(named("https://x.supabase.co/functions/v1/hook-12345")).toBeUndefined();
    expect(named("http://localhost:8000/send-invoice")).toBe("send-invoice"); // inside Supabase's runtime (EdgeRuntime set)
    delete (globalThis as Record<string, unknown>).EdgeRuntime;
    expect(named("http://localhost:8000/send-invoice")).toBeUndefined(); // a whole server: the path may be anything
  });

  it("masks what a message may carry, keeps its words", () => {
    expect(scrub("Insert failed: duplicate key value violates unique constraint \"orders_pkey\"")).toBe("Insert failed: duplicate key value violates unique constraint …");
    expect(scrub("token sk_live_51HxAbCdEfGhIjKlMn0123 rejected at https://api.x.com/v1/users/77?k=1")).toBe("token [FILTERED] rejected at https://api.x.com/…");
    expect(scrub("call +40 721 234 567 now")).toBe("call +[FILTERED] now");
    expect(pathPattern("/v1/customers/cus_9x/orders")).toBe("/v1/customers/:id/orders");
    expect(scrub("fetch failed https://admin:p!ss#w0rd@api.x.com/v1")).toBe("fetch failed https://api.x.com/…");
    expect(scrub("cannot reach postgres://app_user:Sup3r!pw@db.x.com:5432/prod")).toBe("cannot reach postgres://db.x.com:5432/…");
  });
});

describe("outside call paths: the same rule as the server and both agents", () => {
  it("reads every shared path vector the same way (test/fixtures/outbound_path_patterns.json)", async () => {
    const { readFileSync } = await import("node:fs");
    const table = JSON.parse(readFileSync(new URL("./fixtures/outbound_path_patterns.json", import.meta.url), "utf8")) as {
      vectors: Array<[string, string]>;
    };
    expect(table.vectors.length).toBeGreaterThan(10);
    for (const [path, expected] of table.vectors) expect([path, pathPattern(path)]).toEqual([path, expected]);
  });
});
