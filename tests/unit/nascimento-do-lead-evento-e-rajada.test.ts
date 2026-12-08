/**
 * O lead que nasce do WhatsApp emite `lead.created` (fluxo, regra e webhook
 * "quando um lead é criado" passam a vê-lo), e a rajada de mensagens do mesmo
 * contato não deixa dois cards: o mais antigo vence, o nosso sai.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const emitLeadActivity = vi.fn(async (..._a: unknown[]) => ({ ok: true }));
vi.mock("@/lib/leads/activity-emitter", () => ({
  emitLeadActivity: (...a: unknown[]) => emitLeadActivity(...a),
}));

const { garantirLeadDaConversa } = await import("@/lib/leads/nascimento-do-lead");

interface Chamada {
  tabela: string;
  op: "select" | "insert" | "delete";
  filtros: Array<[string, unknown]>;
}

/** Banco falso: responde por (tabela, operação, ordem da chamada). */
function bancoFalso(opts: { vencedorDaRajada: string }) {
  const chamadas: Chamada[] = [];
  const rpc = vi.fn(async (..._a: unknown[]) => ({ data: "ev-1", error: null }));
  let selectsDeLead = 0;

  function responder(c: Chamada) {
    if (c.tabela === "contacts") return { data: { is_blocked: false, name: "Ana" }, error: null };
    if (c.tabela === "crm_pipelines") return { data: { id: "pipe-1" }, error: null };
    if (c.tabela === "crm_stages") return { data: { id: "stage-1" }, error: null };
    if (c.tabela === "crm_leads" && c.op === "insert") return { data: { id: "lead-nosso" }, error: null };
    if (c.tabela === "crm_leads" && c.op === "delete") return { data: null, error: null };
    if (c.tabela === "crm_leads" && c.op === "select") {
      selectsDeLead += 1;
      // 1º select: "já existe?" → não. 2º: desempate → quem vence.
      return selectsDeLead === 1
        ? { data: null, error: null }
        : { data: { id: opts.vencedorDaRajada }, error: null };
    }
    return { data: null, error: null };
  }

  const db = {
    from(tabela: string) {
      const c: Chamada = { tabela, op: "select", filtros: [] };
      const b = {
        select: () => b,
        insert: () => ((c.op = "insert"), b),
        delete: () => ((c.op = "delete"), b),
        eq: (k: string, v: unknown) => (c.filtros.push([k, v]), b),
        order: () => b,
        limit: () => b,
        maybeSingle: async () => (chamadas.push(c), responder(c)),
        single: async () => (chamadas.push(c), responder(c)),
        then: (ok: (r: unknown) => unknown, ko?: (e: unknown) => unknown) =>
          Promise.resolve((chamadas.push(c), responder(c))).then(ok, ko),
      };
      return b;
    },
    rpc,
  };
  return { db: db as unknown as SupabaseClient, chamadas, rpc };
}

const dados = {
  organizationId: "org-1",
  contactId: "contato-1",
  conversationId: "conv-1",
  nomeDoContato: "Ana",
};

describe("garantirLeadDaConversa", () => {
  beforeEach(() => emitLeadActivity.mockClear());

  it("lead novo emite lead.created com entity_kind crm_lead", async () => {
    const { db, rpc } = bancoFalso({ vencedorDaRajada: "lead-nosso" });
    const r = await garantirLeadDaConversa(db, dados);

    expect(r).toMatchObject({ criado: true, leadId: "lead-nosso" });
    expect(rpc).toHaveBeenCalledTimes(1);
    const [nome, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect(nome).toBe("emit_event");
    expect(args).toMatchObject({
      p_event_type: "lead.created",
      p_entity_kind: "crm_lead",
      p_entity_id: "lead-nosso",
      p_organization_id: "org-1",
      p_payload: { pipeline_id: "pipe-1", stage_id: "stage-1", contact_id: "contato-1" },
    });
    expect(emitLeadActivity).toHaveBeenCalledTimes(1);
  });

  it("rajada: outro lead aberto mais antigo vence — o nosso sai, sem evento nem atividade", async () => {
    const { db, rpc, chamadas } = bancoFalso({ vencedorDaRajada: "lead-de-outra-mensagem" });
    const r = await garantirLeadDaConversa(db, dados);

    expect(r).toEqual({ criado: false, motivo: "ja_existe" });
    const del = chamadas.find((c) => c.tabela === "crm_leads" && c.op === "delete");
    expect(del?.filtros).toEqual(
      expect.arrayContaining([
        ["organization_id", "org-1"],
        ["id", "lead-nosso"],
      ]),
    );
    expect(rpc).not.toHaveBeenCalled();
    expect(emitLeadActivity).not.toHaveBeenCalled();
  });
});
