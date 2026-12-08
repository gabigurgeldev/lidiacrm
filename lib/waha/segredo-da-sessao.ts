/**
 * Segredo HMAC da sessão WAHA, decifrado UMA vez a cada 5 minutos.
 *
 * As duas rotas de webhook do WAHA decifravam `webhook_secret_encrypted` com
 * `fn_decrypt_oauth` em TODA entrega — mensagem, ack, presença. Medido numa
 * instalação real: 1.083 de 1.107 chamadas em 6 h falhavam (cifrado gravado com
 * uma chave antiga), e cada falha ainda era um RPC ao banco e um 500 no log do
 * PostgREST, por evento.
 *
 * O cache guarda também o resultado NEGATIVO: falha de decifrar é estável (a
 * chave não muda sozinha), e é exatamente o caso que custava caro. A chave do
 * cache inclui o próprio cifrado, então trocar o segredo da sessão invalida a
 * entrada na hora — sem esperar o prazo.
 *
 * Nada aqui decide autenticação: quem decide é `authenticateWahaWebhook`, com
 * o mesmo `null` de antes quando o segredo não pode ser lido.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export const VALIDADE_DO_SEGREDO_MS = 5 * 60 * 1000;

/** Teto de entradas: uma por sessão; o teto só protege contra crescimento sem limite. */
const MAX_ENTRADAS = 1000;

interface Entrada {
  segredo: string | null;
  expiraEm: number;
}

const cache = new Map<string, Entrada>();

export async function segredoDaSessao(
  admin: SupabaseClient,
  sessaoId: string,
  cifrado: string | null | undefined,
  agora: () => number = Date.now,
): Promise<string | null> {
  if (!cifrado) return null;
  const chave = `${sessaoId}:${cifrado}`;
  const guardado = cache.get(chave);
  if (guardado && guardado.expiraEm > agora()) return guardado.segredo;

  let segredo: string | null = null;
  let estavel = true;
  try {
    const dec = await admin.rpc("fn_decrypt_oauth", { ciphertext: cifrado });
    if (!dec.error && typeof dec.data === "string") segredo = dec.data;
    // Só a recusa do pgcrypto ("Wrong key or corrupt data", SQLSTATE 39000) é
    // estável. Qualquer outro erro — pool esgotado, banco reiniciando — não
    // pode virar 5 minutos de webhook recusado.
    else if (dec.error) estavel = ehChaveRecusada(dec.error);
  } catch {
    // Exceção é rede/banco fora do ar, não chave errada: não fica guardada,
    // para a próxima entrega tentar de novo.
    estavel = false;
  }

  if (estavel) {
    if (cache.size >= MAX_ENTRADAS) cache.clear();
    cache.set(chave, { segredo, expiraEm: agora() + VALIDADE_DO_SEGREDO_MS });
  }
  return segredo;
}

function ehChaveRecusada(erro: { code?: string; message?: string }): boolean {
  return erro.code === "39000" || /wrong key|corrupt data/i.test(erro.message ?? "");
}

/** Só para teste. */
export function esquecerSegredosDasSessoes(): void {
  cache.clear();
}
