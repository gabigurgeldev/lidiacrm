/**
 * Ack aplicado no cache; conteúdo novo pede releitura; e o poll de disparos
 * deixa de perguntar a cada 5 s por campanha agendada para longe.
 */
import { describe, expect, it } from "vitest";

import { intervaloDoPollDeDisparos } from "@/hooks/bulk-send/useDisparos";
import { aplicarAtualizacaoDeMensagem } from "@/lib/inbox/atualizacao-de-mensagem";
import type { Message } from "@/lib/types/messaging";

function cache(...msgs: Array<Partial<Message>>) {
  return { pages: [{ data: msgs as Message[] }], pageParams: [undefined] as unknown[] };
}

describe("aplicarAtualizacaoDeMensagem", () => {
  it("ack: copia as colunas de entrega e não pede releitura", () => {
    const antes = cache({ id: "a", body: "oi", status: "sent", ack: 1 }, { id: "b", body: "x" });
    const r = aplicarAtualizacaoDeMensagem(antes, {
      id: "a",
      body: "oi",
      status: "read",
      ack: 3,
      read_at: "2026-12-07T20:00:00Z",
    });
    expect(r.precisaReler).toBe(false);
    expect(r.dados?.pages[0]?.data[0]).toMatchObject({
      status: "read",
      ack: 3,
      read_at: "2026-12-07T20:00:00Z",
    });
    expect(r.dados?.pages[0]?.data[1], "as outras ficam como estavam").toBe(antes.pages[0]!.data[1]);
    expect(antes.pages[0]!.data[0]!.status, "o cache original não é mutado").toBe("sent");
  });

  it("conteúdo mudou (metadata, mídia, edição): pede releitura", () => {
    const antes = cache({ id: "a", body: "oi", metadata: { a: 1 } as Message["metadata"] });
    expect(aplicarAtualizacaoDeMensagem(antes, { id: "a", metadata: { a: 2 } as Message["metadata"] }).precisaReler).toBe(true);
    expect(aplicarAtualizacaoDeMensagem(antes, { id: "a", body: "editado" }).precisaReler).toBe(true);
    expect(aplicarAtualizacaoDeMensagem(antes, { id: "a", media_url: "u" }).precisaReler).toBe(true);
  });

  it("metadata igual com outra referência não conta como mudança", () => {
    const antes = cache({ id: "a", status: "sent", metadata: { a: 1 } as Message["metadata"] });
    const r = aplicarAtualizacaoDeMensagem(antes, {
      id: "a",
      status: "delivered",
      metadata: { a: 1 } as Message["metadata"],
    });
    expect(r.precisaReler).toBe(false);
  });

  it("mensagem fora do cache, cache vazio ou evento sem id: relê", () => {
    expect(aplicarAtualizacaoDeMensagem(cache({ id: "a" }), { id: "z", status: "sent" }).precisaReler).toBe(true);
    expect(aplicarAtualizacaoDeMensagem(undefined, { id: "a" }).precisaReler).toBe(true);
    expect(aplicarAtualizacaoDeMensagem(cache({ id: "a" }), { status: "sent" }).precisaReler).toBe(true);
  });

  it("nada mudou: devolve o mesmo objeto, sem releitura", () => {
    const antes = cache({ id: "a", status: "sent", ack: 1 });
    const r = aplicarAtualizacaoDeMensagem(antes, { id: "a", status: "sent", ack: 1 });
    expect(r.dados).toBe(antes);
    expect(r.precisaReler).toBe(false);
  });
});

describe("intervaloDoPollDeDisparos", () => {
  const agora = Date.parse("2026-12-07T12:00:00Z");
  const em = (min: number) => new Date(agora + min * 60_000).toISOString();

  it("andando: 5 s", () => {
    expect(intervaloDoPollDeDisparos([{ status: "running", scheduled_for: null }], agora)).toBe(5_000);
  });

  it("agendado para daqui a pouco, ou já vencido: 5 s", () => {
    expect(intervaloDoPollDeDisparos([{ status: "scheduled", scheduled_for: em(5) }], agora)).toBe(5_000);
    expect(intervaloDoPollDeDisparos([{ status: "scheduled", scheduled_for: em(-1) }], agora)).toBe(5_000);
    expect(intervaloDoPollDeDisparos([{ status: "scheduled", scheduled_for: null }], agora)).toBe(5_000);
  });

  it("agendado para longe: 1 min, não 5 s", () => {
    expect(intervaloDoPollDeDisparos([{ status: "scheduled", scheduled_for: em(60 * 24) }], agora)).toBe(60_000);
  });

  it("nada em movimento: sem poll", () => {
    expect(intervaloDoPollDeDisparos([{ status: "completed", scheduled_for: null }], agora)).toBe(false);
    expect(intervaloDoPollDeDisparos([], agora)).toBe(false);
  });

  it("o mais urgente vence", () => {
    expect(
      intervaloDoPollDeDisparos(
        [
          { status: "scheduled", scheduled_for: em(600) },
          { status: "running", scheduled_for: null },
        ],
        agora,
      ),
    ).toBe(5_000);
  });
});
