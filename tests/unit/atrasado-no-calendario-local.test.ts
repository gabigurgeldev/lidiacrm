/**
 * "Atrasado" é passar do dia previsto no calendário de quem olha — não no de UTC.
 * Às 22h de Brasília já é amanhã em UTC, e o card previsto para hoje virava
 * "atrasado" à noite.
 */
import { describe, expect, it } from "vitest";

import { previsaoDeFechamento } from "@/components/kanban/KanbanCard";
import { applyFilters, hojeNoCalendarioLocal } from "@/lib/kanban/filters";
import type { Lead } from "@/lib/types/leads";

// Construído no relógio LOCAL: 22h do dia 8, seja qual for o fuso da máquina.
const NOITE_DO_DIA_8 = new Date(2026, 11, 8, 22, 30);

describe("hojeNoCalendarioLocal", () => {
  it("é o dia do relógio local, mesmo quando em UTC já virou", () => {
    expect(hojeNoCalendarioLocal(NOITE_DO_DIA_8)).toBe("2026-12-08");
    expect(hojeNoCalendarioLocal(new Date(2026, 0, 3, 0, 5))).toBe("2026-01-03");
  });

  it("card previsto para hoje não está atrasado à noite", () => {
    expect(previsaoDeFechamento("2026-12-08", NOITE_DO_DIA_8)?.atrasada).toBe(false);
    expect(previsaoDeFechamento("2026-12-07", NOITE_DO_DIA_8)?.atrasada).toBe(true);
  });

  it("filtro 'só atrasados' não inclui o lead de hoje à noite", () => {
    const lead = (id: string, expected_close_date: string) =>
      ({ id, status: "open", expected_close_date, title: id, tags: [] }) as unknown as Lead;
    const r = applyFilters(
      [lead("hoje", "2026-12-08"), lead("ontem", "2026-12-07")],
      { overdueOnly: true } as never,
      NOITE_DO_DIA_8,
    );
    expect(r.map((l) => l.id)).toEqual(["ontem"]);
  });
});
