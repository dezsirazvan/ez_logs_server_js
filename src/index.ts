/**
 * @ezlogs/server: joins the work your app's server code does to the click that asked for it, so
 * EZLogs reads "Ana archived 3 tasks" instead of "App server updated 3 tasks".
 *
 * What it does, per request to your server code (a TanStack Start server function, or a Supabase
 * Edge Function):
 * - reads the click's id that @ezlogs/browser put on the request (`x-correlation-id`, EZLogs' own
 *   format only, at most an hour old), or starts one for the request;
 * - adds it to the calls your server makes to your own Supabase project (SUPABASE_URL), so the
 *   database rows that request writes join that click. No client needs changing: Lovable generates
 *   and rewrites its Supabase client files, so the request's work is stamped where every
 *   supabase-js client sends from (the global fetch, which supabase-js looks up on each call), and
 *   only for that one origin, only inside a request. A client of another URL can still pass
 *   `global: { fetch: ezlogsFetch() }`;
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

type Store = { id: string; started: number; ended?: boolean };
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
  return store && !store.ended && Date.now() - store.started <= REQUEST_MAX_MS ? store.id : undefined;
}

const PATCHED = Symbol.for("ezlogs.server.fetch");

// The project's own Supabase: the URL Lovable Cloud and Supabase Edge Functions give the server.
function supabaseOrigin(): string | undefined {
  try {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
    const deno = (globalThis as { Deno?: { env?: { get(k: string): string | undefined } } }).Deno?.env;
    const url = env.SUPABASE_URL || deno?.get("SUPABASE_URL");
    return url ? new URL(url).origin : undefined;
  } catch {
    return undefined;
  }
}

// Only a plain options object can be copied with its headers changed: a Request passed as init
// (`fetch(url, request)`, how an Edge Function forwards one) keeps its method and body only as
// itself, so such a call is passed on untouched (no click id, never a changed call).
function plainInit(init: unknown): init is RequestInit | undefined {
  if (init == null) return true;
  if (typeof init !== "object") return false;
  const proto = Object.getPrototypeOf(init);
  return proto === Object.prototype || proto === null;
}

function urlOf(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

/**
 * Once per process: inside a request, a call to the project's own Supabase carries the click's id
 * (unless it already has one). Every other call, and every call outside a request, is passed on
 * untouched; if anything in here fails, the call goes out exactly as the app made it.
 */
export function stampSupabaseCalls(): void {
  try {
    const glob = globalThis as unknown as { [PATCHED]?: boolean; fetch?: Fetch };
    if (glob[PATCHED] || typeof glob.fetch !== "function") return;
    const origin = supabaseOrigin();
    if (!origin) return;
    const original = glob.fetch;
    const stamped = function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      let args: [RequestInfo | URL, RequestInit | undefined] = [input, init];
      try {
        const id = currentClickId();
        if (id && plainInit(init) && new URL(urlOf(input)).origin === origin) {
          const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
          if (!headers.has(HEADER)) {
            headers.set(HEADER, id);
            args = [input, { ...init, headers }];
          }
        }
      } catch {
        args = [input, init]; // passed on as the app made it
      }
      // Called exactly once, outside the try: a fetch below that throws is never retried by us.
      return Reflect.apply(original, globalThis, args);
    } as Fetch;
    glob.fetch = stamped;
    glob[PATCHED] = true;
  } catch {
    // no stamping: the app's calls are exactly as without this package
  }
}

/** Runs `fn` as part of the request's click: the Supabase calls it makes carry it. */
export function runWithClick<T>(request: Request, fn: () => T): T {
  stampSupabaseCalls();
  let id: string;
  try {
    id = clickIdOf(request.headers);
  } catch {
    return fn();
  }
  // The click ends with the request: a timer or interval it started (a client's token refresh)
  // gets no id after that, never a wrong one.
  const store: Store = { id, started: Date.now() };
  let result: T;
  try {
    result = storage.run(store, fn);
  } catch (error) {
    store.ended = true;
    throw error;
  }
  // Only a real Promise is followed (finally settles exactly as it does, an unhandled rejection
  // included). Any other value is left alone: a lazy thenable (a query builder) runs on `.then`, so
  // touching it would run it twice; its click then simply stays open to the 5-minute guard.
  if (result instanceof Promise) {
    return result.finally(() => { store.ended = true; }) as T;
  }
  if (!(result && typeof (result as { then?: unknown }).then === "function")) store.ended = true;
  return result;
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
      if (id && plainInit(init)) {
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
function mark(headers: Headers, id: string | undefined): void {
  headers.set("x-ezlogs", "1");
  if (id) headers.set("x-ezlogs-correlation", id);
  const exposed = headers.get("access-control-expose-headers") ?? "";
  if (headers.has("access-control-allow-origin") && !/(^|,)\s*x-ezlogs-correlation\s*(,|$)/i.test(exposed)) {
    headers.set("access-control-expose-headers", exposed ? `${exposed}, x-ezlogs, x-ezlogs-correlation` : "x-ezlogs, x-ezlogs-correlation");
  }
}

// The function's own Response, marked in place: its body, length and runtime details stay as they
// are. A bodyless one is rebuilt instead (an app may return one shared 204 to every request: marking
// it in place would give one request another's click id), as is one whose headers can't change.
function marked(response: Response, id: string | undefined): Response {
  try {
    if (response.body === null) throw new Error("bodyless: rebuilt per request");
    mark(response.headers, id);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    mark(headers, id);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
}

function newClickId(now: number): string {
  const bytes = new Uint8Array(4);
  globalThis.crypto.getRandomValues(bytes);
  return `ezl_${now}_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}
