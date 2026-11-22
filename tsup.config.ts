import { defineConfig } from "tsup";

export default defineConfig({
  entry: { index: "src/index.ts", tanstack: "src/tanstack.ts" },
  format: ["esm", "cjs"],
  dts: true,
  platform: "neutral",
  target: "es2022",
  external: ["node:async_hooks", "@tanstack/react-start", "@tanstack/react-start/server"],
  sourcemap: false,
  clean: true,
  // Keep "node:async_hooks": Cloudflare Workers with only nodejs_als, or an older nodejs_compat date,
  // resolve only the node: form.
  removeNodeProtocol: false,
  treeshake: true,
});
