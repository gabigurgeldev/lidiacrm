/**
 * UPDATE de mensagem que chega pelo Realtime: aplicar no cache ou reler?
 *
 * Cada mensagem enviada gera 2–3 UPDATEs de ack (enviada → entregue → lida), e
 * cada um relia a conversa aberta E a lista de conversas inteira, em cada aba
 * aberta. O ack só muda colunas de entrega — que o próprio evento já traz.
 *
 * A regra: as colunas de ENTREGA são copiadas do evento para a mensagem que já
 * está na tela. Se qualquer coluna de CONTEÚDO mudou (texto, mídia, edição,
 * remoção, metadata — onde mora a transcrição do áudio), a conversa é relida
 * como antes, porque a resposta da API pode moldar esses campos.
 * Mensagem que não está no cache também pede releitura.
 */
import type { Message } from "@/lib/types/messaging";

const COLUNAS_DE_ENTREGA = [
  "status",
  "ack",
  "error_code",
  "error_message",
  "delivered_at",
  "read_at",
  "external_id",
] as const satisfies ReadonlyArray<keyof Message>;

const COLUNAS_DE_CONTEUDO = [
  "body",
  "media_url",
  "media_mime",
  "media_storage_path",
  "edited_at",
  "revoked_at",
  "metadata",
] as const satisfies ReadonlyArray<keyof Message>;

interface Paginas {
  pages: Array<{ data: Message[] }>;
  pageParams: unknown[];
}

export interface ResultadoDaAtualizacao<T> {
  dados: T;
  precisaReler: boolean;
}

function igual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return a == b;
  if (typeof a === "object" && typeof b === "object") return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

export function aplicarAtualizacaoDeMensagem<T extends Paginas>(
  dados: T | undefined,
  novo: Partial<Message> | null | undefined,
): ResultadoDaAtualizacao<T | undefined> {
  if (!dados || !novo?.id) return { dados, precisaReler: true };

  let achou: Message | null = null;
  for (const pagina of dados.pages) {
    const m = pagina.data.find((x) => x.id === novo.id);
    if (m) {
      achou = m;
      break;
    }
  }
  if (!achou) return { dados, precisaReler: true };

  const mudouConteudo = COLUNAS_DE_CONTEUDO.some(
    (c) => c in novo && !igual(novo[c], achou![c]),
  );

  const patch: Partial<Message> = {};
  for (const c of COLUNAS_DE_ENTREGA) {
    if (c in novo && !igual(novo[c], achou[c])) {
      (patch as Record<string, unknown>)[c] = novo[c];
    }
  }
  if (Object.keys(patch).length === 0) return { dados, precisaReler: mudouConteudo };

  const atualizado = {
    ...dados,
    pages: dados.pages.map((p) => ({
      ...p,
      data: p.data.map((m) => (m.id === novo.id ? { ...m, ...patch } : m)),
    })),
  } as T;
  return { dados: atualizado, precisaReler: mudouConteudo };
}
