import { describe, expect, it, vi } from "vitest";

const headers: Array<[string, string]> = [];
vi.mock("@tanstack/react-start", () => ({ createMiddleware: () => ({ server: (fn: unknown) => fn }) }));
vi.mock("@tanstack/react-start/server", () => ({ setResponseHeader: (n: string, v: string) => headers.push([n, v]) }));

describe("@ezlogs/server/tanstack", () => {
  it("runs a server function call as part of its click and marks the answer; other requests pass through", async () => {
    const { ezlogsMiddleware } = await import("../src/tanstack");
    const { currentClickId } = await import("../src/index");
    const mw = ezlogsMiddleware as unknown as (ctx: { request: Request; next: () => unknown }) => unknown;
    const id = `ezl_${Date.now()}_0a1b2c3d`;
    let inside: string | undefined;
    await mw({ request: new Request("https://app.example.com/_serverFn/abc", { headers: { "x-correlation-id": id } }),
               next: async () => { await new Promise((r) => setTimeout(r, 1)); inside = currentClickId(); return "result"; } });
    expect(inside).toBe(id);
    expect(headers).toEqual([["x-ezlogs", "1"], ["x-ezlogs-correlation", id]]);

    const marked = (await mw({ request: new Request("https://app.example.com/_serverFn/abc", { headers: { "x-correlation-id": id } }),
                               next: async () => ({ response: new Response("ok") }) })) as { response: Response };
    expect(marked.response.headers.get("x-ezlogs")).toBe("1");
    expect(marked.response.headers.get("x-ezlogs-correlation")).toBe(id);
    headers.length = 2;

    let page: string | undefined = "unset";
    const result = await mw({ request: new Request("https://app.example.com/tasks"), next: async () => { page = currentClickId(); return "page"; } });
    expect(result).toBe("page");
    expect(page).toBeUndefined();
    expect(headers).toHaveLength(2);
  });
});
