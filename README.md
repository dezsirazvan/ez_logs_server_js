# @ezlogs/server

Makes what your app's server code does read as the work of the person whose click asked for it, in
[EZLogs](https://ezlogs.io): "Ana archived 3 tasks", not "App server updated 3 tasks".

For apps on Supabase (Lovable, Bolt, v0) with server code: TanStack Start server functions, or
Supabase Edge Functions. It works with [@ezlogs/browser](https://www.npmjs.com/package/@ezlogs/browser)
0.4.0 or later and the EZLogs database install.

## What it does

Per request to your server code:

- it reads the click's id that @ezlogs/browser put on the request (`x-correlation-id`, EZLogs' own
  format only, at most an hour old), or starts one for the request;
- it adds that id to the calls your server makes to your own Supabase project (the `SUPABASE_URL` your
  server has), so the rows that request writes join the click. No Supabase client needs changing:
  Lovable generates and rewrites its client files, so the id goes on where every supabase-js client
  sends from (the global fetch), only for that one address and only during a request;
- it answers with `x-ezlogs: 1` and the id its work used (`x-ezlogs-correlation`), so the browser
  module can say which click that work belongs to. An Edge Function is never sent a new header (its
  CORS could refuse it): it starts its own id, and its answer carries it.

It sends nothing to EZLogs, reads no request body, keeps nothing, and never changes what your code
receives or returns, apart from those two response headers (exposed to the browser only when your
function already answers CORS), and that one request header on calls to your own Supabase. If
anything in it fails, your code runs as without it. A timer or
queue started inside a request carries its id only until the request ends, never after.

## Install

```sh
npm install @ezlogs/server
```

### TanStack Start

Put `ezlogsMiddleware` first in `src/start.ts`'s `requestMiddleware` and keep everything else there.
If the app has no `src/start.ts` yet, create it exactly like this. TanStack Start protects server
functions against cross-site requests (CSRF) only while there is no start instance, so a new one
must keep that protection:

```ts
// src/start.ts
import { createCsrfMiddleware, createStart } from "@tanstack/react-start";
import { ezlogsMiddleware } from "@ezlogs/server/tanstack";

export const startInstance = createStart(() => ({
  requestMiddleware: [
    ezlogsMiddleware,
    createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" }),
  ],
}));
```

If `src/start.ts` exists but has no CSRF middleware (an app that followed 0.1.x / 0.2.0's example),
add `createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" })` after `ezlogsMiddleware`.
Never remove a CSRF middleware the file already has. That's all: the server's Supabase clients stay
as they are.

### Supabase Edge Functions

```ts
import { withEzlogs } from "npm:@ezlogs/server@^0.2.1";

Deno.serve(withEzlogs(async (req) => {
  // ...your function, unchanged
}));
```

A Supabase client of another project than `SUPABASE_URL` (rare) can still pass
`global: { fetch: ezlogsFetch() }` (`import { ezlogsFetch } from "@ezlogs/server"`).

Only calls that can change data are reported by the browser (POST, PUT, PATCH, DELETE): a server
function left on TanStack's default GET that writes keeps reading as "App server"; give a function
that changes data `createServerFn({ method: "POST" })`.

Runs on Node, Deno (Supabase Edge Functions) and Cloudflare Workers with Node compatibility (Lovable's
hosting), anywhere `node:async_hooks` AsyncLocalStorage exists. Never import it in browser code.

## License

MIT. See [LICENSE](LICENSE).
