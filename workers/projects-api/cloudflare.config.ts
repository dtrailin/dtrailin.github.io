import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "trailin-projects-api",
    compatibilityDate: "2026-12-01",
    entrypoint,
    domains: ["projects-api.trailin.ca"],
    env: {
      CLOUDFLARE_API_TOKEN: bindings.secret(),
      CLOUDFLARE_ZONE_ID: bindings.text("9d8068cac0c674ad5f8dc02e608b094b"),
      ROOT_DOMAIN: bindings.text("trailin.ca"),
      EXCLUDED_HOSTS: bindings.text(
        "denis.trailin.ca,projects-api.trailin.ca,www.trailin.ca"
      ),
    },
  },
});
