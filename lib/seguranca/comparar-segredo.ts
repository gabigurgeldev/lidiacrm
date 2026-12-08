/**
 * Comparação de segredo em tempo constante.
 *
 * `===` e `Array.includes` param no primeiro caractere diferente: o tempo de
 * resposta vaza quanto do segredo o chamador já acertou. As rotas de cron são
 * públicas (o domínio as expõe) e protegidas só por um Bearer, então a
 * comparação é feita sobre o SHA-256 dos dois lados — mesmo tamanho sempre,
 * sem vazar nem o comprimento — com `timingSafeEqual`.
 */
import { createHash, timingSafeEqual } from "node:crypto";

function digest(valor: string): Buffer {
  return createHash("sha256").update(valor, "utf8").digest();
}

export function igualEmTempoConstante(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

/**
 * `true` se `fornecido` é um dos `aceitos`. Fail-closed: lista vazia ou
 * fornecido vazio nunca passam. Percorre a lista inteira sem atalho, para o
 * tempo não dizer qual dos segredos bateu.
 */
export function segredoAceito(
  fornecido: string | null | undefined,
  aceitos: ReadonlyArray<string | null | undefined>,
): boolean {
  if (!fornecido) return false;
  let bateu = false;
  for (const s of aceitos) {
    if (!s) continue;
    if (igualEmTempoConstante(fornecido, s)) bateu = true;
  }
  return bateu;
}
