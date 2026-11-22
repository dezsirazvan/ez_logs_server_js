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
- it adds that id to the calls your server makes to your Supabase project, through a client created
  with `global: { fetch: ezlogsFetch() }`, so the rows that request writes join the click;
- it answers with `x-ezlogs: 1` and the id its work used (`x-ezlogs-correlation`), so the browser
  module can say which click that work belongs to. An Edge Function is never sent a new header (its
  CORS could refuse it): it starts its own id, and its answer carries it.

It sends nothing to EZLogs, reads no request body, keeps nothing, and never changes what your code
receives or returns, apart from those two response headers (exposed to the browser only when your
function already answers CORS). If anything in it fails, your code runs as without it. A timer or
queue started inside a request stops carrying its id 5 minutes after the request began.

## Install

```sh
npm install @ezlogs/server
```

### TanStack Start

```ts
// src/start.ts
import { createStart } from "@tanstack/react-start";
import { ezlogsMiddleware } from "@ezlogs/server/tanstack";

export const startInstance = createStart(() => ({
  requestMiddleware: [ezlogsMiddleware /* , ...your other request middleware */],
}));
```

Then give every Supabase client created on the server the fetch:

```ts
import { createClient } from "@supabase/supabase-js";
import { ezlogsFetch } from "@ezlogs/server";

export const supabaseAdmin = createClient(url, serviceRoleKey, {
  global: { fetch: ezlogsFetch() }, // or ezlogsFetch(theFetchYouAlreadyPass)
});
```

### Supabase Edge Functions

```ts
import { withEzlogs, ezlogsFetch } from "npm:@ezlogs/server@0.1";
import { createClient } from "npm:@supabase/supabase-js@2";

Deno.serve(withEzlogs(async (req) => {
  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    global: { fetch: ezlogsFetch() },
  });
  // ...your function, unchanged
}));
```

Only calls that can change data are reported by the browser (POST, PUT, PATCH, DELETE): a server
function left on TanStack's default GET that writes keeps reading as "App server"; give a function
that changes data `createServerFn({ method: "POST" })`.

Runs on Node, Deno (Supabase Edge Functions) and Cloudflare Workers with Node compatibility (Lovable's
hosting), anywhere `node:async_hooks` AsyncLocalStorage exists. Never import it in browser code.

## License

MIT. See [LICENSE](LICENSE).
