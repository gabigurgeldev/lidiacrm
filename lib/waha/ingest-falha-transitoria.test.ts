import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));

import { dispatchWahaEvent, FalhaTransitoriaDoIngest, type WahaEnvelope } from "@/lib/waha/ingest";

/**
 * FALHA DO BANCO AO GRAVAR NÃO PODE VIRAR "ENTREGUE".
 *
 * Contato, conversa e a linha em `messages` falhavam com `console.error` +
 * `return`: a rota respondia 200, o WAHA riscava o evento, e a mensagem do
 * cliente sumia do CRM — o WhatsApp não manda de novo e o NOWEB não guarda
 * histórico. Medido em produção (2026-12-02): pool de conexões esgotado numa
 * rajada, um "Bom dia" de aluno perdido com um único webhook registrado.
 *
 * O controle que importa tanto quanto o caso: o que NÃO é falha de gravação
 * (dedup 23505, chat não endereçável) continua sem lançar. Lançar ali faria o
 * WAHA reentregar 11 vezes o que nunca vai passar.
 */

type Falha = { onde: "contato" | "conversa" | "insert"; code?: string } | null;

function banco(falha: Falha) {
  const consulta = () => {
    const q = {
      eq: () => q,
      in: () => q,
      is: () => q,
      order: () => q,
      limit: () => q,
      maybeSingle: async () => ({ data: null, error: null }),
    };
    return q;
  };
  const erro = (code = "XX000") => ({ message: "Timed out acquiring connection from connection pool.", code });
  return {
    from: () => ({
      select: () => consulta(),
      update: () => consulta(),
      insert: () => ({
        select: () => ({
          maybeSingle: async () =>
            falha?.onde === "insert" ? { data: null, error: erro(falha.code) } : { data: { id: "msg-1" }, error: null },
        }),
      }),
    }),
    rpc: async (fn: string) => {
      if (fn === "fn_upsert_wa_contact") {
        return falha?.onde === "contato" ? { data: null, error: erro() } : { data: "contato-1", error: null };
      }
      if (fn === "fn_upsert_wa_conversation") {
        return falha?.onde === "conversa" ? { data: null, error: erro() } : { data: "conversa-1", error: null };
      }
      return { data: null, error: null };
    },
  };
}

const SESSION = { id: "sessao-1", organization_id: "org-1" };

const recebida = (from = "270329620508738@lid"): WahaEnvelope => ({
  event: "message.any",
  session: "default",
  payload: { id: `false_${from}_ACB6A7F7`, from, fromMe: false, body: "Bom dia" },
});

const doCelular: WahaEnvelope = {
  event: "message.any",
  session: "default",
  payload: {
    id: "true_270329620508738@lid_3EB0AA",
    from: "559481199142@c.us",
    to: "270329620508738@lid",
    fromMe: true,
    body: "Oi, tudo bem?",
  },
};

const despachar = (falha: Falha, env: WahaEnvelope) =>
  dispatchWahaEvent(banco(falha) as never, SESSION as never, env, "req-1");

describe("falha do banco ao gravar a mensagem pede reentrega", () => {
  it.each(["contato", "conversa", "insert"] as const)("recebida: falha em %s lança FalhaTransitoriaDoIngest", async (onde) => {
    await expect(despachar({ onde }, recebida())).rejects.toBeInstanceOf(FalhaTransitoriaDoIngest);
  });

  it.each(["contato", "conversa", "insert"] as const)("do celular: falha em %s lança FalhaTransitoriaDoIngest", async (onde) => {
    await expect(despachar({ onde }, doCelular)).rejects.toBeInstanceOf(FalhaTransitoriaDoIngest);
  });
});

describe("o que não é falha de gravação continua NÃO lançando", () => {
  it("dedup (23505) é mensagem já gravada — reentregar não muda nada", async () => {
    await expect(despachar({ onde: "insert", code: "23505" }, recebida())).resolves.toBeUndefined();
  });

  it("chat não endereçável (newsletter) é descartado sem pedir reentrega", async () => {
    await expect(despachar(null, recebida("11111111111@newsletter"))).resolves.toBeUndefined();
  });

  it("controle: com o banco respondendo, a recebida entra sem lançar", async () => {
    await expect(despachar(null, recebida())).resolves.toBeUndefined();
  });
});
