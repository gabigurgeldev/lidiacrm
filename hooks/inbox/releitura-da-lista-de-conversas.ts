import type { QueryClient } from "@tanstack/react-query";

/**
 * Janela da lista de conversas: mais longa que a do hilo (600 ms) porque a
 * lista é a leitura mais cara do inbox, e uma mensagem recebida chega aqui por
 * DOIS canais — o INSERT em `messages` (conversa aberta) e o UPDATE em
 * `conversations` (`last_message_at`, não lidas). 2 s ainda lê como imediato
 * para quem olha a lista.
 */
export const JANELA_DA_LISTA_DE_CONVERSAS_MS = 2_000;

/**
 * UMA janela por QueryClient, compartilhada pelos dois canais.
 *
 * Cada hook tinha a sua `useInvalidacaoAgrupada`, e duas janelas independentes
 * são duas releituras da lista inteira por mensagem, vezes cada aba aberta.
 * Aqui o primeiro evento de qualquer canal abre a janela e os seguintes só
 * entram nela — não é debounce, pelo mesmo motivo de `useInvalidacaoAgrupada`:
 * numa org movimentada o fluxo nunca para.
 *
 * Disparar depois de a tela desmontar é inofensivo: `invalidateQueries` sem
 * observador só marca a consulta como velha.
 */
const timers = new WeakMap<QueryClient, ReturnType<typeof setTimeout>>();

export function agendarReleituraDaListaDeConversas(
  qc: QueryClient,
  janelaMs: number = JANELA_DA_LISTA_DE_CONVERSAS_MS,
): void {
  if (timers.has(qc)) return;
  timers.set(
    qc,
    setTimeout(() => {
      timers.delete(qc);
      qc.invalidateQueries({ queryKey: ["conversations"] });
    }, janelaMs),
  );
}
