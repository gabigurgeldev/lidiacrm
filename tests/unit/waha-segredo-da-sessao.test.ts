/**
 * O webhook do WAHA decifra o segredo da sessão uma vez a cada 5 minutos — e
 * não em toda entrega. Medido numa instalação real: ~98% das decifragens
 * falhavam (cifrado de chave antiga), um RPC perdido por evento.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  esquecerSegredosDasSessoes,
  segredoDaSessao,
  VALIDADE_DO_SEGREDO_MS,
} from "@/lib/waha/segredo-da-sessao";

function adminCom(resposta: () => Promise<unknown>) {
  const rpc = vi.fn(resposta);
  return { admin: { rpc } as never, rpc };
}

beforeEach(() => esquecerSegredosDasSessoes());

describe("segredoDaSessao", () => {
  it("decifra uma vez e reaproveita dentro da validade", async () => {
    const { admin, rpc } = adminCom(async () => ({ data: "segredo", error: null }));
    expect(await segredoDaSessao(admin, "s1", "\\xab")).toBe("segredo");
    expect(await segredoDaSessao(admin, "s1", "\\xab")).toBe("segredo");
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("guarda a recusa do pgcrypto (o caso caro) e devolve null", async () => {
    const { admin, rpc } = adminCom(async () => ({
      data: null,
      error: { code: "39000", message: "Wrong key or corrupt data" },
    }));
    expect(await segredoDaSessao(admin, "s1", "\\xab")).toBeNull();
    expect(await segredoDaSessao(admin, "s1", "\\xab")).toBeNull();
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("erro transitório do banco NÃO fica guardado (senão 5 min de webhook recusado)", async () => {
    const { admin, rpc } = adminCom(async () => ({
      data: null,
      error: { code: "PGRST000", message: "connection pool exhausted" },
    }));
    await segredoDaSessao(admin, "s1", "\\xab");
    await segredoDaSessao(admin, "s1", "\\xab");
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("exceção (rede) também não fica guardada", async () => {
    const { admin, rpc } = adminCom(async () => {
      throw new Error("fetch failed");
    });
    expect(await segredoDaSessao(admin, "s1", "\\xab")).toBeNull();
    await segredoDaSessao(admin, "s1", "\\xab");
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("trocar o segredo da sessão invalida na hora (o cifrado faz parte da chave)", async () => {
    const { admin, rpc } = adminCom(async () => ({ data: "x", error: null }));
    await segredoDaSessao(admin, "s1", "\\xab");
    await segredoDaSessao(admin, "s1", "\\xcd");
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("vence depois da validade", async () => {
    const { admin, rpc } = adminCom(async () => ({ data: "x", error: null }));
    let t = 1_000;
    await segredoDaSessao(admin, "s1", "\\xab", () => t);
    t += VALIDADE_DO_SEGREDO_MS + 1;
    await segredoDaSessao(admin, "s1", "\\xab", () => t);
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("sem cifrado não chama o banco", async () => {
    const { admin, rpc } = adminCom(async () => ({ data: "x", error: null }));
    expect(await segredoDaSessao(admin, "s1", null)).toBeNull();
    expect(rpc).not.toHaveBeenCalled();
  });
});
