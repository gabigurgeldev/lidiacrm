/**
 * O DRENO NÃO EMPILHA — cinquenta mensagens entrando não são cinquenta drenos.
 *
 * Ver o cabeçalho de `lib/event-log/drain-compartilhado.ts` (incidente de
 * 2026-12-28: até 49 drenos por minuto disputando os mesmos 50 eventos).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const drenar = vi.fn();
vi.mock("@/lib/event-log/drain", () => ({ drainEventLog: (admin: unknown) => drenar(admin) }));

import { DRENO_TRAVADO_MS, drenarCompartilhado } from "@/lib/event-log/drain-compartilhado";

const admin = {} as never;
const resumo = (done: number) => ({ scanned: done, done, retried: 0, failed: 0, dead: 0 });

/** Drenos que só terminam quando o teste manda. */
function drenosManuais() {
  const abertos: Array<{ ok: (v: unknown) => void; erro: (e: Error) => void }> = [];
  drenar.mockImplementation(
    () => new Promise((ok, erro) => abertos.push({ ok, erro })),
  );
  return abertos;
}

beforeEach(() => {
  drenar.mockReset();
  delete (globalThis as unknown as Record<symbol, unknown>)[
    Symbol.for("crm.event-log.drain-compartilhado")
  ];
});
afterEach(() => vi.useRealTimers());

describe("drenarCompartilhado", () => {
  it("cinquenta pedidos simultâneos viram duas rodadas, nunca duas ao mesmo tempo", async () => {
    let ativos = 0;
    let pico = 0;
    drenar.mockImplementation(async () => {
      pico = Math.max(pico, ++ativos);
      await new Promise((r) => setTimeout(r, 5));
      ativos--;
      return resumo(1);
    });
    await Promise.all(Array.from({ length: 50 }, () => drenarCompartilhado(admin)));
    expect(drenar).toHaveBeenCalledTimes(2);
    expect(pico).toBe(1);
  });

  it("quem chega no meio espera a rodada SEGUINTE, não a que já leu a fila", async () => {
    const abertos = drenosManuais();
    const primeiro = drenarCompartilhado(admin);
    const segundo = drenarCompartilhado(admin);
    abertos[0]!.ok(resumo(1));
    await expect(primeiro).resolves.toMatchObject({ done: 1 });
    await vi.waitFor(() => expect(abertos).toHaveLength(2));
    abertos[1]!.ok(resumo(7));
    await expect(segundo).resolves.toMatchObject({ done: 7 });
  });

  it("rodada que explode não derruba a seguinte nem trava a vez", async () => {
    const abertos = drenosManuais();
    const primeiro = drenarCompartilhado(admin);
    const segundo = drenarCompartilhado(admin);
    abertos[0]!.erro(new Error("banco caiu"));
    await expect(primeiro).rejects.toThrow("banco caiu");
    await vi.waitFor(() => expect(abertos).toHaveLength(2));
    abertos[1]!.ok(resumo(2));
    await expect(segundo).resolves.toMatchObject({ done: 2 });

    const terceiro = drenarCompartilhado(admin);
    expect(abertos).toHaveLength(3);
    abertos[2]!.ok(resumo(3));
    await expect(terceiro).resolves.toMatchObject({ done: 3 });
  });

  it("dreno que nunca volta perde a vez depois da janela", async () => {
    vi.useFakeTimers();
    const abertos = drenosManuais();
    void drenarCompartilhado(admin);
    void drenarCompartilhado(admin);
    expect(abertos).toHaveLength(1);
    vi.setSystemTime(Date.now() + DRENO_TRAVADO_MS + 1);
    const novo = drenarCompartilhado(admin);
    expect(abertos).toHaveLength(2);
    abertos[1]!.ok(resumo(4));
    await expect(novo).resolves.toMatchObject({ done: 4 });
  });
});
