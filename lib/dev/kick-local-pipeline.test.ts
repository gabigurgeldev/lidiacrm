import { describe, it, expect, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

vi.mock("@/lib/event-log/drain-compartilhado", () => ({
  drenarCompartilhado: vi.fn(async () => ({ drained: 0 })),
}));
vi.mock("@/lib/event-log/register-handlers", () => ({
  ensureHandlersRegistered: vi.fn(),
}));

import { kickLocalPipeline, TETO_DE_ESPERA_DO_DRENO_MS } from "@/lib/dev/kick-local-pipeline";
import { drenarCompartilhado } from "@/lib/event-log/drain-compartilhado";

describe("kickLocalPipeline", () => {
  it("não propaga erro do tick do contato (contrato: nunca 5xx no webhook)", async () => {
    const admin = {
      from: () => ({
        select: () => ({
          eq: () => ({
            in: () => {
              throw new Error("boom do mock");
            },
          }),
        }),
      }),
    } as unknown as SupabaseClient;

    await expect(
      kickLocalPipeline(admin, {
        organizationId: "org",
        contactId: "contact",
      }),
    ).resolves.toBeUndefined();
  });

  it("dreno que não volta não prende o webhook para sempre", async () => {
    // Automação que chama a captação da própria instalação roda DENTRO do dreno
    // que a captação esperaria: sem teto, um espera o outro.
    vi.useFakeTimers();
    try {
      vi.mocked(drenarCompartilhado).mockReturnValueOnce(new Promise(() => {}));
      const kick = kickLocalPipeline({} as unknown as SupabaseClient);
      await vi.advanceTimersByTimeAsync(TETO_DE_ESPERA_DO_DRENO_MS);
      await expect(kick).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
