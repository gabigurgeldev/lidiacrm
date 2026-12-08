/**
 * Core handlers para messages (list + send).
 *
 * Reusados por:
 *  - POST /api/v1/messages (sendMessageHandler)
 *  - GET  /api/v1/conversations/[id]/messages (listMessagesHandler)
 *  - MCP tools (S-13.04)
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { nomeDoContato } from "@/lib/contacts/rotulo-do-contato";

import { ApiError } from "@/lib/api/types";
import type { Actor, HandlerCtx } from "@/lib/api/handlers/types";
import { assinar } from "@/lib/assinatura-do-atendente";
import { audit } from "@/lib/audit";
import {
  capabilitiesOfSession,
  CHANNEL_SESSION_REF_COLUMNS,
  DEFAULT_CHANNEL_PROVIDER,
  getAdapter,
  resolveSessionRef,
  type ChannelSessionRef,
} from "@/lib/channels";
import { motivoDeVozNaoEnviavel } from "@/lib/channels/voz";
import { ARCHIVED_AT, queryTolerantToMissingArchived } from "@/lib/channels/archived";
import { conferirDefinicao } from "@/lib/channels/conferir-definicao";
import {
  caminhoDaOrigemValido,
  CHAVES_DE_MIDIA_COMPARTILHADA,
  ORIGENS_DE_MIDIA_COMPARTILHADA,
  type OrigemDeMidiaCompartilhada,
} from "@/lib/messaging/media/midia-compartilhada";
import { caminhoDeMaterialValido } from "@/lib/ai/rag/imagem";
import { isMediaPathOwnedBy } from "@/lib/messaging/media/upload-validation";
import { videoJaPronto } from "@/lib/messaging/media/video-whatsapp";
import {
  buildVcard,
  normalizePhoneForDisplay,
  parseDialablePhone,
  phoneToWhatsappId,
} from "@/lib/messaging/contact-card";
import {
  ehTipoComOpcoes,
  type ListMessagesQuery,
  type OpcoesInterativas,
  type SendMessageInput,
} from "@/lib/schemas";
import {
  formatoDasOpcoes,
  formatoDoTipo,
  textoDasOpcoes,
  tipoDoFormato,
} from "@/lib/channels/opcoes-interativas";
import { sendTemplateForSession } from "@/lib/channels/meta/send-template-for-session";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Message } from "@/lib/types/messaging";

type SB = SupabaseClient;

/**
 * Remove a linha que o WEBHOOK criou para a mensagem que ESTE envio acabou de
 * mandar — o "eco do próprio envio".
 *
 * A janela: a linha do envio nasce antes de falar com o canal (`queued`,
 * `external_id` NULL) e só recebe o id depois que o adapter volta. Todo envio
 * retorna pelo webhook como `fromMe=true`; o eco que chega nesse intervalo não
 * acha nada para casar e vira uma segunda linha com a mesma frase.
 *
 * POR QUE AQUI E NÃO NO WEBHOOK. Lá, a única coisa disponível para casar seria a
 * própria linha `queued` — e ela não carrega nada que a identifique como sendo
 * daquela mensagem. Casar por ela é casar por "existe um envio em voo nesta
 * conversa", o que vale para o eco e também para uma mensagem legítima que o
 * atendente digitou no celular enquanto o envio estava em voo: medido, esperado
 * 2 mensagens e obtido 1, com a do celular descartada. Seria o defeito do #108
 * de volta — e permanente, porque nada tira uma linha de `queued`.
 *
 * ATUALIZAÇÃO (issue #129): o cron `recover-stuck-messages` passou a existir
 * (`app/api/v1/cron/recover-stuck-messages/route.ts`), mas ele cobre `sending`,
 * não `queued` — e a diferença é deliberada. `queued` é estado de espera com
 * DONO: o agent-engine reagenda o job (`SEND_QUEUED_RETRY_MS`, 5 min por
 * padrão) enquanto a sessão do canal não está WORKING, e o watchdog redirige.
 * Um cron marcando `queued` como falha depois de 5 min brigaria com essa
 * retentativa e perderia mensagem que ia sair. `sending` não tem dono nenhum —
 * é ali que a linha morre em silêncio.
 *
 * Aqui não há ambiguidade: o canal acabou de devolver o id EXATO da mensagem que
 * mandamos. Casa por id, nunca por proximidade.
 *
 * QUAIS formas o mesmo id pode ter é conhecimento do CANAL, não de quem envia —
 * então os candidatos chegam prontos, de `adapter.echoExternalIds`. Um canal
 * simétrico não implementa o método e o chamador cai no próprio `externalId`.
 *
 * O escopo é deliberadamente estreito — mesma conversa e só o que nasceu de
 * `external_device`. O bare pode colidir entre mensagens diferentes (garantia do
 * WhatsApp, não nossa); restringir mantém o estrago de uma colisão dentro do
 * único lugar onde ela seria de fato a nossa mensagem, e impede de apagar linha
 * do próprio CRM.
 */
async function removerEcoDoProprioEnvio(
  supabase: SB,
  organizationId: string,
  conversationId: string,
  minhaLinhaId: string,
  externalId: string | null,
  candidatos: string[],
): Promise<void> {
  if (!externalId || candidatos.length === 0) return;

  // BLINDADO DE PROPÓSITO. Esta chamada roda dentro do `try` do envio, e a
  // mensagem JÁ SAIU quando chegamos aqui: deixar uma exceção subir faria o
  // `catch` de baixo marcar como `failed` uma mensagem que o cliente recebeu —
  // trocar uma duplicata visível por um status mentiroso. O pior caso aceitável
  // é não conseguir remover, que é exatamente o mundo de antes desta função.
  try {
    const { error } = await supabase
      .from("messages")
      .delete()
      .eq("organization_id", organizationId)
      .eq("conversation_id", conversationId)
      .eq("sent_via", "external_device")
      .in("external_id", candidatos)
      // ⚠️ SEGUNDA CAMADA, SEM COBERTURA POSSÍVEL — escrito porque medi: trocar
      // este `neq` por um que nunca casa deixa a suíte VERDE. O filtro de
      // `sent_via` acima já exclui a linha deste envio (que nasce `user`/`ai`,
      // nunca `external_device`), então nenhum teste alcança esta cláusula.
      // Fica porque o desfecho que ela impede é o pior que esta função poderia
      // produzir: apagar a própria mensagem que acabou de ser entregue. Quem
      // mexer no filtro de cima não vai ser avisado por teste nenhum.
      .neq("id", minhaLinhaId);
    if (error) console.error("[messages.send] não consegui remover o eco do próprio envio", error.message);
  } catch (err) {
    console.error("[messages.send] a remoção do eco lançou", err instanceof Error ? err.message : err);
  }
}

const MSG_COLS =
  "id, organization_id, conversation_id, channel_session_id, contact_id, external_id, type, direction, status, ack, error_code, error_message, body, media_url, media_mime, media_size_bytes, media_storage_path, sent_via, sent_by_user_id, sent_at, delivered_at, read_at, metadata, edited_at, revoked_at, reply_to_message_id, created_at";

function actorAuditPayload(actor: Actor): {
  actorUserId: string | null;
  metadataActor: Record<string, unknown>;
} {
  if (actor.type === "user") {
    return { actorUserId: actor.id, metadataActor: { actor_type: "user" } };
  }
  return {
    actorUserId: null,
    metadataActor: {
      actor_type: actor.type,
      actor_id: actor.id,
      ...(actor.type === "ai_agent" && actor.api_token_id
        ? { actor_api_token_id: actor.api_token_id }
        : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

interface MsgCursorPayload {
  sent_at: string;
  id: string;
}

function encodeMsgCursor(p: MsgCursorPayload): string {
  return Buffer.from(JSON.stringify(p), "utf8").toString("base64url");
}
function decodeMsgCursor(raw: string): MsgCursorPayload | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as MsgCursorPayload;
    if (typeof parsed.id !== "string" || typeof parsed.sent_at !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

export interface ListMessagesResult {
  messages: Message[];
  cursor: string | null;
  has_more: boolean;
}

export async function listMessagesHandler(
  supabase: SB,
  ctx: HandlerCtx,
  conversationId: string,
  q: ListMessagesQuery,
): Promise<ListMessagesResult> {
  // A CONSULTA VAI DO MAIS NOVO PARA O MAIS VELHO — de propósito.
  //
  // Antes era `ascending: true`: a primeira página trazia as `limit` mensagens
  // MAIS ANTIGAS da conversa, e as novas ficavam atrás do cursor. Numa conversa
  // com mais mensagens que o limite (50, o padrão), o atendente simplesmente
  // NÃO VIA o que acabou de chegar — a tela travava num ponto do passado e não
  // se mexia mais, por mais que o cliente escrevesse.
  //
  // Medido numa instalação real: conversa com 64 mensagens: a tela parava na
  // #50 (16:15) e as 14 seguintes (16:20 → 16:48) eram invisíveis, embora
  // gravadas. E piora com o uso: quanto mais se conversa com alguém, mais
  // mensagens novas somem. Num CRM de WhatsApp, é a conversa mais importante
  // que fica pior.
  //
  // Chat lê de baixo para cima: o padrão certo é buscar as ÚLTIMAS N e paginar
  // para trás ao rolar. O cursor, portanto, passa a andar para o passado
  // (`lt`), e não mais para o futuro.
  let query = supabase
    .from("messages")
    .select(MSG_COLS)
    .eq("conversation_id", conversationId)
    .eq("organization_id", ctx.organization_id)
    .order("sent_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(q.limit + 1);

  if (q.cursor) {
    const c = decodeMsgCursor(q.cursor);
    if (!c) {
      throw new ApiError(400, "invalid_cursor", undefined, ctx.requestId, "Cursor inválido.");
    }
    query = query.or(`sent_at.lt.${c.sent_at},and(sent_at.eq.${c.sent_at},id.lt.${c.id})`);
  }

  const { data, error } = await query;
  if (error) {
    throw new ApiError(500, "internal_error", undefined, ctx.requestId, error.message);
  }

  const rows = (data ?? []) as unknown as Message[];
  const hasMore = rows.length > q.limit;
  const page = hasMore ? rows.slice(0, q.limit) : rows;

  // Em ordem decrescente, o ÚLTIMO da página é o mais antigo dela — é dele que
  // sai o cursor, porque a próxima página é a que vem ANTES no tempo.
  const oldest = page[page.length - 1];
  const cursor =
    hasMore && oldest ? encodeMsgCursor({ sent_at: oldest.sent_at, id: oldest.id }) : null;

  // A RESPOSTA continua cronológica (antigo → novo), igual a antes: o consumidor
  // renderiza de cima para baixo sem mudar nada. O que mudou foi QUAIS mensagens
  // entram na página, não a ordem em que saem.
  return { messages: page.slice().reverse(), cursor, has_more: hasMore };
}

// ---------------------------------------------------------------------------
// send
// ---------------------------------------------------------------------------

function previewFrom(input: {
  body?: string;
  media_url?: string;
  media_storage_path?: string;
  type?: string;
}): string {
  if (input.body) return input.body.slice(0, 280);
  if (input.media_url || input.media_storage_path) return `[${input.type ?? "media"}]`;
  return "";
}

/**
 * Atendente respondeu manualmente → IA fica quieta nesta conversa por uma janela curta,
 * renovada a cada mensagem humana (sliding window). Sem isto, a IA só "parecia" quieta
 * por coincidência de timing (nenhum turno novo disparado) e voltava a responder junto
 * com o humano assim que o cliente mandava a próxima mensagem — `isLeadInHandoff`
 * (lib/agent-engine/agent/human-handoff.ts) só olhava `force_human`/`bot_silenced_until`,
 * e nenhum envio manual tocava nenhum dos dois.
 */
const HUMAN_REPLY_SILENCE_MS = 5 * 60 * 1000;

/**
 * Postgres 'infinity' (handoff permanente — regex/tool/orquestrador) chega do PostgREST
 * como o literal texto "infinity", que `new Date(...)` não parseia. Nunca encurtar isso
 * para uma janela de 5min: se já está travado pra sempre, este helper não mexe.
 */
function extendBotSilence(current: string | null, now: string): string | undefined {
  if (current === "infinity") return undefined;
  const candidate = new Date(new Date(now).getTime() + HUMAN_REPLY_SILENCE_MS);
  if (current && new Date(current) >= candidate) return undefined;
  return candidate.toISOString();
}

/**
 * Opções que SÓ chamada interna alcança — não estão no schema HTTP, então a API
 * pública não consegue passá-las (o Zod descarta o que não conhece).
 */
export interface OpcoesDeEnvio {
  /**
   * Um arquivo da ORGANIZAÇÃO, não da conversa: a mídia do DISPARO EM MASSA
   * (`<org>/disparos/…`, compartilhada por toda a campanha) ou a FOTO DO ACERVO
   * que o agente envia (`<org>/materiais/…`, compartilhada por todo cliente).
   * Não entra em `media_storage_path` — a anonimização LGPD apaga todo
   * `media_storage_path` das mensagens do contato, e apagaria o arquivo de todos
   * por causa de um. Fica numa chave de metadata por origem
   * (`lib/messaging/media/midia-compartilhada.ts`), que é de onde a tela o assina.
   *
   * `origem` ausente = `disparo`: o disparo em massa chama sem ela, e continua
   * exatamente como era.
   */
  midiaCompartilhada?: { path: string; mime: string; origem?: OrigemDeMidiaCompartilhada };
  /**
   * Nome da ASSINATURA do atendente (`lib/assinatura-do-atendente`). Só a rota
   * do inbox passa, e com o nome do JWT validado — nunca do body. Agendada,
   * automação, fluxo, disparo, MCP e agente chamam o handler sem isto, e por
   * isso saem sem assinatura.
   */
  assinarComo?: string | null;
}

/**
 * A metadata que o CHAMADOR mandou, sem as chaves de mídia compartilhada.
 *
 * Essas chaves são o caminho de um arquivo que a tela assina com a service role
 * (`app/api/v1/messages/[id]/media`). Se a API pública pudesse escrevê-las, um
 * `midia_do_material` forjado faria a bolha mostrar um arquivo que esta
 * mensagem nunca enviou. Só `opcoes.midiaCompartilhada` — que o Zod não alcança
 * — as escreve, e só depois de conferir a pasta.
 */
function semChavesDoServidor(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!metadata) return {};
  const limpa: Record<string, unknown> = { ...metadata };
  for (const chave of CHAVES_DE_MIDIA_COMPARTILHADA) delete limpa[chave];
  return limpa;
}

/** Tipos cujo corpo é texto que o cliente LÊ: a mensagem ou a legenda da mídia. */
const TIPOS_ASSINAVEIS: ReadonlySet<SendMessageInput["type"]> = new Set([
  "text",
  "image",
  "video",
  "document",
]);

/** Limite de texto do WhatsApp — o mesmo teto do schema, agora com a assinatura dentro. */
const LIMITE_DO_CORPO = 4096;

export async function sendMessageHandler(
  supabase: SB,
  ctx: HandlerCtx,
  input: SendMessageInput,
  opcoes: OpcoesDeEnvio = {},
): Promise<Message> {
  // `archived_at` entra pelo helper tolerante porque este é O caminho de saída do
  // sistema inteiro (UI, automação, MCP e o agente passam por aqui): num clone que
  // subiu o código sem a migration 0106, pedir a coluna direto derrubaria TODO
  // envio com 42703. Sem a coluna, nada está arquivado — e a consulta sem ela é a
  // consulta certa (ver lib/channels/archived).
  const convSelect = (comArchived: boolean) =>
    `id, organization_id, contact_id, channel_session_id, is_group, group_chat_id, bot_silenced_until, provider_conversation_id, contacts:contact_id(phone_number, wa_identity, wa_lid, is_blocked), channel_sessions:channel_session_id(${CHANNEL_SESSION_REF_COLUMNS}, status${comArchived ? `, ${ARCHIVED_AT}` : ""})`;
  const { data: conv, error: convErr } = await queryTolerantToMissingArchived(
    () => supabase.from("conversations").select(convSelect(true)).eq("id", input.conversation_id).maybeSingle(),
    () => supabase.from("conversations").select(convSelect(false)).eq("id", input.conversation_id).maybeSingle(),
  );

  if (convErr) {
    throw new ApiError(500, "internal_error", undefined, ctx.requestId, convErr.message);
  }
  if (!conv) {
    throw new ApiError(404, "not_found", undefined, ctx.requestId, "Conversa não encontrada.");
  }

  type Joined = {
    id: string;
    organization_id: string;
    contact_id: string;
    channel_session_id: string;
    is_group: boolean;
    group_chat_id: string | null;
    bot_silenced_until: string | null;
    /** Thread do provider, quando ele endereça por thread própria (migration 0132). */
    provider_conversation_id: string | null;
    contacts: {
      phone_number: string | null;
      wa_identity: string | null;
      wa_lid: string | null;
      is_blocked: boolean;
    } | null;
    channel_sessions: (ChannelSessionRef & { status: string; archived_at?: string | null }) | null;
  };
  const c = conv as unknown as Joined;

  if (c.contacts?.is_blocked) {
    throw new ApiError(
      403,
      "forbidden",
      undefined,
      ctx.requestId,
      "Contato bloqueou o atendimento.",
    );
  }

  if (input.media_storage_path && !isMediaPathOwnedBy(input.media_storage_path, c.organization_id, c.id)) {
    throw new ApiError(
      422,
      "invalid_media_path",
      undefined,
      ctx.requestId,
      "media_storage_path fora da conversa.",
    );
  }

  // Mídia compartilhada só da PRÓPRIA organização, e só da pasta DA ORIGEM
  // declarada: o envio assina a URL com a service role, que não passa pela RLS
  // do Storage. A pasta é por origem para que um material não sirva de porta
  // para mandar o arquivo de uma campanha, e vice-versa.
  const midiaCompartilhada = opcoes.midiaCompartilhada ?? null;
  const origemDaMidia: OrigemDeMidiaCompartilhada = midiaCompartilhada?.origem ?? "disparo";
  // Foto do acervo confere a forma INTEIRA (`{org}/materiais/{uuid}.{ext}`), não só a
  // pasta: hoje só o resolvedor do agente preenche este campo, e a conferência aqui
  // é a segunda trava antes da assinatura com a service role.
  if (
    midiaCompartilhada &&
    (!caminhoDaOrigemValido(midiaCompartilhada.path, c.organization_id, origemDaMidia) ||
      (origemDaMidia === "material" &&
        !caminhoDeMaterialValido(midiaCompartilhada.path, c.organization_id)))
  ) {
    throw new ApiError(
      422,
      "invalid_media_path",
      undefined,
      ctx.requestId,
      origemDaMidia === "material"
        ? "Foto do acervo fora da organização."
        : "Arquivo do disparo fora da organização.",
    );
  }
  const caminhoDaMidia = input.media_storage_path ?? midiaCompartilhada?.path ?? null;
  const mimeDaMidia = input.media_mime ?? midiaCompartilhada?.mime ?? null;

  let outboundBody = input.body ?? null;
  let outboundMetadata: Record<string, unknown> = { ...(input.metadata ?? {}) };

  if (input.type === "contact") {
    const sharedId = input.metadata?.shared_contact_id;
    const inline = input.metadata?.shared_contact;

    if (typeof sharedId === "string" && sharedId.length > 0) {
      const { data: shared, error: sharedErr } = await supabase
        .from("contacts")
        .select("id, display_name, name, phone_number, is_anonymized, is_blocked")
        .eq("id", sharedId)
        .eq("organization_id", ctx.organization_id)
        .maybeSingle();
      if (sharedErr) {
        throw new ApiError(500, "internal_error", undefined, ctx.requestId, sharedErr.message);
      }
      if (!shared) {
        throw new ApiError(404, "not_found", undefined, ctx.requestId, "Contato não encontrado.");
      }
      const row = shared as {
        id: string;
        display_name: string | null;
        name: string | null;
        phone_number: string | null;
        is_anonymized: boolean;
        is_blocked: boolean;
      };
      if (row.is_anonymized) {
        throw new ApiError(
          422,
          "contact_anonymized",
          undefined,
          ctx.requestId,
          "Contato anonimizado não pode ser compartilhado.",
        );
      }
      if (!row.phone_number) {
        throw new ApiError(
          422,
          "missing_phone_number",
          undefined,
          ctx.requestId,
          "Contato sem telefone para envio como cartão.",
        );
      }
      const displayName = nomeDoContato(row) ?? row.phone_number;
      outboundBody = displayName;
      outboundMetadata = {
        ...outboundMetadata,
        shared_contact: {
          contact_id: row.id,
          name: displayName,
          phone_number: row.phone_number,
        },
      };
    } else if (inline && typeof inline === "object" && !Array.isArray(inline)) {
      const o = inline as Record<string, unknown>;
      const rawPhone = typeof o.phone_number === "string" ? o.phone_number : "";
      const phone = parseDialablePhone(rawPhone);
      if (!phone) {
        throw new ApiError(
          422,
          "invalid_payload",
          undefined,
          ctx.requestId,
          "Telefone inválido para envio como cartão.",
        );
      }
      const nameRaw = typeof o.name === "string" ? o.name.trim() : "";
      const displayName = nameRaw || phone;
      outboundBody = displayName;
      outboundMetadata = {
        ...outboundMetadata,
        shared_contact: { name: displayName, phone_number: phone },
      };
    } else {
      throw new ApiError(
        422,
        "invalid_payload",
        undefined,
        ctx.requestId,
        "Informe metadata.shared_contact_id ou metadata.shared_contact com telefone.",
      );
    }
  }

  // ─── OPÇÕES TOCÁVEIS: quem pediu não sabe o que o canal desenha ───────────
  //
  // `poll`/`list` é um PEDIDO. O que sai é decidido aqui, pela capability da
  // SESSÃO: o formato pedido, o outro interativo, ou texto numerado — o piso que
  // todo canal entrega. Decidido ANTES do insert porque o tipo gravado tem de ser
  // o que o contato viu (a mesma razão do `template` na 0091): uma linha `poll`
  // que saiu como texto mentiria para a tela e para quem procura o voto.
  //
  // O corpo é a pergunta com as opções numeradas, nos três desfechos: é o que a
  // prévia, a busca e a cascata da LGPD enxergam — e, no rebaixamento, é
  // literalmente a mensagem.
  let tipoEfetivo: SendMessageInput["type"] = input.type;
  let corpoEfetivo: string | null = input.body ?? null;
  let opcoesDoEnvio: OpcoesInterativas | null = null;
  let metadataDasOpcoes: Record<string, unknown> = {};
  if (ehTipoComOpcoes(input.type) && input.opcoes) {
    const pedido = formatoDoTipo(input.type);
    const formato = formatoDasOpcoes(
      capabilitiesOfSession({
        provider: c.channel_sessions?.provider ?? DEFAULT_CHANNEL_PROVIDER,
        mode: (c.channel_sessions as { provider_mode?: string | null } | null)?.provider_mode,
      }),
      pedido,
      { grupo: c.is_group, quantidade: input.opcoes.opcoes.length },
    );
    corpoEfetivo = textoDasOpcoes(input.opcoes);
    if (formato === "texto") {
      tipoEfetivo = "text";
      // Procedência, não instrução: a resposta chega digitada ("2") e quem casa
      // é o menu/agente. Fica para a tela e o diagnóstico saberem que houve
      // pedido de enquete/lista e por que saiu texto.
      metadataDasOpcoes = { opcoes_em_texto: { pedido, ...input.opcoes } };
    } else {
      tipoEfetivo = tipoDoFormato(formato);
      opcoesDoEnvio = input.opcoes;
      // A fonte de verdade para traduzir o voto/seleção de volta no rótulo
      // completo — o canal devolve o título cortado ou só o id.
      metadataDasOpcoes = { opcoes: { formato, ...input.opcoes } };
    }
  }

  // ─── ASSINATURA: o nome do atendente em cima do texto ─────────────────────
  //
  // Aplicada no corpo ANTES do insert, e o MESMO corpo vai ao canal: o que fica
  // gravado é o que o cliente recebeu (o dedup de eco do Stevo casa por
  // `body`). Só texto e legenda não-vazia — `input.type`, não `tipoEfetivo`,
  // porque enquete rebaixada para texto não foi digitada por ninguém.
  const assinarComo = opcoes.assinarComo?.trim() || null;
  let metadataDaAssinatura: Record<string, unknown> = {};
  if (assinarComo && TIPOS_ASSINAVEIS.has(input.type) && corpoEfetivo?.trim()) {
    corpoEfetivo = assinar(corpoEfetivo, assinarComo);
    if (corpoEfetivo.length > LIMITE_DO_CORPO) {
      throw new ApiError(
        422,
        "validation_error",
        undefined,
        ctx.requestId,
        `A mensagem com a assinatura passa de ${LIMITE_DO_CORPO} caracteres. Encurte o texto ou desligue a assinatura.`,
      );
    }
    metadataDaAssinatura = { assinado_por: assinarComo };
  }

  const now = new Date().toISOString();
  // ─── A CITAÇÃO, e a checagem que ela obriga ────────────────────────────────
  //
  // O id da citada vem do CLIENTE. Sem confirmar que ela é da MESMA conversa,
  // alguém poderia citar uma mensagem de outra conversa — e a citação é
  // renderizada com o texto, então isso vaza conteúdo de um atendimento para
  // dentro de outro. O filtro de conversa é o que fecha isso; o de organização
  // vem de brinde por `conversation_id` já ser desta org.
  //
  // Recusar em silêncio (citar nada) seria pior que recusar alto: quem clicou
  // "responder" veria a mensagem sair sem o fio e não saberia por quê.
  let citada: { id: string; external_id: string | null } | null = null;
  if (input.reply_to_message_id) {
    const { data: alvo } = await supabase
      .from("messages")
      .select("id, external_id")
      .eq("id", input.reply_to_message_id)
      .eq("organization_id", ctx.organization_id)
      .eq("conversation_id", c.id)
      .maybeSingle();

    if (!alvo) {
      throw new ApiError(
        422,
        "validation_error",
        undefined,
        ctx.requestId,
        "A mensagem citada não é desta conversa.",
      );
    }
    citada = alvo as { id: string; external_id: string | null };
  }

  const insertRow = {
    organization_id: c.organization_id,
    // Guardado mesmo quando o canal não sabe citar: o fio existe no NOSSO
    // histórico de qualquer jeito, e é o que a tela desenha.
    reply_to_message_id: citada?.id ?? null,
    conversation_id: c.id,
    channel_session_id: c.channel_session_id,
    contact_id: c.contact_id,
    type: tipoEfetivo,
    direction: "outbound" as const,
    status: "queued",
    body: corpoEfetivo,
    media_url: input.media_url ?? null,
    media_mime: mimeDaMidia,
    media_storage_path: input.media_storage_path ?? null,
    media_size_bytes: input.media_size_bytes ?? null,
    sent_via: ctx.actor.type !== "user" ? ("ai" as const) : ("user" as const),
    sent_by_user_id: ctx.actor.type === "user" ? ctx.actor.id : null,
    sent_at: now,
    metadata: {
      ...semChavesDoServidor(input.metadata),
      ...(ctx.actor.type === "ai_agent" ? { ai_actor_id: ctx.actor.id } : {}),
      ...(midiaCompartilhada
        ? { [ORIGENS_DE_MIDIA_COMPARTILHADA[origemDaMidia].chave]: midiaCompartilhada.path }
        : {}),
      ...metadataDasOpcoes,
      ...metadataDaAssinatura,
    },
  };

  const { data: created, error: insErr } = await supabase
    .from("messages")
    .insert(insertRow)
    .select(MSG_COLS)
    .single();

  if (insErr || !created) {
    throw new ApiError(
      500,
      "internal_error",
      undefined,
      ctx.requestId,
      insErr?.message ?? "insert_failed",
    );
  }
  let message = created as unknown as Message;

  // O canal vem da SESSÃO (migration 0087), não de um literal. O fallback só
  // alcança o caso em que o embed não trouxe a sessão — impossível hoje
  // (`conversations.channel_session_id` é NOT NULL com FK ON DELETE RESTRICT),
  // e ainda assim mantido para não trocar o desfecho desse ramo defensivo.
  const adapter = getAdapter(c.channel_sessions?.provider ?? DEFAULT_CHANNEL_PROVIDER);
  const chatId = adapter.resolveRecipient({
    isGroup: c.is_group,
    groupChatId: c.group_chat_id,
    phoneNumber: c.contacts?.phone_number,
    waIdentity: c.contacts?.wa_identity,
    waLid: c.contacts?.wa_lid,
  });

  if (c.channel_sessions?.archived_at) {
    // Canal ARQUIVADO = canal excluído pelo usuário: a sessão já foi deslogada e
    // removida do transporte, e a credencial do canal oficial já foi revogada. É a
    // promessa da migration 0106 ("não é mais elegível para envio") virando
    // comportamento.
    //
    // `failed` e não `queued` de propósito: fila implica "vai sair quando der", e
    // por este canal não vai sair nunca. Falha com código é o que aparece na tela
    // e é o que o ledger do agente lê como desfecho TERMINAL — em `queued` o
    // follow-up ficaria retentando contra um número que não existe mais.
    // Vem ANTES de `isConfigured`: um canal excluído não espera configuração.
    const { data: updated } = await supabase
      .from("messages")
      .update({
        status: "failed",
        error_code: "channel_archived",
        error_message: "Este número foi excluído da Central de Conexões.",
      })
      .eq("id", message.id)
      .select(MSG_COLS)
      .maybeSingle();
    if (updated) message = updated as unknown as Message;
  } else if (!adapter.isConfigured()) {
    const { data: updated } = await supabase
      .from("messages")
      .update({
        metadata: { ...(message.metadata ?? {}), queued_reason: adapter.codes.notConfigured },
      })
      .eq("id", message.id)
      .select(MSG_COLS)
      .maybeSingle();
    if (updated) message = updated as unknown as Message;
  } else if (!chatId) {
    const { data: updated } = await supabase
      .from("messages")
      .update({
        status: "failed",
        error_code: "missing_phone_number",
        error_message: "Contato sem telefone para envio WhatsApp.",
      })
      .eq("id", message.id)
      .select(MSG_COLS)
      .maybeSingle();
    if (updated) message = updated as unknown as Message;
  } else if (
    (!c.channel_sessions || c.channel_sessions.status !== "WORKING") &&
    ctx.actor.type === "user"
  ) {
    // QUEM DIGITOU NA TELA recebe "Falhou" na hora, e não uma fila sem dono.
    //
    // Medido em produção (2026-09-30): o atendente reconectou o número e mandou
    // uma mensagem um segundo depois, com a sessão ainda subindo. Ela ficou
    // `queued` para sempre — só o agent-engine reagenda o que É DELE, e nada
    // reenvia o que uma pessoa digitou. Na tela a mensagem parecia a caminho.
    // Falhar com o motivo deixa a pessoa reenviar quando o número voltar.
    const { data: updated } = await supabase
      .from("messages")
      .update({
        status: "failed",
        error_code: "channel_session_not_working",
        error_message:
          "O número não está conectado agora. Confira em Conexões e envie de novo quando ele voltar.",
      })
      .eq("id", message.id)
      .select(MSG_COLS)
      .maybeSingle();
    if (updated) message = updated as unknown as Message;
  } else if (!c.channel_sessions || c.channel_sessions.status !== "WORKING") {
    const { data: updated } = await supabase
      .from("messages")
      .update({
        metadata: {
          ...(message.metadata ?? {}),
          queued_reason: "channel_session_not_working",
        },
      })
      .eq("id", message.id)
      .select(MSG_COLS)
      .maybeSingle();
    if (updated) message = updated as unknown as Message;
  } else {
    try {
      // O que separa mídia de texto é a presença de `media` no envelope — o
      // adapter preserva o mesmo branch (e a mesma mensagem de erro de cada
      // método) do outro lado do seam.
      let externalId: string | null;
      if (input.type === "template") {
        // Template é caminho próprio: não passa pelo `adapter.send` (que fala em
        // texto/mídia) porque o payload da plataforma é outro — e porque o envio
        // exige checar o contrato ANTES de sair (bind vigente, valores completos),
        // coisa que só faz sentido para template.
        //
        // Mas quem SABE falar template é o adapter, quando sabe. Antes disto a
        // linha de baixo era o único caminho, e ela lê `META_PHONE_NUMBER_ID` e
        // `META_SYSTEM_USER_TOKEN` do ambiente: template de QUALQUER canal saía
        // pelo número da Meta, com o token da Meta. Para o canal intermediado
        // isso não é falha de envio — é a mensagem saindo pelo número ERRADO
        // para o cliente certo, e ninguém percebe porque ela sai.
        // ─── Pré-voo ANTES de escolher transporte ──────────────────────────
        //
        // Vale para os dois caminhos, e é por isso que está aqui e não dentro
        // de um deles: a definição aprovada é contrato da plataforma, não
        // característica do transporte. O caminho de baixo já conferia; o
        // adapter postava direto, e um parâmetro a mais virava `400` cru em vez
        // de "falta o valor {{2}}".
        await conferirDefinicao(supabase, {
          organizationId: ctx.organization_id,
          // A conexão dona da definição: dois números têm modelos diferentes, e
          // conferir a do número errado aprovaria um envio que a plataforma
          // recusa. `null` só em base anterior à 0144.
          channelSessionId: c.channel_session_id ?? null,
          name: input.template_name ?? "",
          language: input.template_language ?? "",
          values: input.template_values ?? {},
        });

        externalId = adapter.sendTemplate
          ? (
              await adapter.sendTemplate({
                organizationId: ctx.organization_id,
                sessionRef: resolveSessionRef(c.channel_sessions),
                to: chatId,
                providerConversationId: c.provider_conversation_id,
                name: input.template_name ?? "",
                language: input.template_language ?? "",
                values: input.template_values ?? {},
              })
            ).externalId
          : await sendTemplateForSession(supabase, {
              organizationId: ctx.organization_id,
              // A CONEXÃO da conversa. Sem ela o envio caía no número e no token
              // do ambiente — que quem conectou o canal pela tela não tem.
              sessionRef: resolveSessionRef(c.channel_sessions),
              to: chatId,
              name: input.template_name ?? "",
              language: input.template_language ?? "",
              values: input.template_values ?? {},
            });
      } else if (caminhoDaMidia) {
        // Guarda de FORMATO de voz, capability-aware: um canal `opus-only`
        // recusa a ENTREGA de um áudio que não seja ogg/opus (131053) DEPOIS de
        // aceitar o envio — erro que culpa a URL. Falhar aqui troca esse erro
        // críptico por um acionável, e não gasta uma URL assinada num envio que
        // a plataforma vai recusar. Canal que converte sozinho passa reto.
        const vozBarrada = motivoDeVozNaoEnviavel(
          capabilitiesOfSession({
            provider: c.channel_sessions.provider,
            mode: (c.channel_sessions as { provider_mode?: string | null }).provider_mode,
          }),
          input.type,
          mimeDaMidia ?? "application/octet-stream",
        );
        if (vozBarrada) throw new Error(vozBarrada);

        // Storage-first: signed URL curta só pro canal baixar (nunca base64).
        const admin = createAdminClient();
        const { data: signed, error: signErr } = await admin.storage
          .from("whatsapp-media")
          .createSignedUrl(caminhoDaMidia, 600);
        if (signErr || !signed?.signedUrl) {
          throw new Error(`storage_sign_failed: ${signErr?.message ?? "no_url"}`);
        }
        const filename = caminhoDaMidia.split("/").pop() ?? undefined;
        ({ externalId } = await adapter.send({
          organizationId: ctx.organization_id,
          sessionRef: resolveSessionRef(c.channel_sessions),
          to: chatId,
          providerConversationId: c.provider_conversation_id,
          kind: input.type,
          media: {
            url: signed.signedUrl,
            mime: mimeDaMidia ?? "application/octet-stream",
            filename,
            // `corpoEfetivo`: a legenda já assinada, igual à que foi gravada.
            caption: corpoEfetivo,
            // Vídeo normalizado no upload (`.wa.mp4`) sai sem pedir conversão ao WAHA.
            pronto: videoJaPronto(caminhoDaMidia),
          },
          // O id que a PLATAFORMA conhece, lido da linha citada agora — não uma
          // cópia guardada no envio, que poderia divergir da linha.
          replyToExternalId: citada?.external_id ?? null,
        }));
      } else if (opcoesDoEnvio !== null && ehTipoComOpcoes(tipoEfetivo)) {
        ({ externalId } = await adapter.send({
          organizationId: ctx.organization_id,
          sessionRef: resolveSessionRef(c.channel_sessions),
          to: chatId,
          providerConversationId: c.provider_conversation_id,
          kind: tipoEfetivo,
          body: corpoEfetivo ?? "",
          opcoes: opcoesDoEnvio,
        }));
      } else if (input.type === "contact") {
        const sc = outboundMetadata.shared_contact as
          | { name: string; phone_number: string }
          | undefined;
        if (!sc?.phone_number) {
          throw new Error("contact_payload_missing");
        }
        // O envelope leva o cartão em formato AGNÓSTICO (vCard é formato, não
        // provider). Quem traduz para o payload do transporte é o adapter — o
        // de QR inclusive REESCREVE `whatsappId` e `vcard` depois de resolver o
        // wa_id real, então montá-los aqui com o nome do provider seria, além
        // de proibido pelo invariante 1, trabalho jogado fora.
        const telefone = normalizePhoneForDisplay(sc.phone_number);
        const nome = sc.name?.trim() || telefone;
        ({ externalId } = await adapter.send({
          organizationId: ctx.organization_id,
          sessionRef: resolveSessionRef(c.channel_sessions),
          to: chatId,
          providerConversationId: c.provider_conversation_id,
          kind: "contact",
          body: outboundBody ?? nome,
          contact: {
            fullName: nome,
            phoneNumber: telefone,
            whatsappId: phoneToWhatsappId(telefone),
            vcard: buildVcard(nome, telefone),
          },
        }));
      } else {
        ({ externalId } = await adapter.send({
          organizationId: ctx.organization_id,
          sessionRef: resolveSessionRef(c.channel_sessions),
          to: chatId,
          providerConversationId: c.provider_conversation_id,
          kind: tipoEfetivo,
          // `corpoEfetivo` e não `input.body`: no rebaixamento de opções para
          // texto, o pedido não traz corpo — a mensagem É a pergunta numerada.
          body: corpoEfetivo ?? "",
          replyToExternalId: citada?.external_id ?? null,
        }));
      }
      await removerEcoDoProprioEnvio(
        supabase,
        ctx.organization_id,
        c.id,
        message.id,
        externalId,
        externalId ? (adapter.echoExternalIds?.({ externalId, recipient: chatId }) ?? [externalId]) : [],
      );
      const { data: updated } = await supabase
        .from("messages")
        .update({
          status: "sent",
          external_id: externalId,
          ack: 0,
          // Colunas só do template — é o que responde custo e conformidade de
          // janela depois, sem varrer jsonb.
          ...(input.type === "template"
            ? { template_name: input.template_name, template_language: input.template_language }
            : {}),
        })
        .eq("id", message.id)
        .select(MSG_COLS)
        .maybeSingle();
      if (updated) message = updated as unknown as Message;
    } catch (err) {
      const msg = err instanceof Error ? err.message : adapter.codes.unknownError;
      // `storage_sign_failed` fica literal: é falha do NOSSO Storage, não do
      // canal — a URL assinada é montada antes de qualquer coisa tocar o adapter.
      const code = msg.startsWith("storage_sign_failed")
        ? "storage_sign_failed"
        : adapter.codes.sendFailed;

      // Falta de CREDENCIAL não é falha desta mensagem: é canal ainda não
      // conectado, e o desfecho certo é `queued` — a mesma coisa que o ramo de
      // `!isConfigured()` acima grava. Marcar `failed` mandaria o follow-up
      // desistir de uma mensagem que sai sozinha assim que alguém conectar.
      //
      // Este ramo existe porque nem todo canal consegue responder `isConfigured`
      // com honestidade: quando a credencial mora na SESSÃO (conta conectada
      // pela tela) e não no ambiente, um método SÍNCRONO não tem como saber, e
      // responder "não configurado" travaria em `queued` um canal que funciona.
      // Quem sabe é `send()`, que pode consultar o banco — então ele lança, e a
      // tradução do desfecho acontece aqui.
      if (msg.startsWith(adapter.codes.notConfigured)) {
        const { data: emFila } = await supabase
          .from("messages")
          .update({
            metadata: { ...(message.metadata ?? {}), queued_reason: adapter.codes.notConfigured },
          })
          .eq("id", message.id)
          .select(MSG_COLS)
          .maybeSingle();
        if (emFila) message = emFila as unknown as Message;
        return message;
      }

      const { data: updated } = await supabase
        .from("messages")
        .update({
          status: "failed",
          error_code: code,
          error_message: msg,
        })
        .eq("id", message.id)
        .select(MSG_COLS)
        .maybeSingle();
      if (updated) message = updated as unknown as Message;
    }
  }

  const conversationUpdate: {
    last_outbound_at: string;
    last_message_at: string;
    last_message_preview: string;
    unread_count_for_assignee: number;
    bot_silenced_until?: string;
  } = {
    last_outbound_at: now,
    last_message_at: now,
    last_message_preview: previewFrom({
      body: corpoEfetivo ?? undefined,
      media_url: input.media_url,
      media_storage_path: input.media_storage_path,
      type: input.type,
    }),
    // Resposta humana/CRM zera pendências — espelha fn_mark_conversation_message
    // outbound, que o envio pelo CRM não chama (só atualiza colunas à mão).
    unread_count_for_assignee: 0,
  };
  if (ctx.actor.type === "user") {
    const silenceUntil = extendBotSilence(c.bot_silenced_until, now);
    if (silenceUntil) conversationUpdate.bot_silenced_until = silenceUntil;
  }

  const { error: erroConversa } = await supabase
    .from("conversations")
    .update(conversationUpdate)
    .eq("id", c.id);
  if (erroConversa) {
    console.error("[messages.send] não consegui atualizar a conversa", erroConversa.message);
    // O silêncio da IA é a parte que NÃO pode se perder: sem ele, o agente
    // responde por cima da atendente que acabou de falar com o cliente. A
    // mensagem já saiu por este usuário nesta conversa (o envio passou pela
    // autorização acima), então gravar o silêncio pelo admin — escopado pela
    // organização da própria conversa — não amplia o que ele pode fazer.
    if (conversationUpdate.bot_silenced_until) {
      const { error: erroSilencio } = await createAdminClient()
        .from("conversations")
        .update({ bot_silenced_until: conversationUpdate.bot_silenced_until })
        .eq("id", c.id)
        .eq("organization_id", c.organization_id);
      if (erroSilencio) {
        console.error("[messages.send] silêncio da IA não gravado", erroSilencio.message);
      }
    }
  }

  // Envio pelo CRM não passa por `fn_mark_conversation_message` — carimba o
  // contato aqui para /app/contacts refletir a resposta (migration 0162).
  //
  // O `organization_id` entra explícito, e não é redundância: este handler
  // também é chamado pelo agent-engine com o client de SERVICE ROLE, que
  // BYPASSA RLS (`lib/agent-engine/edge/crm/mcp-client.ts` diz isso no próprio
  // cabeçalho: "todo uso filtra organization_id manualmente"). Sem o filtro, a
  // única coisa entre esta escrita e outro tenant seria a confiança em
  // `c.contact_id` — e o anti-pattern nº 10 do CLAUDE.md existe justamente
  // porque essa confiança já falhou antes.
  await supabase
    .from("contacts")
    .update({ last_activity_at: now })
    .eq("id", c.contact_id)
    .eq("organization_id", c.organization_id);

  const a = actorAuditPayload(ctx.actor);
  await audit({
    action: "message.sent",
    actorUserId: a.actorUserId,
    organizationId: c.organization_id,
    resourceType: "message",
    resourceId: message.id,
    requestId: ctx.requestId,
    metadata: { ...a.metadataActor, status: message.status, type: message.type },
  });

  await supabase
    .rpc("emit_event", {
      p_event_type: "message.sent",
      p_entity_kind: "message",
      p_entity_id: message.id,
      p_payload: { status: message.status, conversation_id: c.id },
      p_metadata: { request_id: ctx.requestId, ...a.metadataActor },
      p_organization_id: c.organization_id,
    })
    .then(({ error }) => {
      if (error) console.error("[messages.send] emit_event failed", error.message);
    });

  return message;
}
