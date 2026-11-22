// The two TanStack Start functions the adapter uses, from the app's own @tanstack/react-start
// (a peer dependency): typed here so this package builds without it.
declare module "@tanstack/react-start" {
  type ServerFn = (ctx: { request: Request; next: () => unknown }) => unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export function createMiddleware(): { server(fn: ServerFn): any };
}
declare module "@tanstack/react-start/server" {
  export function setResponseHeader(name: string, value: string): void;
}
