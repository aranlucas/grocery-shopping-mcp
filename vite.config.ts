import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

const portlessUrl = process.env.PORTLESS_URL ? new URL(process.env.PORTLESS_URL) : undefined;

export default defineConfig({
  plugins: [cloudflare()],
  build: { minify: true },
  publicDir: "dist/views",
  resolve: { tsconfigPaths: true },
  server: {
    host: "127.0.0.1",
    port: Number(process.env.PORT ?? 8788),
    // The Worker loads its views from ASSETS under this host (src/utils/view-resource.ts).
    allowedHosts: ["assets.invalid", ...(portlessUrl ? [portlessUrl.hostname] : [])],
    ...(portlessUrl && { origin: portlessUrl.origin }),
  },
});
