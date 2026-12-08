# Changelog

## 0.3.1

- `package.json` declares the module's import side effect (it stamps the app's Supabase calls from the
  moment it is imported): a bundler no longer drops a bare `import "@ezlogs/server"`.

## 0.3.0

- With the app's server key (`EZLOGS_SERVER_KEY`, the send-only `ezlsrv_` key on the app's Install tab),
  the module reports what the server did, in the Next.js agent's wire format, to `/api/events`:
  every call to another service (domain, method, path pattern, status, duration; never a body, a
  header or a query string), and, for a request no browser made (a webhook, a schedule), the function's
  own step with its status and its error's class and masked first line. Sent after the answer
  (`waitUntil`), 2 s at most, never retried. Without the key nothing is sent, as before.
- The fetch wrapper is installed when the module is imported, not on the first request: SDKs that keep
  the fetch they find when built or imported (a Stripe client at the top of the file, OpenAI) are now
  seen. Import `@ezlogs/server` first.
- Never reported: telemetry exports (OpenTelemetry, Sentry, Datadog), the app's Upstash/KV store, its
  own Supabase, EZLogs itself. A step's name comes only from an Edge Function's own URL, never one that
  looks like an id or a token. Calls still running when the function answers are not reported.
- `SUPABASE_URL` is looked up on each call until found (a Worker's environment can arrive after the
  module loads).

## 0.2.1

- Security: the README's new `src/start.ts` kept no CSRF protection. TanStack Start adds its own CSRF
  middleware for server functions only while an app has no start instance, so creating one as shown
  dropped it. The example now adds `createCsrfMiddleware` (TanStack's own default), and says never to
  remove an existing one. An app that followed 0.1.x / 0.2.0's example: add it to src/start.ts.
- `fetch(url, request)` (a Request passed as the options, how an Edge Function forwards one) kept only
  its headers through the stamping and went out as a GET with no body. Only a plain options object is
  stamped now; any other call goes out exactly as the app made it.
- An Edge Function's own Response is marked in place (its body and length untouched); a bodyless one
  (possibly shared by every request) and one whose headers can't change are rebuilt per request.
- The build keeps `node:async_hooks` (some Cloudflare Workers settings resolve only that form).

## 0.2.0

- No Supabase client needs editing any more. Inside a request, a call to the project's own Supabase
  (`SUPABASE_URL`, which Lovable Cloud and Supabase Edge Functions set) carries the click's id by itself,
  from the global fetch every supabase-js client sends with. Lovable generates and rewrites its server
  client files, so an edit there was lost and the server's writes read as "App server". Calls to any
  other address, and calls outside a request, are passed on untouched; any error, the call goes out as
  the app made it. `ezlogsFetch` stays for a client of another project.
- A click ends with its request: a timer or interval a request started (a client's token refresh) no
  longer carries that click's id afterwards (it did for up to 5 minutes). Partial correlation, never a
  wrong one.

## 0.1.0

- First version. `ezlogsMiddleware` (TanStack Start, `@ezlogs/server/tanstack`), `withEzlogs` (Supabase
  Edge Functions) and `ezlogsFetch` (for the server's Supabase clients) pass the click's id from
  @ezlogs/browser 0.4.0 on to the app's database, so what a click makes the server do joins that
  click's action and reads as the person's. Sends nothing to EZLogs.
