import { recoverStuckMessages } from "@/app/api/v1/cron/recover-stuck-messages/route";
import { criarDisparoDb } from "@/lib/bulk-send/db";
import { enviarUmDoDisparo } from "@/lib/bulk-send/enviar";
import { houveEfeito as lembreteTeveEfeito, rodarLembretes } from "@/lib/agenda/lembrete/motor";
import { portasDoLembrete } from "@/lib/agenda/lembrete/supabase";
import { houveEfeito, rodarTiqueDeDisparo } from "@/lib/bulk-send/motor";
import { idsDoContatoEGemeos } from "@/lib/channels/contato-por-telefone";
import { drenarCompartilhado } from "@/lib/event-log/drain-compartilhado";
import { ensureHandlersRegistered } from "@/lib/event-log/register-handlers";
import { createSupabaseFollowupGateDb } from "@/lib/followup/agent-followup-gate";
import { inboundEhDestaPergunta } from "@/lib/followup/aplicar-inbound";
import {
  aplicarRespostaInbound,
  createSupabaseAdminClient,
  runFollowupTick,
  type FollowupJobRequest,
  type TickDeps,
} from "@/lib/followup/engine";
import { enviarTextoFixoPendente } from "@/lib/followup/enviar-texto-fixo";
import type { EnrollmentRow } from "@/lib/followup/node-handlers";
import { createSupabaseSilenceSweepDb, runSilenceSweep } from "@/lib/followup/silence-sweep";
import { logger } from "@/lib/logger";
import {
  houveEfeito as agendamentoTeveEfeito,
  rodarAgendamentos,
} from "@/lib/mensagem-agendada/motor";
import { portasDoSupabase } from "@/lib/mensagem-agendada/supabase";
import { runRoutingWorker } from "@/lib/routing/worker";
import { createAdminClient } from "@/lib/supabase/admin";
import type { SupabaseClient } from "@supabase/supabase-js";

export type ResultadoDeTarefa = {
  id: string;
  ok: boolean;
  detalhe?: string;
};

async function enfileirarFollowup(job: FollowupJobRequest): Promise<void> {
  const admin = createAdminClient();
  const { error } = await admin.from("job_queue").insert({
    organization_id: job.organization_id,
    contact_id: job.contact_id,
    kind: "followup_turn",
    payload: job.payload,
  });
  if (error) throw new Error(error.message);
}

/**
 * O claim do worker só pega `next_eval_at <= agora`. `match_reply` estaciona
 * com 15 min de graça — o SIM do lead chega ANTES disso e o relógio passava
 * batido. Aqui lemos a última inbound (gêmeos de telefone inclusive) e
 * avançamos quem já respondeu.
 */
async function aplicarRespostasQueChegaram(admin: SupabaseClient, deps: TickDeps): Promise<number> {
  const { data, error } = await admin
    .from("followup_enrollments")
    .select("*")
    .in("status", ["waiting_reply"])
    .limit(40);
  if (error) throw new Error(error.message);
  let n = 0;
  for (const row of data ?? []) {
    const enrollment = row as EnrollmentRow;
    const ids = await idsDoContatoEGemeos(admin, enrollment.organization_id, enrollment.contact_id);
    const { data: msg, error: msgErr } = await admin
      .from("messages")
      .select("body, sent_at")
      .eq("organization_id", enrollment.organization_id)
      .in("contact_id", ids)
      .eq("direction", "inbound")
      .order("sent_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (msgErr) throw new Error(msgErr.message);
    const texto = typeof msg?.body === "string" ? msg.body.trim() : "";
    if (!texto) continue;
    const enviada = typeof msg?.sent_at === "string" ? msg.sent_at : "";
    if (enviada && !inboundEhDestaPergunta(enviada, enrollment.updated_at)) continue;
    await aplicarRespostaInbound(deps, enrollment, texto);
    n++;
  }
  return n;
}

/**
 * Roda as tarefas de minuto neste processo — sem depender do crontab da VPS
 * nem do cron pago da Vercel.
 */
export async function executarTickDoRelogio(): Promise<{
  tarefas: ResultadoDeTarefa[];
  mexeu: boolean;
}> {
  const admin = createAdminClient();
  const tarefas: ResultadoDeTarefa[] = [];
  let mexeu = false;

  const uma = async (id: string, fn: () => Promise<unknown>): Promise<void> => {
    try {
      const r = await fn();
      tarefas.push({ id, ok: true, detalhe: r === undefined ? undefined : JSON.stringify(r).slice(0, 400) });
    } catch (err) {
      const detalhe = err instanceof Error ? err.message : String(err);
      logger.warn("[relogio] tarefa falhou", { id, error: detalhe });
      tarefas.push({ id, ok: false, detalhe });
    }
  };

  await uma("event-log-drain", async () => {
    ensureHandlersRegistered();
    const summary = await drenarCompartilhado(admin);
    if (summary.done > 0 || summary.failed > 0 || summary.dead > 0) mexeu = true;
    return summary;
  });

  await uma("followup-flow-worker", async () => {
    const deps: TickDeps = {
      db: createSupabaseAdminClient(admin),
      clock: () => new Date(),
      enqueueJob: enfileirarFollowup,
    };
    const acordados = await aplicarRespostasQueChegaram(admin, deps);
    if (acordados > 0) {
      mexeu = true;
      // Sem esta linha o SIM que a ingestão do canal gravou e o Hobby não
      // processou some
      // do radar — o sintoma é "Aguardando resposta" com mensagem na inbox.
      logger.info("[relogio] follow-up avancou por resposta inbound", { acordados });
    }
    const summary = await runFollowupTick(deps);
    if (
      summary.claim_falhou ||
      summary.claimed ||
      summary.advanced ||
      summary.scheduled ||
      summary.failed ||
      summary.dead
    ) {
      mexeu = true;
    }
    try {
      const sweep = await runSilenceSweep({
        db: createSupabaseSilenceSweepDb(admin),
        gateDb: createSupabaseFollowupGateDb(admin),
        clock: () => new Date(),
      });
      if (sweep.enrolled || sweep.pointers_gated_out || sweep.skipped_existing) mexeu = true;
    } catch (err) {
      logger.warn("[relogio] silence sweep falhou", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    const enviados = await enviarTextoFixoPendente(admin);
    if (enviados > 0) mexeu = true;
    return summary;
  });

  await uma("routing-worker", async () => {
    const summary = await runRoutingWorker();
    return summary;
  });

  await uma("recover-stuck-messages", async () => {
    const summary = await recoverStuckMessages(admin, new Date(), "relogio");
    if (summary.failed > 0) mexeu = true;
    return summary;
  });

  await uma("bulk-send-worker", async () => {
    // Orçamento MENOR que o do cron dedicado (40s): aqui o tique divide a
    // requisição com quatro outras tarefas, e estourar o tempo do relógio
    // inteiro por causa do disparo faria as outras pararem de rodar. O que
    // sobra fica em `next_send_at` — a campanha é o cursor, nada se perde.
    const resumo = await rodarTiqueDeDisparo({
      db: criarDisparoDb(admin),
      relogio: () => new Date(),
      dormir: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      enviar: enviarUmDoDisparo,
      orcamentoMs: 10_000,
    });
    if (houveEfeito(resumo)) mexeu = true;
    return resumo;
  });

  // ANTES das mensagens agendadas: o lembrete só enfileira, e quem envia é a
  // tarefa de baixo — na mesma ordem, o lembrete devido sai no mesmo tique.
  await uma("agenda-lembretes", async () => {
    const resumo = await rodarLembretes(portasDoLembrete(admin), new Date());
    if (lembreteTeveEfeito(resumo)) mexeu = true;
    return resumo;
  });

  await uma("scheduled-messages", async () => {
    // Lote menor que o do cron dedicado: aqui divide o tique com as outras.
    const resumo = await rodarAgendamentos(portasDoSupabase(admin), new Date(), 10);
    if (agendamentoTeveEfeito(resumo)) mexeu = true;
    return resumo;
  });

  return { tarefas, mexeu };
}
