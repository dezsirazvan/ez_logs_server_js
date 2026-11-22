import { describe, expect, it, vi } from "vitest";
import { clickIdOf, currentClickId, ezlogsFetch, runWithClick, withEzlogs } from "../src/index";

const NOW = 1_763_700_000_000;
const fresh = `ezl_${NOW - 1_000}_0a1b2c3d`;
const req = (headers: Record<string, string> = {}, method = "POST") =>
  new Request("https://app.example.com/_serverFn/abc", { method, headers });

describe("@ezlogs/server", () => {
  it("takes the browser's click id only in EZLogs' format and fresh; otherwise starts one", () => {
    expect(clickIdOf(new Headers({ "x-correlation-id": fresh }), NOW)).toBe(fresh);
    for (const sent of [`ezl_${NOW - 2 * 3_600_000}_0a1b2c3d`, `ezl_${NOW + 600_000}_0a1b2c3d`, "abc", `ezl_${NOW}_ZZZZZZZZ`, ""]) {
      const id = clickIdOf(new Headers({ "x-correlation-id": sent }), NOW);
      expect(id).not.toBe(sent);
      expect(id).toMatch(/^ezl_\d{13}_[0-9a-f]{8}$/);
    }
  });

  it("adds the click's id to the Supabase calls made inside the request, and only there", async () => {
    const base = vi.fn(async (_i: RequestInfo | URL, _init?: RequestInit) => new Response("ok"));
    const f = ezlogsFetch(base as unknown as typeof fetch);
    await f("https://abc.supabase.co/rest/v1/tasks", { headers: { apikey: "k" } });
    expect(new Headers(base.mock.calls[0]![1]?.headers).get("x-correlation-id")).toBeNull();
    await runWithClick(req({ "x-correlation-id": clickIdOf(new Headers({ "x-correlation-id": `ezl_${Date.now()}_0a1b2c3d` })) }), async () => {
      await f("https://abc.supabase.co/rest/v1/tasks", { method: "PATCH", headers: { apikey: "k", "x-correlation-id": "kept" } });
      await f("https://abc.supabase.co/rest/v1/tasks", { method: "PATCH", headers: [["apikey", "k"]] });
    });
    const second = new Headers(base.mock.calls[1]![1]?.headers);
    expect(second.get("x-correlation-id")).toBe("kept"); // never replaced
    const third = new Headers(base.mock.calls[2]![1]?.headers);
    expect(third.get("x-correlation-id")).toMatch(/^ezl_\d{13}_0a1b2c3d$/);
    expect(third.get("apikey")).toBe("k");
    expect(base.mock.calls[2]![1]?.method).toBe("PATCH");
  });

  it("keeps concurrent requests apart: each request's calls carry its own click", async () => {
    const seen: Array<[string, string | null]> = [];
    const f = ezlogsFetch((async (_i: RequestInfo | URL, init?: RequestInit) => {
      seen.push([String(new Headers(init?.headers).get("x-who")), new Headers(init?.headers).get("x-correlation-id")]);
      return new Response("ok");
    }) as typeof fetch);
    const one = `ezl_${Date.now()}_11111111`;
    const two = `ezl_${Date.now()}_22222222`;
    const work = (who: string, id: string, delays: number[]) => runWithClick(req({ "x-correlation-id": id }), async () => {
      for (const d of delays) {
        await new Promise((r) => setTimeout(r, d));
        await f("https://abc.supabase.co/rest/v1/x", { headers: { "x-who": who } });
      }
    });
    await Promise.all([work("one", one, [5, 1, 7, 2]), work("two", two, [1, 6, 2, 5])]);
    expect(seen).toHaveLength(8);
    for (const [who, id] of seen) expect(id).toBe(who === "one" ? one : two);
    expect(currentClickId()).toBeUndefined();
  });

  it("gives no click id to calls a timer makes long after its request ended", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    try {
      const base = vi.fn(async (_i: RequestInfo | URL, _init?: RequestInit) => new Response("ok"));
      const f = ezlogsFetch(base as unknown as typeof fetch);
      await runWithClick(req(), async () => {
        await f("https://abc.supabase.co/rest/v1/x", {});
        vi.setSystemTime(Date.now() + 6 * 60 * 1000); // still inside the request's context, 6 minutes on
        await f("https://abc.supabase.co/rest/v1/x", {});
      });
      expect(new Headers(base.mock.calls[0]![1]?.headers).get("x-correlation-id")).toMatch(/^ezl_/);
      expect(new Headers(base.mock.calls[1]![1]?.headers).get("x-correlation-id")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never breaks a call: an odd init is passed on as it was", async () => {
    const base = vi.fn(async () => new Response("ok"));
    const f = ezlogsFetch(base as unknown as typeof fetch);
    const odd = { headers: 42 } as unknown as RequestInit;
    await runWithClick(req(), () => f("https://abc.supabase.co/rest/v1/x", odd));
    expect(base).toHaveBeenCalledWith("https://abc.supabase.co/rest/v1/x", odd);
  });

  describe("withEzlogs (Edge Functions)", () => {
    const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };

    it("runs the handler as part of the click and marks its answer, keeping status and body", async () => {
      let inside: string | undefined;
      const handler = withEzlogs(async () => {
        inside = currentClickId();
        return new Response("made", { status: 201, headers: cors });
      });
      const id = `ezl_${Date.now()}_0a1b2c3d`;
      const res = await handler(req({ "x-correlation-id": id }));
      expect(inside).toBe(id);
      expect(res.status).toBe(201);
      expect(await res.text()).toBe("made");
      expect(res.headers.get("x-ezlogs")).toBe("1");
      expect(res.headers.get("x-ezlogs-correlation")).toBe(id);
      expect(res.headers.get("access-control-expose-headers")).toBe("x-ezlogs, x-ezlogs-correlation");
    });

    it("never changes what the function's CORS lets a browser send, and exposes nothing without its CORS", async () => {
      const res = await withEzlogs(async () => new Response("ok", { headers: cors }))(req({}, "OPTIONS"));
      expect(res.headers.get("access-control-allow-headers")).toBe(cors["Access-Control-Allow-Headers"]);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      const plain = await withEzlogs(async () => new Response("ok"))(req());
      expect(plain.headers.get("access-control-expose-headers")).toBeNull();
      expect(plain.headers.get("x-ezlogs-correlation")).toMatch(/^ezl_\d{13}_[0-9a-f]{8}$/); // its own id, started here
    });

    it("lets the handler's own errors through unchanged", async () => {
      const handler = withEzlogs(async () => { throw new Error("the function's own error"); });
      await expect(handler(req())).rejects.toThrow("the function's own error");
    });
  });

  it("marks an Edge Function's own Response in place, and rebuilds only one whose headers are fixed", async () => {
    const own = new Response("hello", { headers: { "content-type": "text/plain", "content-length": "5" } });
    const sameOne = await withEzlogs(async () => own)(req());
    expect(sameOne).toBe(own); // the same object: body and length untouched
    expect(sameOne.headers.get("x-ezlogs")).toBe("1");

    // One shared bodyless Response (a cached 204) is copied per request: never another request's id.
    const shared = new Response(null, { status: 204 });
    const a = await withEzlogs(async () => shared)(req({ "x-correlation-id": `ezl_${Date.now()}_0a1b2c3d` }));
    const b = await withEzlogs(async () => shared)(req({ "x-correlation-id": `ezl_${Date.now()}_0e0e0e0e` }));
    expect(a).not.toBe(shared);
    expect(a.headers.get("x-ezlogs-correlation")).not.toBe(b.headers.get("x-ezlogs-correlation"));
    expect(shared.headers.get("x-ezlogs")).toBeNull();

    const fixed = Response.redirect("https://app.example.com/next", 302);
    const marked = await withEzlogs(async () => fixed)(req());
    expect(marked.status).toBe(302);
    expect(marked.headers.get("location")).toBe("https://app.example.com/next");
    expect(marked.headers.get("x-ezlogs")).toBe("1");
  });
});
