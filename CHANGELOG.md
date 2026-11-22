# Changelog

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
