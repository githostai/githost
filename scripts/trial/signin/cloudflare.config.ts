// A trial githost's sign-in provider, deployed by ../up.ts, which names its host and prefix.
import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./index.ts" with { type: "cf-worker" };

const { TRIAL_PREFIX = "", TRIAL_HOST = "" } = process.env;
export default defineConfig({
  worker: {
    name: `${TRIAL_PREFIX}-signin`,
    entrypoint,
    compatibilityDate: "2026-12-01",
    workersDev: false,
    previewUrls: false,
    domains: [`signin.${TRIAL_HOST}`],
    env: {
      ISSUER: bindings.text(`https://signin.${TRIAL_HOST}`),
      CLIENT_ID: bindings.text("githost"),
      REDIRECT: bindings.text(`https://${TRIAL_HOST}/signin/oidc/callback`),
      CLIENT_SECRET: bindings.secret(),
      PASSPHRASE: bindings.secret(),
      SIGNING_JWK: bindings.secret(),
    },
  },
});
