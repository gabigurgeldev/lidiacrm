/**
 * Carregador reutilizável de atendentes elegíveis (G5-02/G5-03 → G6-01/INB-12).
 *
 * A lógica de "quem pode receber uma conversa agora" (disponível ∧ dentro do
 * horário) vivia inline no worker de roteamento. G6-01 unifica: o
 * mesmo cálculo alimenta o worker (cron), o handoff v2 (crm_request_human_handoff)
 * e o crm_get_queue_status — UM algoritmo, não três divergentes.
 *
 * O client é injetado (worker passa admin; tools MCP passam ctx.supabase admin),
 * mantendo a org-scoping explícita em toda query (service role bypassa RLS).
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { isAttendantEligible, isWithinSchedule, nextScheduleOpening, OPEN_LOAD_STATUSES } from "./eligibility";
import type { RoutingCandidate } from "./decide";
import { availabilityScheduleSchema } from "@/lib/schemas/routing";

/** Elegíveis = disponíveis ∧ dentro do horário (sem teto de carga — ver eligibility.ts). */
export async function loadEligibleAttendants(
  supabase: SupabaseClient,
  organizationId: string,
  now: Date,
): Promise<RoutingCandidate[]> {
  return (await loadRoutingPool(supabase, organizationId, now)).eligibles;
}

export interface RoutingPool {
  eligibles: RoutingCandidate[];
  /**
   * Quando alguém que está disponível, mas FORA DO HORÁRIO, entra
   * na próxima janela. `null` = não há quem esteja só esperando o horário
   * (ninguém disponível, ou já há elegível agora).
   *
   * É o que permite ao worker esperar o fim do almoço em vez de desistir — ver
   * `nextScheduleOpening`.
   */
  nextOpeningAt: Date | null;
}

/** Os elegíveis de agora e, se não houver, quando o primeiro volta do horário. */
export async function loadRoutingPool(
  supabase: SupabaseClient,
  organizationId: string,
  now: Date,
): Promise<RoutingPool> {
  const { data: avail } = await supabase
    .from("attendant_availability")
    .select("user_id, schedule")
    .eq("organization_id", organizationId)
    .eq("is_available", true);

  const rows = (avail ?? []) as Array<{ user_id: string; schedule: unknown }>;
  if (rows.length === 0) return { eligibles: [], nextOpeningAt: null };

  const userIds = rows.map((r) => r.user_id);

  // Carga atual: conversas abertas atribuídas, contadas por dono (1 query).
  const { data: openConvs } = await supabase
    .from("conversations")
    .select("assigned_to_user_id")
    .eq("organization_id", organizationId)
    .in("assigned_to_user_id", userIds)
    .in("status", OPEN_LOAD_STATUSES as unknown as string[]);
  const loadByUser = new Map<string, number>();
  for (const c of (openConvs ?? []) as Array<{ assigned_to_user_id: string | null }>) {
    if (c.assigned_to_user_id) {
      loadByUser.set(c.assigned_to_user_id, (loadByUser.get(c.assigned_to_user_id) ?? 0) + 1);
    }
  }

  // Última atribuição recebida (rodízio real, sem coluna de estado).
  //
  // UMA linha por atendente, e não o histórico inteiro: a versão anterior
  // trazia todos os eventos de todos os disponíveis para usar só o primeiro de
  // cada um — a cada rodada do worker, numa tabela que só cresce, e cortada
  // pelo teto de linhas do PostgREST (quem recebeu muito "escondia" a última
  // vez dos outros). `limit(1)` por pessoa anda no índice
  // `(organization_id, to_user_id, created_at desc)` (migration 0257).
  const ultimas = await Promise.all(
    userIds.map((userId) =>
      supabase
        .from("conversation_assignment_events")
        .select("to_user_id, created_at")
        .eq("organization_id", organizationId)
        .eq("to_user_id", userId)
        .order("created_at", { ascending: false })
        .limit(1),
    ),
  );
  const lastAssignedByUser = new Map<string, number>();
  for (const { data } of ultimas) {
    const e = ((data ?? []) as Array<{ to_user_id: string | null; created_at: string }>)[0];
    if (e?.to_user_id && !lastAssignedByUser.has(e.to_user_id)) {
      lastAssignedByUser.set(e.to_user_id, new Date(e.created_at).getTime());
    }
  }

  const candidates: RoutingCandidate[] = [];
  let nextOpeningAt: Date | null = null;
  for (const r of rows) {
    const currentLoad = loadByUser.get(r.user_id) ?? 0;
    const schedule = availabilityScheduleSchema.parse(r.schedule ?? {});
    const eligible = isAttendantEligible({ isAvailable: true, schedule }, now);
    if (eligible) {
      candidates.push({
        userId: r.user_id,
        currentLoad,
        lastAssignedAt: lastAssignedByUser.get(r.user_id) ?? null,
      });
    } else if (!isWithinSchedule(schedule, now)) {
      // Só o horário a impede (não há mais teto de carga — ver eligibility.ts).
      const abre = nextScheduleOpening(schedule, now);
      if (abre !== null && (nextOpeningAt === null || abre < nextOpeningAt)) nextOpeningAt = abre;
    }
  }
  return { eligibles: candidates, nextOpeningAt: candidates.length > 0 ? null : nextOpeningAt };
}
