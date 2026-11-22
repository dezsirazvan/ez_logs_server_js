import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A fresh module per test: the stamping is installed once per process (a flag on globalThis).
const PATCHED = Symbol.for("ezlogs.server.fetch");
const click = () => `ezl_${Date.now()}_0a1b2c3d`;
const req = (id: string) => new Request("https://app.example.com/_serverFn/abc", { method: "POST", headers: { "x-correlation-id": id } });

describe("stamping the project's own Supabase calls (no client edit needed)", () => {
  let seen: Array<{ url: string; header: string | null; method?: string }>;
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    vi.resetModules();
    delete (globalThis as Record<symbol, unknown>)[PATCHED];
    seen = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      seen.push({ url, header: headers.get("x-correlation-id"), method: init?.method ?? (input instanceof Request ? input.method : undefined) });
      return new Response("ok");
    }) as typeof fetch;
    process.env.SUPABASE_URL = "https://abc.supabase.co";
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    delete (globalThis as Record<symbol, unknown>)[PATCHED];
    delete process.env.SUPABASE_URL;
  });

  it("adds the click's id only to calls to SUPABASE_URL, only inside a request, never twice", async () => {
    const { runWithClick } = await import("../src/index");
    const id = click();
    await fetch("https://abc.supabase.co/rest/v1/tasks"); // before any request: untouched
    await runWithClick(req(id), async () => {
      await fetch("https://abc.supabase.co/rest/v1/tasks?id=eq.1", { method: "PATCH", headers: { apikey: "k" } });
      await fetch("https://api.stripe.com/v1/charges", { method: "POST" });
      await fetch("https://abc.supabase.co/rest/v1/tasks", { headers: { "x-correlation-id": "kept" } });
      await fetch(new Request("https://abc.supabase.co/auth/v1/user", { method: "GET" }));
    });
    await fetch("https://abc.supabase.co/rest/v1/tasks"); // after: untouched
    expect(seen.map((s) => s.header)).toEqual([null, id, null, "kept", id, null]);
    expect(seen[1]!.method).toBe("PATCH");
    expect(seen[4]!.method).toBe("GET"); // a Request keeps its method

    const again = await import("../src/index"); // a second copy of the module: still one wrapper
    await again.runWithClick(req(id), async () => { await fetch("https://abc.supabase.co/rest/v1/x"); });
    expect(seen.at(-1)!.header).toBe(id);
  });

  it("installs one wrapper even with two copies of the module, and calls the app's fetch exactly once", async () => {
    const a = await import("../src/index");
    await a.runWithClick(req(click()), async () => {});
    const installed = globalThis.fetch;
    vi.resetModules();
    const b = await import("../src/index");
    await b.runWithClick(req(click()), async () => {});
    expect(globalThis.fetch).toBe(installed); // not wrapped twice

    // A fetch below that throws synchronously: the app's call is made once, the error is the app's.
    let calls = 0;
    const throwing = (() => { calls += 1; throw new TypeError("boom"); }) as unknown as typeof fetch;
    delete (globalThis as Record<symbol, unknown>)[PATCHED];
    globalThis.fetch = throwing;
    vi.resetModules();
    const c = await import("../src/index");
    await c.runWithClick(req(click()), async () => {
      expect(() => fetch("https://abc.supabase.co/rest/v1/tasks", { method: "POST" })).toThrow("boom");
    });
    expect(calls).toBe(1);
  });

  it("keeps the body, the method and every header form, and stops with the request (no id for a later timer)", async () => {
    const bodies: string[] = [];
    const base = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input as RequestInfo, init);
      bodies.push(await r.text());
      return base(input, init);
    }) as typeof fetch;
    const { runWithClick } = await import("../src/index");
    const id = click();
    let later: Promise<unknown> | undefined;
    await runWithClick(req(id), async () => {
      await fetch(new Request("https://abc.supabase.co/rest/v1/tasks", { method: "POST", body: JSON.stringify({ a: 1 }) }));
      await fetch("https://abc.supabase.co/rest/v1/tasks", { method: "PATCH", body: "x=1", headers: new Headers({ apikey: "k" }) });
      await fetch("https://abc.supabase.co/rest/v1/tasks", { method: "PUT", headers: [["apikey", "k"]] });
      later = new Promise((resolve) => setTimeout(() => resolve(fetch("https://abc.supabase.co/auth/v1/token")), 20));
    });
    await later;
    expect(bodies.slice(0, 2)).toEqual(['{"a":1}', "x=1"]);
    expect(seen.slice(0, 3).map((s) => [s.method, s.header])).toEqual([["POST", id], ["PATCH", id], ["PUT", id]]);
    expect(seen.at(-1)!.header).toBeNull(); // the request had ended: a timer it started gets no id
  });

  it("never runs a lazy thenable twice, and keeps an unhandled rejection unhandled", async () => {
    const { runWithClick } = await import("../src/index");
    let runs = 0;
    const builder = { then(ok: (v: string) => void) { runs += 1; ok("row"); } }; // runs its request on then
    const value = await runWithClick(req(click()), () => builder);
    expect(value).toBe("row");
    expect(runs).toBe(1);

    const seenRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => seenRejections.push(reason);
    process.on("unhandledRejection", onUnhandled);
    void runWithClick(req(click()), async () => { throw new Error("boom"); }); // the app discards it
    await new Promise((r) => setTimeout(r, 20));
    process.off("unhandledRejection", onUnhandled);
    expect(seenRejections.map((e) => (e as Error).message)).toEqual(["boom"]);
  });

  it("passes a Request given as the options through untouched: method and body kept", async () => {
    const { runWithClick } = await import("../src/index");
    const id = click();
    let got: { method: string; body: string; header: string | null } | undefined;
    const base = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input as RequestInfo, init);
      got = { method: r.method, body: await r.text(), header: r.headers.get("x-correlation-id") };
      return base(input, init);
    }) as typeof fetch;
    delete (globalThis as Record<symbol, unknown>)[PATCHED];
    vi.resetModules();
    const fresh = await import("../src/index");
    const forwarded = new Request("https://app.example.com/x", { method: "POST", body: '{"title":"x"}' });
    await fresh.runWithClick(req(id), async () => {
      await fetch("https://abc.supabase.co/rest/v1/tasks", forwarded as unknown as RequestInit);
    });
    expect(got).toEqual({ method: "POST", body: '{"title":"x"}', header: null });
    expect(runWithClick).toBeTypeOf("function");
  });

  it("does nothing without SUPABASE_URL, and never breaks a call", async () => {
    delete process.env.SUPABASE_URL;
    const before = globalThis.fetch;
    const { runWithClick } = await import("../src/index");
    await runWithClick(req(click()), async () => { await fetch("https://abc.supabase.co/rest/v1/tasks"); });
    expect(globalThis.fetch).toBe(before);
    expect(seen[0]!.header).toBeNull();

    process.env.SUPABASE_URL = "https://abc.supabase.co";
    const { runWithClick: run2 } = await import("../src/index");
    await run2(req(click()), async () => { await fetch("not a url at all"); }); // odd input: passed on as it was
    expect(seen.at(-1)!.url).toBe("not a url at all");
  });
});
