/**
 * As definições aprovadas do canal INTERMEDIADO — listar, sincronizar, criar.
 *
 * ─── Por que uma rota nova, e não a de sempre ──────────────────────────────
 *
 * `/api/v1/channels/templates` resolve a conexão por `metaSessionForOrg` e lê
 * `wabaId`. Numa instalação que só tem o canal intermediado, isso devolve lista
 * VAZIA — e o operador conclui que não tem nenhuma definição aprovada quando
 * tem várias. Foi exatamente o que aconteceu: o seletor do inbox dizia "nenhum
 * modelo aprovado ainda" para uma conta cheia deles.
 *
 * A rota de lá continua intacta. Fundir as duas exigiria mexer no caminho do
 * canal oficial, que funciona, para servir um canal que ele não conhece.
 *
 * ─── Tudo passa pelo seam ──────────────────────────────────────────────────
 *
 * Esta rota não sabe com QUEM fala: pede o adapter da sessão e chama
 * `adapter.templates`. Quem não implementa devolve 501, e nenhum nome de
 * provider aparece aqui — o `lint:channels` reprovaria.
 *
 * ─── O espelho carrega a conexão de origem (migration 0144) ───────────────
 *
 * `channel_session_id` é o que permite responder "o que posso usar NESTA
 * conexão?". Sem ele, dois números do mesmo provider dividiriam a mesma lista.
 *
 * ─── `?canal_id=` — e por que ele não podia faltar ─────────────────────────
 *
 * Sem ele, a rota respondia SEMPRE pela conexão que `findPartnerSession` acha,
 * que é presa a UM provider (`PARTNER_CHANNEL_PROVIDER`). Duas consequências,
 * e as duas apareceram ao mesmo tempo quando os blocos de fluxo passaram a
 * mandar por modelo: uma organização com duas conexões de parceiro via só a
 * lista da primeira, e uma organização cujo canal com definições aprovadas não
 * é aquele provider recebia 404 — "nenhuma conexão de parceiro ativa" — tendo
 * modelos aprovados de sobra.
 *
 * Com `canal_id`, quem decide é a CONEXÃO que o operador escolheu, e o teto
 * passa a ser o honesto: se o adapter daquela conexão não gerencia definições,
 * a resposta é 501, e não uma lista de outra conta.
 *
 * Sem o parâmetro, o comportamento é o de antes — nenhum chamador atual quebra.
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { loadAuthUser, resolveActiveOrg } from "@/lib/auth/server";
import { requireRole } from "@/lib/auth/require-role";
import type { ActiveOrg } from "@/lib/auth/types";
import {
  CHANNEL_SESSION_REF_COLUMNS,
  DEFAULT_CHANNEL_PROVIDER,
  getAdapter,
  resolveSessionRef,
  type ChannelProvider,
  type ChannelSessionRef,
} from "@/lib/channels";
import { ARCHIVED_AT } from "@/lib/channels/archived";
import { findPartnerSession } from "@/lib/channels/connect";
import { slotKey } from "@/lib/channels/meta/build-components";
import { deriveTemplateContract, describeAddress } from "@/lib/channels/meta/template-contract";
import { fonteDeTemplates } from "@/lib/channels/templates-fonte";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

interface Contexto {
  orgId: string;
  sessionId: string;
  sessionRef: string;
  provider: ChannelProvider;
}

/**
 * Resolve org + conexão + adapter, ou devolve a resposta de erro pronta.
 *
 * A conexão vem do banco e não do corpo: `organization_id` tirado do body é o
 * anti-pattern nº 10 da doutrina, e aqui daria a um tenant a lista do outro.
 */
async function contexto(
  requestId: string,
  canalId: string | null,
  opts: { exigeAdmin?: boolean } = {},
): Promise<{ ok: true; ctx: Contexto } | { ok: false; res: Response }> {
  let org: ActiveOrg | null;
  if (opts.exigeAdmin) {
    // Criar/sincronizar definição gasta cota e dispara revisão no provedor —
    // a mesma régua de `channels/templates` (admin). Ler a lista não.
    const gate = await requireRole("admin", { requestId });
    if (!gate.ok) return { ok: false, res: gate.response };
    org = gate.org;
  } else {
    const user = await loadAuthUser();
    if (!user) return { ok: false, res: fail("unauthenticated", "Faça login.", 401, { requestId }) };
    org = await resolveActiveOrg(user);
    if (!org) return { ok: false, res: fail("forbidden", "Sem organização ativa.", 403, { requestId }) };
  }

  const admin = createAdminClient();

  // A conexão pedida, quando há uma. O `organization_id` do filtro vem do
  // cookie validado e NUNCA do parâmetro: sem ele, um id copiado devolveria a
  // lista de definições de outro tenant.
  let sessionId: string | null = null;
  if (canalId !== null) {
    const { data } = await admin
      .from("channel_sessions")
      .select("id")
      .eq("id", canalId)
      .eq("organization_id", org.orgId)
      .maybeSingle();
    if (!data) {
      return {
        ok: false,
        res: fail("not_found", "Conexão não encontrada nesta organização.", 404, { requestId }),
      };
    }
    sessionId = data.id as string;
  } else {
    const sessao = await findPartnerSession(admin, org.orgId);
    sessionId =
      sessao && !sessao.archivedAt
        ? sessao.id
        : await primeiraConexaoComDefinicoes(admin, org.orgId);
    if (!sessionId) {
      return {
        ok: false,
        res: fail("not_found", "Nenhuma conexão de parceiro ativa.", 404, { requestId }),
      };
    }
  }

  const { data: linha } = await admin
    .from("channel_sessions")
    // As COLUNAS do ref vêm do seam. Escrevê-las à mão aqui nomeia os providers
    // — e o `lint:channels` reprovou a primeira versão deste arquivo por isso,
    // que é a catraca funcionando.
    .select(`id, ${CHANNEL_SESSION_REF_COLUMNS}`)
    .eq("id", sessionId)
    .maybeSingle();

  const provider = ((linha?.provider as string) ?? DEFAULT_CHANNEL_PROVIDER) as ChannelProvider;
  const sessionRef = linha ? resolveSessionRef(linha as unknown as ChannelSessionRef) : null;
  if (!sessionRef) {
    return {
      ok: false,
      res: fail("failed_precondition", "Conexão sem identificador utilizável.", 409, { requestId }),
    };
  }

  return { ok: true, ctx: { orgId: org.orgId, sessionId, sessionRef, provider } };
}

/**
 * Sem `canal_id` e sem conexão do parceiro fixo, a primeira conexão ATIVA cujas
 * definições são servidas por esta rota.
 *
 * `findPartnerSession` procura UM provider só. Uma organização cujo canal
 * intermediado é outro — instância oficial importada por chave de conta —
 * recebia 404 "nenhuma conexão de parceiro ativa" com o token gravado e modelos
 * aprovados de sobra, e o botão Sincronizar falhava sempre. Quem decide se a
 * conexão serve é `fonteDeTemplates`, pela conexão (provider + modalidade), e
 * não um nome de provider escrito aqui.
 */
async function primeiraConexaoComDefinicoes(
  admin: ReturnType<typeof createAdminClient>,
  orgId: string,
): Promise<string | null> {
  const { data, error } = await admin
    .from("channel_sessions")
    .select(`id, provider, provider_mode, ${ARCHIVED_AT}`)
    .eq("organization_id", orgId)
    .is(ARCHIVED_AT, null)
    .order("created_at", { ascending: true });
  if (error) return null;
  const linhas = (data ?? []) as unknown as Array<{
    id: string;
    provider: string;
    provider_mode: string | null;
  }>;
  return linhas.find((l) => fonteDeTemplates(l.provider, l.provider_mode) === "parceiro")?.id ?? null;
}

/**
 * Os valores que a definição pede, na chave que o envio confere.
 *
 * `slotKey`, e não a `key` crua: é a mesma chave de `conferirDefinicao` e do
 * montador do payload. Uma lacuna de cabeçalho chaveada só por `1` colidiria com
 * a `{{1}}` do corpo — a tela mostraria um campo onde existem dois.
 */
function slotsDaDefinicao(t: {
  name: string;
  language: string;
  parameterFormat?: string | null;
  components: unknown[];
}): Array<{ key: string; expects: string; onde: string }> {
  const contrato = deriveTemplateContract({
    name: t.name,
    language: t.language,
    parameter_format: t.parameterFormat ?? undefined,
    components: t.components as never,
  });
  return contrato.slots.map((s) => ({
    key: slotKey(s.address, s.key),
    expects: s.expects,
    onde: describeAddress(s.address),
  }));
}

/** O `canal_id` da query, quando vier. Validado como UUID pelo banco, não aqui. */
function canalDaQuery(req: NextRequest): string | null {
  const bruto = req.nextUrl.searchParams.get("canal_id");
  return bruto === null || bruto.trim() === "" ? null : bruto.trim();
}

/** Lista o que está ESPELHADO. Rápido, e é o que a tela mostra. */
export async function GET(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();
  const r = await contexto(requestId, canalDaQuery(req));
  if (!r.ok) return r.res;

  const admin = createAdminClient();
  const { data, error } = await admin
    .from("meta_templates")
    .select("name, language, status, category, rejected_reason, components, parameter_format, synced_at")
    .eq("organization_id", r.ctx.orgId)
    .eq("channel_session_id", r.ctx.sessionId)
    .order("status")
    .order("name");

  if (error) return fail("internal_error", error.message, 500, { requestId });

  // ─── ESPELHO VAZIO: pergunta à PLATAFORMA, em vez de dizer que não há ─────
  //
  // O espelho só é escrito pelo POST desta rota (o botão "sincronizar"). Um
  // canal recém-conectado, ou um que ganhou `templates` depois, tem definições
  // aprovadas de sobra e espelho vazio — e a tela dizia "nenhum modelo
  // aprovado", que é a frase mais enganosa possível: ela descreve a CONTA e o
  // que estava vazio era o nosso cache.
  //
  // Leitura direta, e não uma sincronização escondida num GET: gravar em cima
  // de uma leitura faria toda abertura de tela disputar a escrita com o botão, e
  // um GET que muda o banco é o tipo de efeito que ninguém procura quando algo
  // sai errado. O espelho continua sendo escrito por quem tem esse trabalho.
  //
  // Falha da plataforma NÃO derruba a tela: devolve lista vazia e o formulário
  // cai no caminho de escrever o nome do modelo à mão, que é a saída que já
  // existe. Trocar um seletor vazio por um 502 tiraria essa saída também.
  const espelhadas = data ?? [];
  if (espelhadas.length === 0) {
    const adapter = getAdapter(r.ctx.provider);
    if (adapter.templates) {
      try {
        const remotas = await adapter.templates.list({
          organizationId: r.ctx.orgId,
          sessionRef: r.ctx.sessionRef,
        });
        return ok(
          {
            templates: remotas.map((t) => ({
              name: t.name,
              language: t.language,
              status: t.status,
              category: t.category ?? null,
              rejectedReason: t.rejectedReason ?? null,
              // Não veio do espelho: não há `synced_at` para inventar, e uma
              // data de agora mentiria dizendo que sincronizamos.
              syncedAt: null,
              components: t.components ?? [],
              slots: slotsDaDefinicao({
                name: t.name,
                language: t.language,
                parameterFormat: t.parameterFormat,
                components: t.components ?? [],
              }),
            })),
          },
          { requestId },
        );
      } catch (err) {
        logger.warn("[partner/templates] leitura direta falhou", {
          detail: err instanceof Error ? err.message : "erro",
          requestId,
        });
      }
    }
  }

  return ok(
    {
      templates: espelhadas.map((t) => ({
        name: t.name as string,
        language: t.language as string,
        status: t.status as string,
        category: (t.category as string | null) ?? null,
        rejectedReason: (t.rejected_reason as string | null) ?? null,
        syncedAt: t.synced_at as string,
        // O CONTEÚDO, e não só o estado. Ver "APPROVED" sem ver o texto obriga
        // o operador a abrir a plataforma para saber o que a definição diz —
        // e é o texto que ele precisa para escolher qual mandar.
        components: (t.components as unknown[]) ?? [],
        slots: slotsDaDefinicao({
          name: t.name as string,
          language: t.language as string,
          parameterFormat: t.parameter_format as string | null,
          components: (t.components as unknown[]) ?? [],
        }),
      })),
    },
    { requestId },
  );
}

/**
 * Sincroniza com a plataforma, ou CRIA uma definição nova.
 *
 * Duas ações na mesma rota porque as duas terminam no mesmo lugar — o espelho —
 * e separá-las obrigaria a tela a saber que criar também sincroniza.
 */
export async function POST(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();
  const r = await contexto(requestId, canalDaQuery(req), { exigeAdmin: true });
  if (!r.ok) return r.res;

  const adapter = getAdapter(r.ctx.provider);
  if (!adapter.templates) {
    return fail("not_implemented", "Este canal não gerencia definições.", 501, { requestId });
  }

  const corpo = (await req.json().catch(() => ({}))) as {
    acao?: string;
    name?: string;
    language?: string;
    category?: string;
    components?: unknown[];
  };

  try {
    if (corpo.acao === "criar") {
      if (!corpo.name || !corpo.language || !Array.isArray(corpo.components)) {
        return fail("invalid_request", "Faltam nome, idioma ou conteúdo.", 400, { requestId });
      }
      // A plataforma valida o formato do nome e devolve o motivo com código. Não
      // duplicamos a regra: regra copiada envelhece separado da fonte.
      await adapter.templates.create({
        organizationId: r.ctx.orgId,
        sessionRef: r.ctx.sessionRef,
        draft: {
          name: corpo.name,
          language: corpo.language,
          category: (corpo.category ?? "UTILITY") as "AUTHENTICATION" | "MARKETING" | "UTILITY",
          components: corpo.components,
        },
      });
      await audit({
        action: "template.created",
        organizationId: r.ctx.orgId,
        resourceType: "channel_session",
        resourceId: r.ctx.sessionId,
        requestId,
        metadata: { name: corpo.name, language: corpo.language },
      });
    }

    // Sincroniza sempre — inclusive depois de criar: a definição nasce em
    // revisão, e o operador precisa VER que ela existe e está pendente. Sem
    // isso ele criaria a mesma de novo, achando que não salvou.
    const remotas = await adapter.templates.list({
      organizationId: r.ctx.orgId,
      sessionRef: r.ctx.sessionRef,
    });
    const admin = createAdminClient();
    const agora = new Date().toISOString();

    let gravadas = 0;
    for (const t of remotas) {
      const { error } = await admin.from("meta_templates").upsert(
        {
          organization_id: r.ctx.orgId,
          channel_session_id: r.ctx.sessionId,
          // A chave de unicidade herdada é `(org, waba_id, name, language)`. A
          // conta do provider ocupa o lugar do waba porque é o que ela é: o id
          // da conta na plataforma. O nome da coluna é da época em que só havia
          // um canal; trocá-lo mexeria no caminho do outro, que funciona.
          waba_id: r.ctx.sessionRef,
          name: t.name,
          language: t.language,
          status: t.status,
          category: t.category,
          rejected_reason: t.rejectedReason ?? null,
          components: t.components,
          contract_hash: "",
          parameter_format: t.parameterFormat ?? "POSITIONAL",
          synced_at: agora,
          updated_at: agora,
        },
        { onConflict: "organization_id,waba_id,name,language" },
      );
      if (error) {
        logger.warn("[partner/templates] upsert falhou", { name: t.name, detail: error.message });
        continue;
      }
      gravadas++;
    }

    return ok({ sincronizadas: gravadas, total: remotas.length }, { requestId });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "erro";
    logger.error("[partner/templates] falhou", { detail: msg, requestId });
    // A mensagem do provider CHEGA ao operador: é ela que distingue "nome
    // inválido" de "conta sem permissão", e sem ela a tela diz só "falhou".
    return fail("upstream_error", msg, 502, { requestId });
  }
}
