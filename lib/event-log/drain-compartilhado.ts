/**
 * UM DRENO POR VEZ NESTE PROCESSO — quem chega no meio pega carona no próximo.
 *
 * Cada mensagem de WhatsApp que entra pede um dreno da fila (`kick-local-pipeline`)
 * para que o fluxo responda na hora, sem esperar o cron. Com a fila curta isso é
 * barato. Com a fila LONGA era um colapso: todo dreno lê os mesmos 50 eventos
 * mais antigos, um ganha cada linha e os outros gastam uma ida ao banco para
 * perder. Medido numa VPS real de 2 vCPU em 2026-12-28, ao voltar de 34 h
 * desligada: até 49 drenos iniciados por minuto, 10.160 reivindicações perdidas
 * contra 3.476 ganhas em 8 minutos, CPU a 100% por duas horas e o CRM fora do ar
 * — e, quanto mais lento ficava cada dreno, mais deles se empilhavam.
 *
 * A regra: um roda; os que chegarem enquanto ele roda dividem UMA rodada
 * seguinte. Ela não é economia opcional: o evento que motivou o pedido pode ter
 * nascido depois da leitura do dreno em curso, então devolver a promessa ATUAL
 * diria "drenado" sobre um evento que ninguém olhou.
 *
 * Vale por processo. App e worker continuam podendo disputar a mesma linha — a
 * reivindicação otimista de `drainEventLog` cobre isso, e são dois, não cinquenta.
 *
 * O estado mora em `globalThis` porque o Next pode carregar este módulo mais de
 * uma vez no mesmo processo (uma por pacote de rota); uma variável de módulo
 * daria uma trava por rota, e o webhook e o cron voltariam a se empilhar.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { drainEventLog, type DrainSummary } from "@/lib/event-log/drain";

/**
 * Um dreno mais velho que isto não segura mais a vez. Um handler que nunca
 * retorna (serviço externo sem timeout) pararia a fila do processo inteiro. É a
 * mesma janela em que `drainEventLog` considera órfão o evento em `processing`.
 */
export const DRENO_TRAVADO_MS = 10 * 60 * 1000;

interface Estado {
  atual: Promise<DrainSummary> | null;
  iniciadoEm: number;
  proximo: Promise<DrainSummary> | null;
}

const CHAVE = Symbol.for("crm.event-log.drain-compartilhado");

function estado(): Estado {
  const g = globalThis as unknown as Record<symbol, Estado | undefined>;
  return (g[CHAVE] ??= { atual: null, iniciadoEm: 0, proximo: null });
}

function iniciar(e: Estado, admin: SupabaseClient): Promise<DrainSummary> {
  e.iniciadoEm = Date.now();
  const rodada: Promise<DrainSummary> = drainEventLog(admin).finally(() => {
    if (e.atual === rodada) e.atual = null;
  });
  e.atual = rodada;
  return rodada;
}

export function drenarCompartilhado(admin: SupabaseClient): Promise<DrainSummary> {
  const e = estado();

  if (e.atual && Date.now() - e.iniciadoEm > DRENO_TRAVADO_MS) {
    e.atual = null;
    e.proximo = null;
  }

  // `proximo` antes de `atual`: entre o fim de um e o começo do outro há um
  // instante com `atual` vazio, e quem chegasse ali abriria um segundo dreno.
  if (e.proximo) return e.proximo;
  if (!e.atual) return iniciar(e, admin);

  const proximo: Promise<DrainSummary> = e.atual
    .then(
      () => undefined,
      // O erro é de quem pediu aquela rodada; esta roda do mesmo jeito.
      () => undefined,
    )
    .then(() => {
      if (e.proximo === proximo) e.proximo = null;
      return iniciar(e, admin);
    });
  e.proximo = proximo;
  return proximo;
}
