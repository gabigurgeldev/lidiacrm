/**
 * Nome, e-mail e último acesso de VÁRIOS usuários — com uma ida ao GoTrue, não N.
 *
 * ─── Por que existe ────────────────────────────────────────────────────────
 *
 * Não há tabela local com o nome da pessoa: `full_name` mora no
 * `user_metadata` do `auth.users`, que o PostgREST não expõe. Cada rota que
 * mostrava nome de membro fazia `Promise.all(ids.map(getUserById))` — uma
 * requisição HTTP ao endpoint admin do GoTrue POR PESSOA, todas ao mesmo tempo.
 * Numa VPS de 2 vCPU em que o GoTrue é o ponto de saturação conhecido
 * (2026-12-07: 22% de todo o tráfego do Kong era `/auth/v1/*`), a lista da
 * equipe de uma empresa com 15 atendentes era uma rajada de 15 requisições a
 * cada abertura de tela. O painel da plataforma já tinha medido o mesmo padrão
 * explodir: 300 vínculos → 214 respostas 504 em 12 s (`lib/admin/diretorio-auth.ts`).
 *
 * ─── O que faz ─────────────────────────────────────────────────────────────
 *
 *   - 0 ids: nada.
 *   - 1 id: `getUserById` — uma requisição, igual a antes, e mais barata que
 *     listar o diretório.
 *   - 2+ ids: `listUsers` paginado (`varrerDiretorio`), que PARA assim que
 *     todos os ids apareceram. Num self-host o diretório inteiro cabe numa
 *     página de 1000: é UMA requisição para a lista toda.
 *
 * ─── Falha ─────────────────────────────────────────────────────────────────
 *
 * Nunca lança. GoTrue indisponível devolve mapa VAZIO, com log — o chamador já
 * trata "sem nome" (o id é a verdade; o nome é cortesia). NÃO cai de volta no
 * fan-out: repetir N requisições contra um GoTrue que acabou de falhar é
 * exatamente a rajada que este arquivo existe para evitar. Só o teto de
 * páginas (diretório com dezenas de milhares de contas) volta ao `getUserById`,
 * porque ali o GoTrue está de pé e a lista é que é grande demais.
 *
 * LGPD: devolve só o que as telas de equipe já mostravam (nome, e-mail, último
 * acesso). Quem expõe menos (ex.: só o nome) projeta no chamador.
 */
import { logger } from "@/lib/logger";
import { projetarUsuario, varrerDiretorio, type UsuarioDoDiretorio } from "@/lib/admin/diretorio-auth";
import type { createAdminClient } from "@/lib/supabase/admin";

type AdminClient = ReturnType<typeof createAdminClient>;

export type UsuarioResumido = Pick<UsuarioDoDiretorio, "id" | "email" | "full_name" | "last_sign_in_at">;

async function umPorUm(admin: AdminClient, ids: string[]): Promise<Map<string, UsuarioResumido>> {
  const saida = new Map<string, UsuarioResumido>();
  // Sequencial de propósito: este caminho só roda com UM id, ou no teto de
  // páginas — e em nenhum dos dois uma rajada concorrente ajuda alguém.
  for (const id of ids) {
    try {
      const { data, error } = await admin.auth.admin.getUserById(id);
      if (error || !data?.user) {
        // O supabase-js NÃO lança em 403/404/504 — é este ramo que pega.
        if (error) logger.warn("[usuarios-por-id] getUserById falhou", { user_id: id, erro: error.message });
        continue;
      }
      saida.set(id, projetarUsuario(data.user as unknown as Parameters<typeof projetarUsuario>[0]));
    } catch (err) {
      logger.warn("[usuarios-por-id] getUserById lançou", {
        user_id: id,
        erro: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return saida;
}

export async function usuariosPorId(
  admin: AdminClient,
  ids: Iterable<string | null | undefined>,
): Promise<Map<string, UsuarioResumido>> {
  const unicos = [...new Set([...ids].filter((id): id is string => Boolean(id)))];
  if (unicos.length === 0) return new Map();
  if (unicos.length === 1) return umPorUm(admin, unicos);

  let varredura: Awaited<ReturnType<typeof varrerDiretorio>>;
  try {
    varredura = await varrerDiretorio(admin, new Set(unicos));
  } catch (err) {
    logger.warn("[usuarios-por-id] listUsers lançou — seguindo sem nomes", {
      usuarios: unicos.length,
      erro: err instanceof Error ? err.message : String(err),
    });
    return new Map();
  }

  if (varredura.ok) return varredura.usuarios;
  if (varredura.motivo === "teto_atingido") return umPorUm(admin, unicos);

  logger.warn("[usuarios-por-id] GoTrue indisponível — seguindo sem nomes", {
    usuarios: unicos.length,
    detalhe: varredura.detalhe,
  });
  return new Map();
}
