/**
 * What the server code did, sent to EZLogs only when the app gave this module its server key
 * (`EZLOGS_SERVER_KEY`, the send-only `ezlsrv_` key on the app's Install tab). Without it nothing is
 * sent (0.2's behaviour).
 *
 * Events are the byte-identical wire format the Next.js agent sends to `/api/events`:
 * - each call the request made to another service (`outbound_call`): the host's registrable domain,
 *   the method, the path as a pattern (no ids, no names, never a query string), the status, the time
 *   it took, and the error's class name when the call never got an answer. Never a body or a header;
 * - for a request no browser made (a webhook, a schedule, another server): the function's own step
 *   (`http_request`), with its status and, on a throw or an error status, the error's class and its
 *   message with secrets, emails, tokens, card numbers and quoted values masked. A request a browser
 *   made is reported by @ezlogs/browser: one call is never two steps.
 *
 * Sent once per request, after the answer (the platform's waitUntil), 2 seconds at most, never retried;
 * any failure is dropped silently. The path rules are identical to the Next.js agent's and the server's.
 */

const MAX_CALLS = 50;
const MAX_SEGMENTS = 8;
const SEND_TIMEOUT_MS = 2_000;
const DEFAULT_SERVER = "https://app.ezlogs.io";

// Identical to ezlogs-nextjs (src/http/outbound-capture.ts) and the server's lists.
const COLLECTIONS = new Set([
  "accounts", "activities", "addresses", "agents", "alerts", "apps", "assets", "assistants",
  "attachments", "audiences", "balances", "batches", "bookings", "calendars", "calls",
  "campaigns", "cards", "carts", "categories", "channels", "charges", "chats", "checkouts",
  "comments", "companies", "completions", "contacts", "conversations", "coupons", "credits",
  "customers", "deals", "deployments", "devices", "discounts", "disputes", "documents", "domains",
  "emails", "embeddings", "events", "files", "forms", "groups", "images", "invoices", "issues",
  "items", "jobs", "leads", "links", "lists", "locations", "logs", "meetings", "members",
  "messages", "metrics", "models", "notes", "notifications", "orders", "organizations", "pages",
  "payment_intents", "payment_methods", "payments", "payouts", "people", "plans", "posts", "prices", "products", "profiles", "projects",
  "prompts", "queries", "records", "refunds", "reports", "requests", "responses", "reviews",
  "rooms", "runs", "sessions", "shipments", "sites", "sources", "spaces", "subscribers",
  "subscriptions", "tasks", "teams", "templates", "threads", "tickets", "tokens", "transactions",
  "transcriptions", "transfers", "translations", "uploads", "users", "videos", "webhooks",
  "workspaces",
]);
const API_VERBS = new Set([
  "approve", "archive", "authorize", "cancel", "capture", "complete", "confirm", "create", "delete", "download",
  "exchange", "export", "finalize", "get", "import", "invalidate", "list", "lookup", "pay", "refresh",
  "refund", "reject", "remove", "resend", "restore", "retrieve", "reverse", "search", "send", "start",
  "stop", "sync", "update", "upload", "validate", "verify", "void",
]);
const API_NOUNS = new Set(["auth", "balance", "chat", "checkout", "graphql", "item", "link", "token"]);
const API_PREFIX = /^(?:api|v\d{1,2})$/;
const SECOND_LEVEL = new Set(["co", "com", "net", "org", "gov", "ac", "edu", "ne", "or"]);
const PRIVATE_SUFFIXES = new Set(["local", "internal", "localhost", "lan", "home", "intranet", "corp", "test", "example", "invalid"]);
const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:\d{1,5})?$/;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const READS = new Set(["GET", "HEAD"]);
const CLASS_NAME = /^[A-Za-z][A-Za-z0-9]{0,80}$/;
const FUNCTION_NAME = /^[A-Za-z0-9_-]{1,63}$/;

/** One call the request made to another service. */
export type Call = { url: string; method: string; status: number; started: number; ms: number; errorName?: string };

type Event = {
  timestamp: string;
  source_type: "http_request" | "outbound_call";
  source_data: Record<string, unknown>;
  outcome: "success" | "failure";
  correlation_id: string;
  resource_ids: never[];
  context: null;
  duration_ms: number | null;
  error_message: string | null;
};

/** The request's own outcome: its answer's status, or what it threw. */
export type Ending = { status: number; error?: unknown };

/** Records a call into the request's list (at most 50; the rest are dropped). */
export function noteCall(calls: Call[], call: Call): void {
  if (calls.length < MAX_CALLS) calls.push(call);
}

/** An environment variable from Node/Workers (`process.env`) or Deno; each looked up on its own. */
export function env(name: string): string | undefined {
  try {
    const node = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];
    if (node) return node;
  } catch {
    // Deno below
  }
  try {
    return (globalThis as { Deno?: { env?: { get(k: string): string | undefined } } }).Deno?.env?.get(name);
  } catch {
    return undefined;
  }
}

/** Where reports go (`EZLOGS_URL`, for a self-check only; EZLogs itself otherwise). */
export function serverUrl(): string {
  const url = env("EZLOGS_URL");
  try {
    return url ? new URL(url).origin : DEFAULT_SERVER;
  } catch {
    return DEFAULT_SERVER;
  }
}

/** The app's server key, only when it looks like one (a database or browser key is never sent here). */
export function serverKey(): string | undefined {
  const key = env("EZLOGS_SERVER_KEY")?.trim();
  return key && /^ezlsrv_[A-Za-z0-9_-]{16,128}$/.test(key) ? key : undefined;
}

/**
 * A request a browser made: it carries an Origin. (A click id alone is no sign: @ezlogs/browser never
 * sends one to an Edge Function, so one there came from another server, which reports no step for it.)
 */
export function fromBrowser(request: Request): boolean {
  return request.headers.has("origin");
}

/**
 * An Edge Function's name from its URL: "/functions/v1/pay-invoice", or "/pay-invoice" inside Supabase's
 * edge runtime (which strips the prefix). Anything else has no name (a whole server's path could hold a
 * token), and a name that looks like an id or a token is never sent.
 */
export function functionName(request: Request): string | undefined {
  try {
    const segments = new URL(request.url).pathname.split("/").filter(Boolean);
    const edge = typeof (globalThis as { EdgeRuntime?: unknown }).EdgeRuntime !== "undefined";
    const name = segments[0] === "functions" && /^v\d+$/.test(segments[1] ?? "") ? segments[2] : edge ? segments[0] : undefined;
    if (!name || !FUNCTION_NAME.test(name) || /\d{4,}/.test(name) || (name.length >= 20 && /\d/.test(name))) return undefined;
    return name;
  } catch {
    return undefined;
  }
}

// Telemetry exports (OpenTelemetry, Sentry, Datadog): never an outside call (as in ezlogs-nextjs).
const TELEMETRY_EXPORT_PATH = /(?:^|\/)v1\/(?:traces|metrics|logs)\/?$|^\/api\/\d+\/(?:envelope|store)\/?$|^\/v0\.\d+\/traces\/?$/;

/** Whether a call is one the report leaves out: a telemetry export, or one of the app's own data stores. */
export function leftOut(method: string, url: URL): boolean {
  if ((method === "POST" || method === "PUT") && TELEMETRY_EXPORT_PATH.test(url.pathname)) return true;
  for (const name of ["UPSTASH_REDIS_REST_URL", "KV_REST_API_URL"]) {
    const store = env(name);
    try {
      if (store && new URL(store).hostname === url.hostname) return true;
    } catch {
      // not a URL
    }
  }
  return false;
}

/** The events for one finished request: its outside calls, and its own step when no browser made it. */
export function eventsFor(input: {
  correlationId: string;
  calls: Call[];
  step?: { method: string; name: string; started: number; ending: Ending };
}): Event[] {
  const events: Event[] = [];
  if (input.step) {
    const { method, name, started, ending } = input.step;
    const status = ending.error !== undefined ? 500 : ending.status;
    const failed = ending.error !== undefined || status >= 400;
    events.push({
      timestamp: new Date(started).toISOString(),
      source_type: "http_request",
      source_data: {
        method: METHODS.has(method) ? method : "POST",
        path: `/__server-action/${name}`,
        status_code: status,
        controller: "server-action",
        action: name,
      },
      outcome: failed ? "failure" : "success",
      correlation_id: input.correlationId,
      resource_ids: [],
      context: null,
      duration_ms: Math.max(0, Date.now() - started),
      error_message: failed ? errorText(ending) : null,
    });
  }
  for (const call of input.calls) {
    const event = callEvent(call, input.correlationId);
    if (event) events.push(event);
  }
  return events;
}

function callEvent(call: Call, correlationId: string): Event | null {
  let url: URL;
  try {
    url = new URL(call.url);
  } catch {
    return null;
  }
  const data: Record<string, unknown> = { kind: "http" };
  const domain = domainOf(url.host);
  if (domain) data.host = domain;
  const kind = domain ? null : hostKind(url.host);
  if (kind) {
    data.host_kind = kind;
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    if (kind === "internal" && port >= 1 && port <= 65535) data.port = port;
  }
  if (METHODS.has(call.method)) data.method = call.method;
  data.path = pathPattern(url.pathname);
  data.status_code = call.status;
  const errorName = call.errorName && CLASS_NAME.test(call.errorName) ? call.errorName : undefined;
  if (errorName) data.error_class = errorName;
  const failed = callFailed(call.method, call.status);
  return {
    timestamp: new Date(call.started).toISOString(),
    source_type: "outbound_call",
    source_data: data,
    outcome: failed ? "failure" : "success",
    correlation_id: correlationId,
    resource_ids: [],
    context: null,
    duration_ms: Math.max(0, Math.round(call.ms)),
    error_message: failed ? (errorName ?? `HTTP ${call.status}`) : null,
  };
}

// The error's class and its first line, masked; else the status.
function errorText(ending: Ending): string {
  const error = ending.error;
  if (error === undefined) return `HTTP ${ending.status}`;
  const name = error instanceof Error && CLASS_NAME.test(error.name) ? error.name : "Error";
  const message = error instanceof Error ? scrub(error.message) : "";
  return message ? `${name}: ${message}` : name;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Any scheme's URL keeps its scheme and host only: never a user and password, path or query.
const URL_IN_TEXT = /\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s\/@"']*@)?([^\s\/@"'?#]+)[^\s"']*/gi;
const QUOTED = /"[^"\n]*"|'[^'\n]*'|`[^`\n]*`/g;
const LONG_TOKEN = /\b[A-Za-z0-9_\-.]{20,}\b/g;
const DIGITS = /\b\d(?:[ -]?\d){5,}\b/g;

/**
 * A thrown error's message, safe to send: its first line, at most 200 characters, with quoted values,
 * emails, a URL's path and query, long tokens (keys, JWTs, ids) and runs of 6+ digits (cards, phones,
 * codes) masked. The server masks again.
 */
export function scrub(message: string): string {
  const first = String(message).split(/\r?\n/, 1)[0] ?? "";
  return first
    .slice(0, 400)
    .replace(URL_IN_TEXT, "$1$2/…")
    .replace(QUOTED, "…")
    .replace(EMAIL, "[FILTERED]")
    .replace(LONG_TOKEN, (run) => (/\d/.test(run) || run.length >= 32 ? "[FILTERED]" : run))
    .replace(DIGITS, "[FILTERED]")
    .slice(0, 200)
    .trim();
}

/** Sends the events with the original fetch (never recorded, never stamped); any failure is dropped. */
export function send(original: typeof fetch, key: string, events: Event[]): Promise<void> {
  if (events.length === 0) return Promise.resolve();
  try {
    const signal = typeof AbortSignal !== "undefined" && "timeout" in AbortSignal ? AbortSignal.timeout(SEND_TIMEOUT_MS) : undefined;
    return Reflect.apply(original, globalThis, [
      `${serverUrl()}/api/events`,
      { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` }, body: JSON.stringify({ events }), signal },
    ]).then(
      (response: Response) => { response.body?.cancel().catch(() => undefined); },
      () => undefined,
    );
  } catch {
    return Promise.resolve();
  }
}

/** Keeps the send alive after the answer: the request's own waitUntil (Workers via nitro), else Supabase's. */
export function afterResponse(request: Request, work: Promise<void>): void {
  try {
    const own = (request as unknown as { waitUntil?: (p: Promise<unknown>) => void }).waitUntil;
    if (typeof own === "function") return void own.call(request, work);
    const edge = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime;
    if (typeof edge?.waitUntil === "function") return void edge.waitUntil(work);
  } catch {
    // a long-running server finishes the promise by itself
  }
}

/** The server's rule (ezlogs-nextjs pathPattern): "/v1/customers/cus_9x/orders" → "/v1/customers/:id/orders". */
export function pathPattern(path: string): string {
  const all = path.split(/[?#]/, 1)[0]!.split("/").filter(Boolean);
  const kept: string[] = [];
  all.slice(0, MAX_SEGMENTS).forEach((segment, i) => {
    kept.push(keepSegment(segment, i, all.length, kept) ? segment : ":id");
  });
  return `/${kept.join("/")}`;
}

function keepSegment(segment: string, index: number, total: number, kept: string[]): boolean {
  if (API_PREFIX.test(segment)) return true;
  const previous = kept[kept.length - 1];
  const idSlot = previous === ":id" && kept.length >= 2 && kept[kept.length - 2] !== ":id" && !API_PREFIX.test(kept[kept.length - 2]!);
  const afterNoun = previous !== undefined && API_NOUNS.has(previous);
  if (API_VERBS.has(segment)) return index === total - 1 && (idSlot || afterNoun);
  if (!COLLECTIONS.has(segment) && !API_NOUNS.has(segment)) return false;
  return previous === undefined || API_PREFIX.test(previous) || idSlot || afterNoun;
}

/** Only the registrable domain ("api.stripe.com" → "stripe.com"); never an address or internal name. */
export function domainOf(host: string): string {
  const full = host.toLowerCase();
  if (full.length > 260 || !HOST.test(full)) return "";
  const name = full.replace(/:\d+$/, "");
  if (/^[\d.]+$/.test(name)) return "";
  const labels = name.split(".");
  if (labels.length < 2 || PRIVATE_SUFFIXES.has(labels[labels.length - 1]!)) return "";
  const keep = labels.length > 2 && labels[labels.length - 1]!.length === 2 && SECOND_LEVEL.has(labels[labels.length - 2]!) ? 3 : 2;
  return labels.slice(-keep).join(".");
}

function hostKind(host: string): "internal" | "address" | null {
  const full = host.toLowerCase();
  if (full.length > 260 || !HOST.test(full)) return null;
  const name = full.replace(/:\d+$/, "");
  const ip = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(name);
  if (ip) {
    const [a, b] = [Number(ip[1]), Number(ip[2])];
    if ([a, b, Number(ip[3]), Number(ip[4])].some((n) => n > 255)) return null;
    const internal = a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
    return internal ? "internal" : "address";
  }
  const labels = name.split(".");
  return labels.length < 2 || PRIVATE_SUFFIXES.has(labels[labels.length - 1]!) ? "internal" : null;
}

function callFailed(method: string, status: number): boolean {
  if (status === 0) return true;
  if (status < 400) return false;
  return !(status === 404 && READS.has(method));
}
