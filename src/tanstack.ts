/**
 * TanStack Start (Lovable's template): one request middleware for every server function.
 *
 *   // src/start.ts (a new file keeps TanStack's default CSRF protection for server functions)
 *   import { createCsrfMiddleware, createStart } from "@tanstack/react-start";
 *   import { ezlogsMiddleware } from "@ezlogs/server/tanstack";
 *   export const startInstance = createStart(() => ({
 *     requestMiddleware: [ezlogsMiddleware, createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" })],
 *   }));
 *
 * A call to a server function (`/_serverFn/…`) runs as part of the click that made it, and answers
 * with `x-ezlogs: 1`. Any other request (pages, server routes) passes through untouched.
 */
import { createMiddleware } from "@tanstack/react-start";
import { setResponseHeader } from "@tanstack/react-start/server";
import { currentClickId, currentRequestStore, report, runWithClick } from "./index.js";

const SERVER_FUNCTION = /^\/_serverFn\//;

export const ezlogsMiddleware = createMiddleware().server(({ request, next }) => {
  let serverFunction = false;
  try {
    serverFunction = SERVER_FUNCTION.test(new URL(request.url).pathname);
  } catch {
    serverFunction = false;
  }
  if (!serverFunction) return next();
  const started = Date.now();
  return runWithClick(request, async () => {
    const id = currentClickId();
    const store = currentRequestStore();
    try {
      setResponseHeader("x-ezlogs", "1");
      if (id) setResponseHeader("x-ezlogs-correlation", id);
    } catch {
      // no response to mark: the browser just won't name the person for this call
    }
    let result: { response?: Response } | undefined;
    try {
      result = (await next()) as { response?: Response } | undefined;
    } catch (error) {
      report(request, store, started, { status: 500, error }, false);
      throw error;
    }
    // Its outside calls only: a server function is called by the browser, which reports the step.
    report(request, store, started, { status: result?.response?.status ?? 200 }, false);
    // Also on the response itself, whichever way this TanStack version builds it.
    try {
      result?.response?.headers.set("x-ezlogs", "1");
      if (id) result?.response?.headers.set("x-ezlogs-correlation", id);
    } catch {
      // an immutable response: the headers set above still apply
    }
    return result;
  });
});
