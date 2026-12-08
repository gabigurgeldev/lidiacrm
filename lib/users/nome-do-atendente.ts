/**
 * O nome de quem atende — e a declaração de quando ele não pode ser resolvido.
 *
 * ## O defeito que este arquivo existe para consertar
 *
 * A tool MCP `crm_list_conversations` devolvia `assigned_to_user_name` e a rota
 * REST da MESMA listagem devolvia só o UUID: **a IA sabia o nome de quem estava
 * atendendo o cliente e a tela não.** Por isso nenhuma linha do inbox conseguia
 * dizer com quem a pessoa está falando.
 *
 * ## Por que não dá para reusar `resolveUserNames` direto na rota
 *
 * Ele funciona no MCP porque o `ctx.supabase` de lá é `createAdminClient()`. A
 * rota de conversas usa o client do REQUEST (anon key + JWT do usuário), e
 * `supabase.auth.admin.getUserById` fala com o endpoint admin do GoTrue, que
 * responde **403 `not_admin`** para esse token. Medido: o supabase-js **não
 * lança** nesse caso — devolve `{ data: { user: null }, error }` —, então o
 * `catch` do helper nem dispara e a função entrega `null` para TODOS os nomes,
 * calada. Seria um badge que nunca mostra nome, sem nenhum erro em lugar nenhum.
 *
 * ## E por que o client dos DADOS não muda
 *
 * A tentação é passar o admin client para o handler inteiro. Isso desligaria o
 * eixo 5 de governança em silêncio: `listConversationsHandler` não tem filtro de
 * escopo próprio — só `.eq("organization_id", ...)` — e quem restringe um `agent`
 * a `own`/`own_and_unassigned` é EXCLUSIVAMENTE a policy `conversations_select`,
 * que o service role bypassa. O admin client entra aqui e **só** aqui, para o
 * nome, com a org resolvida de fonte confiável pelo chamador.
 *
 * ## Sem service role, o `null` é DECLARADO
 *
 * Mesma escolha de `/api/v1/team/assignable`: num self-host sem
 * `SUPABASE_SERVICE_ROLE_KEY` o campo vem `null` porque **decidimos**, com log,
 * não porque uma chamada falhou sem ninguém ver. A tela cai no rótulo genérico e
 * continua dizendo que há um responsável — o `assigned_to_user_id` é a verdade; o
 * nome é a cortesia.
 *
 * LGPD: expõe SÓ `full_name`. Nunca e-mail, telefone, `user_metadata` inteiro ou
 * qualquer outro dado do usuário — o mesmo mínimo que `team/assignable` expõe.
 */
import { isServiceRoleConfigured } from "@/lib/audit";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";

import { usuariosPorId } from "./usuarios-por-id";

/**
 * Custo: UMA requisição ao GoTrue para todos os ids (`usuariosPorId` — `listUsers`
 * paginado). Antes era uma por id único, todas concorrentes: medido em
 * 127.0.0.1, ~60ms para 1, ~350ms para 10, ~1,2s para 50. O conserto de fundo
 * continua sendo desnormalizar o nome na linha (o repo já faz isso em
 * `conversation_notes.created_by_name` e `conversations.assigned_to_user_name`).
 */
export async function nomesDosAtendentes(
  userIds: Array<string | null | undefined>,
): Promise<Map<string, string | null>> {
  const unicos = [...new Set(userIds.filter((id): id is string => Boolean(id)))];
  if (unicos.length === 0) return new Map();

  if (!isServiceRoleConfigured()) {
    // Declarado, não acidental: uma linha de log por leitura degradada, e o
    // chamador recebe um mapa VAZIO (não um mapa de nulls), para nunca confundir
    // "não consegui ler" com "esse atendente não tem nome".
    logger.info("[nome-do-atendente] sem service role: o nome do atendente não é resolvido", {
      atendentes: unicos.length,
    });
    return new Map();
  }

  // `usuariosPorId` nunca lança e loga a própria falha (o supabase-js NÃO lança
  // em 403 not_admin / GoTrue fora do ar — o ramo de erro de lá é que pega). Id
  // que não voltou vira `null`, como antes: "não consegui ler esse".
  const usuarios = await usuariosPorId(createAdminClient(), unicos);
  return new Map(unicos.map((id) => [id, usuarios.get(id)?.full_name ?? null] as const));
}
