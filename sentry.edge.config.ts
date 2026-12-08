// This file configures the initialization of Sentry for edge features (middleware, edge routes, and so on).
// https://docs.sentry.io/platforms/javascript/guides/nextjs/

import * as Sentry from "@sentry/nextjs";
import { resolveSentryDsn, isCommunityDsn } from "./lib/sentry/dsn";
import { sentryScrubHooks } from "./lib/sentry/scrub";

const sentryDsn = resolveSentryDsn(process.env.SENTRY_DSN);

Sentry.init({
  dsn: sentryDsn,

  // No Sentry da comunidade, só erro (issue #100). Ver isCommunityDsn().
  // Performance fora do Sentry da comunidade: 10%, não 100%. Cada trace custa
  // CPU e rede (no browser, uma ida ao túnel `/monitoring`) numa VPS de 2 vCPU; 10% já
  // mostra a distribuição de latência por rota.
  tracesSampleRate: isCommunityDsn(sentryDsn) ? 0 : 0.1,
  enableLogs: true,
  sendDefaultPii: false,

  ...sentryScrubHooks,
});
