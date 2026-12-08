/**
 * Toda rota de cron compara o Bearer em TEMPO CONSTANTE.
 *
 * As 28 rotas de `app/api/v1/cron/` conferiam o segredo com `===` ou
 * `Array.includes` — comparação que para no primeiro caractere diferente. As
 * rotas são públicas (o domínio as expõe), então o helper único
 * `lib/seguranca/comparar-segredo.ts` é a régua, e esta varredura reprova a
 * volta do padrão antigo em rota nova ou editada.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { igualEmTempoConstante, segredoAceito } from "@/lib/seguranca/comparar-segredo";

const RAIZ = join(process.cwd(), "app/api/v1/cron");

function rotasDeCron(): string[] {
  return readdirSync(RAIZ)
    .map((d) => join(RAIZ, d, "route.ts"))
    .filter((p) => {
      try {
        return statSync(p).isFile();
      } catch {
        return false;
      }
    });
}

describe("comparar-segredo", () => {
  it("compara por conteúdo, inclusive tamanhos diferentes", () => {
    expect(igualEmTempoConstante("abc", "abc")).toBe(true);
    expect(igualEmTempoConstante("abc", "abd")).toBe(false);
    expect(igualEmTempoConstante("abc", "abcd")).toBe(false);
  });

  it("segredoAceito é fail-closed", () => {
    expect(segredoAceito("x", [])).toBe(false);
    expect(segredoAceito("", ["", "x"])).toBe(false);
    expect(segredoAceito(null, ["x"])).toBe(false);
    expect(segredoAceito("x", ["", "y", "x"])).toBe(true);
  });
});

describe("rotas de cron", () => {
  const rotas = rotasDeCron();

  it("existem rotas para varrer (a varredura não está cega)", () => {
    expect(rotas.length).toBeGreaterThan(20);
  });

  it.each(rotas.map((p) => [p.replace(process.cwd(), "")]))("%s usa o helper", (rel) => {
    const src = readFileSync(join(process.cwd(), rel), "utf8");
    expect(src, "comparação com includes/=== reprova").not.toMatch(
      /\.includes\(provided\)|===\s*`Bearer|authorization"\)\s*===/,
    );
    expect(src).toMatch(/segredoAceito\(|igualEmTempoConstante\(/);
  });
});
