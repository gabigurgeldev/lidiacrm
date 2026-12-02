import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as Ingest from "@/lib/waha/ingest";

/**
 * A ROTA traduz "o banco falhou ao gravar" em 503 — e SÓ isso.
 *
 * O WAHA reentrega quando recebe não-2xx (política exponencial do compose, 11
 * tentativas, ~5,7 h) e risca o evento quando recebe 200. A rota engolia
 * qualquer exceção do ingest e respondia 200: a mensagem cuja gravação falhou
 * era dada como entregue e sumia. Ver `FalhaTransitoriaDoIngest`.
 *
 * O caso de controle é o erro genérico: ele CONTINUA 200. Um bug determinístico
 * do ingest falharia igual nas 11 reentregas — 503 ali seria tempestade, não
 * recuperação.
 */

const SESSAO = {
  id: "sess-1",
  organization_id: "org-1",
  waha_session_name: "default",
  webhook_secret_encrypted: "\\x00",
  status: "WORKING",
  is_warmup_complete: true,
  warmup_started_at: null,
};

let comportamento: "ok" | "transitoria" | "generica" = "ok";

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => ({ insert: async () => ({ error: null }) }),
    rpc: async () => ({ data: "segredo-decifrado-longo", error: null }),
  }),
}));

vi.mock("@/lib/channels/archived", () => ({
  ARCHIVED_AT: "archived_at",
  queryTolerantToMissingArchived: async () => ({ data: SESSAO, error: null }),
}));

vi.mock("@/lib/audit", () => ({ audit: async () => undefined }));

vi.mock("@/lib/waha/webhook-auth", () => ({
  authenticateWahaWebhook: () => ({ ok: true, signatureVerified: true }),
}));

vi.mock("@/lib/waha/ingest", async (original) => {
  const real = await original<typeof Ingest>();
  return {
    ...real,
    dispatchWahaEvent: async () => {
      if (comportamento === "transitoria") {
        throw new real.FalhaTransitoriaDoIngest("insert da mensagem recebida", "pool esgotado");
      }
      if (comportamento === "generica") throw new Error("bug determinístico qualquer");
    },
  };
});

import { POST } from "@/app/api/v1/webhooks/waha/route";
import { POST as POST_TOKEN } from "@/app/api/v1/webhooks/waha/[token]/route";

const CORPO = {
  event: "message.any",
  session: "default",
  payload: { id: "false_270329620508738@lid_ACB6", from: "270329620508738@lid", fromMe: false, body: "Bom dia" },
};

const pedido = () =>
  ({
    text: async () => JSON.stringify(CORPO),
    headers: new Headers({ "x-webhook-hmac": "sha512=abc" }),
  }) as never;

const rotas = [
  ["/api/v1/webhooks/waha", () => POST(pedido())],
  ["/api/v1/webhooks/waha/[token]", () => POST_TOKEN(pedido(), { params: Promise.resolve({ token: "token-de-teste-0000" }) } as never)],
] as const;

describe.each(rotas)("%s", (_nome, chamar) => {
  beforeEach(() => {
    comportamento = "ok";
  });

  it("falha transitória ao gravar → 503, para o WAHA reentregar", async () => {
    comportamento = "transitoria";
    const res = await chamar();
    expect(res.status).toBe(503);
  });

  it("controle: erro genérico do ingest continua 200 (reentregar não conserta bug)", async () => {
    comportamento = "generica";
    const res = await chamar();
    expect(res.status).toBe(200);
  });

  it("controle: ingest ok → 200", async () => {
    const res = await chamar();
    expect(res.status).toBe(200);
  });
});
