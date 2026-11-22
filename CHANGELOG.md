# Changelog

## 0.1.0 (unreleased)

- First version. `ezlogsMiddleware` (TanStack Start, `@ezlogs/server/tanstack`), `withEzlogs` (Supabase
  Edge Functions) and `ezlogsFetch` (for the server's Supabase clients) pass the click's id from
  @ezlogs/browser 0.4.0 on to the app's database, so what a click makes the server do joins that
  click's action and reads as the person's. Sends nothing to EZLogs.
