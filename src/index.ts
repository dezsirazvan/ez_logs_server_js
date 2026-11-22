/**
 * @ezlogs/server: joins the work your app's server code does to the click that asked for it, so
 * EZLogs reads "Ana archived 3 tasks" instead of "App server updated 3 tasks".
 *
 * What it does, per request to your server code (a TanStack Start server function, or a Supabase
 * Edge Function):
 * - reads the click's id that @ezlogs/browser put on the request (`x-correlation-id`, EZLogs' own
 *   format only, at most an hour old), or starts one for the request;
 * - adds it to the calls your server makes to your Supabase project through a client created with
 *   `global: { fetch: ezlogsFetch() }`, so the database rows that request writes join that click;
 * - answers with `x-ezlogs: 1` and the id it used (`x-ezlogs-correlation`), so the browser module
 *   can say which click that work belongs to without sending any header the server might refuse.
 *
 * What it never does: it sends nothing to EZLogs, reads no body, keeps nothing, and never changes
 * what your code receives or returns, apart from that one response header (and, for an Edge
 * Function, the same two headers exposed to the browser). If anything in it fails, your code runs
 * exactly as without it.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const HEADER = "x-correlation-id";
const CLICK = /^ezl_(\d{13})_[0-9a-f]{8}$/;
const MAX_AGE_MS = 60 * 60 * 1000;
const MAX_AHEAD_MS = 5 * 60 * 1000;
const STORE = Symbol.for("ezlogs.server.store");
// A timer or queue first started inside a request keeps that request's context: past this, its
// calls are no longer that request's, and get no click id.
const REQUEST_MAX_MS = 5 * 60 * 1000;

type Store = { id: string; started: number };
type Fetch = typeof fetch;

// One store per process, even if two copies of this module are bundled.
const g = globalThis as { [STORE]?: AsyncLocalStorage<Store> };
const storage: AsyncLocalStorage<Store> = (g[STORE] ??= new AsyncLocalStorage<Store>());

/** The click's id for a request: the browser's, when it is EZLogs' own and fresh; else a new one. */
export function clickIdOf(headers: Headers | undefined, now = Date.now()): string {
  try {
    const sent = headers?.get(HEADER)?.trim() ?? "";
    const at = Number(CLICK.exec(sent)?.[1]);
    if (at && at > now - MAX_AGE_MS && at < now + MAX_AHEAD_MS) return sent;
  } catch {
    // a new id below
  }
  return newClickId(now);
}

/** The current request's click id, if code runs inside one (and the request is recent). */
export function currentClickId(): string | undefined {
  const store = storage.getStore();
  return store && Date.now() - store.started <= REQUEST_MAX_MS ? store.id : undefined;
}

/** Runs `fn` as part of the request's click: the Supabase calls it makes through ezlogsFetch carry it. */
export function runWithClick<T>(request: Request, fn: () => T): T {
  let id: string;
  try {
    id = clickIdOf(request.headers);
  } catch {
    return fn();
  }
  return storage.run({ id, started: Date.now() }, fn);
}

/**
 * A fetch for your Supabase client: `createClient(url, key, { global: { fetch: ezlogsFetch() } })`.
 * Pass the fetch the client used before, if it had one: `ezlogsFetch(createSupabaseFetch(key))`.
 * Inside a request it adds the click's id (unless the call already has one); otherwise it is
 * exactly that fetch.
 */
export function ezlogsFetch(base?: Fetch): Fetch {
  return function ezlogsFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const target: Fetch = base ?? globalThis.fetch;
    let args: [RequestInfo | URL, RequestInit | undefined] = [input, init];
    try {
      const id = currentClickId();
      if (id) {
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        if (!headers.has(HEADER)) {
          headers.set(HEADER, id);
          args = [input, { ...init, headers }];
        }
      }
    } catch {
      args = [input, init];
    }
    return target(...args);
  } as Fetch;
}

/**
 * For a Supabase Edge Function: `Deno.serve(withEzlogs(async (req) => { ... }))`. The handler runs
 * with its own click id (the browser never sends an Edge Function a header its CORS might refuse);
 * its answer carries `x-ezlogs: 1` and that id, which the browser module reports with the click.
 */
export function withEzlogs<A extends unknown[]>(
  handler: (request: Request, ...rest: A) => Response | Promise<Response>
): (request: Request, ...rest: A) => Promise<Response> {
  return async (request: Request, ...rest: A) => {
    let id: string | undefined;
    const response = await runWithClick(request, () => {
      id = currentClickId();
      return handler(request, ...rest);
    });
    try {
      return marked(response, id);
    } catch {
      return response;
    }
  };
}

// The answer marked `x-ezlogs: 1` with the click id its work used, readable by the browser when the
// function answers CORS (only then: it already allows that origin). The function's CORS rules for
// what the browser may send are never changed: the browser sends it nothing new.
function marked(response: Response, id: string | undefined): Response {
  const headers = new Headers(response.headers);
  headers.set("x-ezlogs", "1");
  if (id) headers.set("x-ezlogs-correlation", id);
  const exposed = headers.get("access-control-expose-headers") ?? "";
  if (headers.has("access-control-allow-origin") && !/(^|,)\s*x-ezlogs-correlation\s*(,|$)/i.test(exposed)) {
    headers.set("access-control-expose-headers", exposed ? `${exposed}, x-ezlogs, x-ezlogs-correlation` : "x-ezlogs, x-ezlogs-correlation");
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function newClickId(now: number): string {
  const bytes = new Uint8Array(4);
  globalThis.crypto.getRandomValues(bytes);
  return `ezl_${now}_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}
