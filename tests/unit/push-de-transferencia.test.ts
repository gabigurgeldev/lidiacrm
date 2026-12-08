/**
 * `conversation.transferred` era emitido pela rota de transferência ("evento no
 * bus; worker/Realtime consome") e NINGUÉM consumia: a pessoa que recebia a
 * conversa com a aba fechada nunca era avisada. O push passa a escutá-lo — com
 * trava de idade, porque havia milhares desses eventos parados na fila.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const envio = vi.hoisted(() => ({ chamadas: [] as Array<{ org: string; user: string; payload: Record<string, unknown> }> }));

vi.mock("@/lib/notifications/vapid", () => ({ vapidPronto: () => true }));
vi.mock("@/lib/notifications/web_push", () => ({
  enviarPushAoUsuario: vi.fn(async (org: string, user: string, payload: Record<string, unknown>) => {
    envio.chamadas.push({ org, user, payload });
    return { sent: 1 };
  }),
  enviarPushDaOrg: vi.fn(async () => ({ sent: 0 })),
}));
vi.mock("@/lib/branding/saida", () => ({ marcaDaSaida: vi.fn(async () => ({ nome: "Marca" })) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));

import { webPushInboundHandler } from "@/lib/notifications/push.handler";
import { ensureHandlersRegistered } from "@/lib/event-log/register-handlers";
import { getRegisteredHandlers } from "@/lib/event-log/dispatcher";

function evento(over: { criadoHaMs?: number; destino?: string; quem?: string } = {}) {
  return {
    id: "e1",
    organization_id: "org-1",
    event_type: "conversation.transferred",
    entity_kind: "conversation",
    entity_id: "conv-1",
    payload: { assigned_to_user_id: over.destino ?? "u-destino", transferred_by: over.quem ?? "u-origem" },
    metadata: {},
    consumed_by: [],
    attempts: 0,
    created_at: new Date(Date.now() - (over.criadoHaMs ?? 1000)).toISOString(),
  };
}

beforeEach(() => {
  envio.chamadas = [];
});

describe("push de conversa transferida", () => {
  it("avisa quem recebeu, com link para a conversa", async () => {
    const r = await webPushInboundHandler.handle(evento());
    expect(r.status).toBe("ok");
    expect(envio.chamadas).toHaveLength(1);
    expect(envio.chamadas[0]).toMatchObject({
      org: "org-1",
      user: "u-destino",
      payload: { href: "/app/inbox/conv-1", tag: "transfer:conv-1" },
    });
  });

  it("evento velho (fila acumulada) não vira push", async () => {
    const r = await webPushInboundHandler.handle(evento({ criadoHaMs: 60 * 60 * 1000 }));
    expect(r).toMatchObject({ status: "skipped", detail: "evento_velho" });
    expect(envio.chamadas).toEqual([]);
  });

  it("transferir para si mesmo não avisa", async () => {
    const r = await webPushInboundHandler.handle(evento({ destino: "u1", quem: "u1" }));
    expect(r).toMatchObject({ status: "skipped", detail: "para_si_mesmo" });
    expect(envio.chamadas).toEqual([]);
  });

  it("o tipo tem consumidor registrado no drain", () => {
    ensureHandlersRegistered();
    const tipos = getRegisteredHandlers().flatMap((h) => h.events);
    expect(tipos).toContain("conversation.transferred");
  });
});
