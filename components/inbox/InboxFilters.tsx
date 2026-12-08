"use client";
import { useT } from "@/hooks/i18n/useT";
import { useEffect, useState } from "react";
import { FunnelSimple, MagnifyingGlass } from "@/lib/ui/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TipoDeCanal } from "@/components/channels/TipoDeCanal";
import { channelLabel, useChannelSessions } from "@/hooks/channels/useChannelSessions";
import { useAuth } from "@/hooks/auth/AuthProvider";
import { useTags } from "@/hooks/tags/useTags";
import { TagChip } from "@/components/tags/TagChip";
import { useConversationCounts } from "@/hooks/inbox/useConversationCounts";
import type { Role, VisibilityMode } from "@/lib/auth/types";
import type { ConversationSort } from "@/lib/schemas/messaging";
import { cn } from "@/lib/utils";

export type InboxTab = "unassigned" | "mine" | "all" | "closed" | "ai";

const INBOX_TABS: { value: InboxTab; label: string }[] = [
  { value: "unassigned", label: "Fila" },
  { value: "mine", label: "Minhas" },
  { value: "all", label: "Todas" },
  { value: "closed", label: "Fechadas" },
  { value: "ai", label: "IA" },
];

/**
 * Visões visíveis por papel + escopo (G4-02, acceptance 1). 'Todas' fica oculta
 * para `agent` quando visibility_mode ≠ 'all'; viewer/manager/admin sempre veem.
 * É apenas cosmético — a RLS (G4-01) é quem garante o escopo mesmo via ?filter=all.
 */
export function visibleInboxTabs(role: Role, mode: VisibilityMode | undefined): InboxTab[] {
  const hideAll = role === "agent" && mode !== "all";
  return INBOX_TABS.filter((t) => !(t.value === "all" && hideAll)).map((t) => t.value);
}

export interface InboxFiltersValue {
  tab: InboxTab;
  search: string;
  onlyUnread: boolean;
  channel_session_id?: string;
  tag?: string;
  /** Ausente = ordem padrão da aba (ver `ordemPadraoDaAba`). */
  sort?: ConversationSort;
}

/**
 * A ordem que cada aba usa quando ninguém escolheu: a Fila existe para
 * atender quem espera há mais tempo; as demais são histórico de atividade.
 * Espelha a regra do handler (`listConversationsHandler`).
 */
export function ordemPadraoDaAba(tab: InboxTab): ConversationSort {
  return tab === "unassigned" ? "espera" : "recentes";
}

interface Props {
  value: InboxFiltersValue;
  onChange: (next: InboxFiltersValue) => void;
}

/**
 * O topo da coluna de conversas.
 *
 * ═══ O que mudou de forma, e por quê ═══
 *
 * Eram CINCO controles empilhados — busca, número, tag, abas e um interruptor —
 * ocupando ~180px fixos numa coluna de 272px. Num notebook isso é um quarto da
 * altura gasto em filtros que se tocam uma vez por dia, e a lista de conversas
 * (o motivo da coluna existir) começava abaixo da dobra.
 *
 * Agora: busca, uma linha com o número e um botão de filtros, e as visões como
 * pílulas roláveis.
 *
 * ═══ ⚠️ O QUE **NÃO** FOI PARA DENTRO DO POPOVER, e a razão é um caso medido ═══
 *
 * O seletor de número FICA sempre visível. Existe um estado — filtro apontando
 * para um canal que o operador acabou de excluir — em que ele é o ÚNICO jeito de
 * voltar para "Todos os números"; sem ele à mão, o inbox segue filtrado,
 * possivelmente vazio, sem nada na tela explicando por quê. Esse caso tem teste
 * próprio (`inbox-filters-scope.test.tsx`), e escondê-lo atrás de um clique o
 * quebraria em silêncio.
 *
 * Tag e "apenas não lidos" recolhem porque não carregam estado que a pessoa
 * precise ver de relance — e, quando carregam, o contador no botão diz.
 */
export function InboxFilters({ value, onChange }: Props) {
  const t = useT();
  const [searchInput, setSearchInput] = useState(value.search);
  // 1 min: a lista de números só alimenta o seletor, e número novo é raro.
  const { data: channels } = useChannelSessions({ refetchInterval: 60_000 });
  const { activeOrg } = useAuth();
  // O filtro é por tag do CONTATO, e as opções são o catálogo (migration 0248):
  // a mesma lista, com a mesma cor, que o atendente usa para aplicar a tag.
  const { data: catalogoDeTags } = useTags();
  const { data: counts } = useConversationCounts(activeOrg?.orgId ?? null);

  const tabs = activeOrg
    ? visibleInboxTabs(activeOrg.role, activeOrg.visibility_mode)
    : INBOX_TABS.map((t) => t.value);
  const countFor: Partial<Record<InboxTab, number>> = {
    unassigned: counts?.unassigned,
    mine: counts?.mine,
    all: counts?.all,
  };
  // Filtrar por um número que saiu da lista (o operador acabou de excluir o
  // canal) deixa o inbox mostrando um subconjunto — às vezes vazio — sem nada na
  // tela dizendo que há filtro. O número some do dropdown junto com o canal, e o
  // alternador inteiro sumiria com ele se sobrasse menos de dois.
  const filtroForaDaLista =
    value.channel_session_id != null &&
    channels != null &&
    !channels.some((c) => c.id === value.channel_session_id);
  // Alternador só aparece com 2+ números — com um só não há o que alternar.
  const showChannelSwitch = (channels?.length ?? 0) >= 2 || filtroForaDaLista;
  const temTags = (catalogoDeTags?.length ?? 0) > 0 || !!value.tag;
  // O contador do botão. Sem ele, um filtro esquecido dentro do popover deixa a
  // lista curta sem nenhum sinal na tela — o mesmo defeito que o seletor de
  // número resolve ficando à mostra.
  const ordemPadrao = ordemPadraoDaAba(value.tab);
  const ordem = value.sort ?? ordemPadrao;
  // Ordem fora do padrão conta como filtro: a Fila em "mais recentes" some com
  // o 1º/2º da tela, e sem o número no botão isso pareceria defeito.
  const filtrosAtivos =
    (value.tag ? 1 : 0) + (value.onlyUnread ? 1 : 0) + (ordem !== ordemPadrao ? 1 : 0);

  // Debounce search input → propagate to parent.
  useEffect(() => {
    const t = setTimeout(() => {
      if (searchInput !== value.search) {
        onChange({ ...value, search: searchInput });
      }
    }, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchInput]);

  return (
    <div className="border-border/60 border-b bg-background">
      <div className="px-3 pb-2.5 pt-3">
        <div className="relative">
          <MagnifyingGlass
            size={17}
            weight="regular"
            className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-text-muted"
            aria-hidden
          />
          <Input
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder={t("Pesquisar conversa")}
            className="h-10 rounded-lg border-transparent bg-surface-elevated pl-11 text-[15px] focus-visible:border-border"
            aria-label={t("Buscar conversas")}
          />
        </div>
      </div>

      {/* Sempre visível: a ordenação vale para toda org, com ou sem tags. */}
      <div className="flex items-center gap-2 px-3 pb-2.5">
        {showChannelSwitch && (
          <Select
            value={value.channel_session_id ?? "all"}
            onValueChange={(v) =>
              onChange({ ...value, channel_session_id: v === "all" ? undefined : v })
            }
          >
            <SelectTrigger
              className="border-border/70 h-8 min-w-0 flex-1 rounded-full text-[13px]"
              aria-label={t("Filtrar por número de WhatsApp")}
            >
              <SelectValue placeholder={t("Todos os números")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("Todos os números")}</SelectItem>
              {filtroForaDaLista && value.channel_session_id != null && (
                <SelectItem value={value.channel_session_id}>{t("Número removido")}</SelectItem>
              )}
              {channels?.map((c) => (
                <SelectItem key={c.id} value={c.id}>
                  {/*
                      O NOME E O TIPO juntos, porque a escolha é das duas coisas.
                      Dois números com nomes parecidos podem ter regras de envio
                      opostas — no canal oficial existe a janela de 24h, no
                      número por QR não existe —, e até aqui o seletor mostrava
                      só o apelido. Ver `lib/channels/tipo-de-conexao.ts`.
                    */}
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate">{channelLabel(c, t)}</span>
                    <TipoDeCanal provider={c.provider} className="shrink-0" />
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}

        <Popover>
          <PopoverTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              className={cn(
                "ml-auto h-8 shrink-0 gap-1.5 rounded-full px-2.5 text-xs",
                filtrosAtivos > 0 && "border-accent text-accent",
              )}
              aria-label={t("Mais filtros")}
              data-testid="inbox-mais-filtros"
            >
              <FunnelSimple size={14} aria-hidden />
              {filtrosAtivos > 0 && (
                <span className="tabular-nums" data-testid="inbox-filtros-ativos">
                  {filtrosAtivos}
                </span>
              )}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-60 space-y-3 rounded-[14px]">
            <div className="space-y-1.5">
              <Label className="text-xs text-text-muted">{t("Ordenar por")}</Label>
              <Select
                value={ordem}
                onValueChange={(v) =>
                  onChange({
                    ...value,
                    // Voltar ao padrão da aba limpa a escolha, para a ordem
                    // seguir a aba quando o atendente trocar de aba.
                    sort: v === ordemPadrao ? undefined : (v as ConversationSort),
                  })
                }
              >
                <SelectTrigger
                  className="h-8 text-sm"
                  aria-label={t("Ordenar conversas")}
                  data-testid="inbox-ordenar"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="recentes">{t("Mensagens mais recentes")}</SelectItem>
                  <SelectItem value="espera">{t("Esperando há mais tempo")}</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {temTags && (
              <div className="space-y-1.5">
                <Label className="text-xs text-text-muted">{t("Tag do contato")}</Label>
                <Select
                  value={value.tag ?? "all"}
                  onValueChange={(v) => onChange({ ...value, tag: v === "all" ? undefined : v })}
                >
                  <SelectTrigger className="h-8 text-sm" aria-label={t("Filtrar por tag")}>
                    <SelectValue placeholder={t("Todas as tags")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{t("Todas as tags")}</SelectItem>
                    {catalogoDeTags?.map((tag) => (
                      <SelectItem key={tag.id} value={tag.name}>
                        <TagChip nome={tag.name} cor={tag.color} tamanho="sm" />
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            <div className="flex items-center justify-between">
              <Label htmlFor="only-unread" className="text-xs text-text-muted">
                {t("Apenas não lidos")}
              </Label>
              <Switch
                id="only-unread"
                checked={value.onlyUnread}
                onCheckedChange={(v) => onChange({ ...value, onlyUnread: v })}
              />
            </div>
          </PopoverContent>
        </Popover>
      </div>

      {/*
        ⚠️ CONTINUA SENDO O `Tabs` DO RADIX, e a caixa é que mudou.

        Era um `grid` de N colunas iguais: em 272px cada visão ficava com 54px e
        "Fechadas" truncava. Agora são pílulas de largura própria que rolam na
        horizontal — o que cabe, cabe; o que não cabe, alcança-se arrastando.

        Trocar por `<button>` soltos teria custado o `role="tab"`, a navegação
        por seta e o `aria-selected` que três testes usam como seletor — e que
        são a diferença entre uma fila de botões e um seletor de visão para quem
        usa leitor de tela.
      */}
      <Tabs value={value.tab} onValueChange={(v) => onChange({ ...value, tab: v as InboxTab })}>
        {/* UMA fileira, rolável de lado (como os filtros do WhatsApp): quebrar em
            duas linhas deixava "IA" sozinho embaixo, com cara de defeito. */}
        <TabsList className="nav-rolagem flex h-auto w-full flex-nowrap justify-start gap-1.5 overflow-x-auto rounded-none bg-transparent px-3 pb-3 pt-0">
          {tabs.map((tab) => {
            const meta = INBOX_TABS.find((t) => t.value === tab)!;
            const count = countFor[tab];
            return (
              <TabsTrigger
                key={tab}
                value={tab}
                // Pílulas de mensageiro: cinza quando desligada, verde quando é a
                // visão aberta. Todas com a MESMA altura e o mesmo respiro — era o
                // "Fila 27" colado no "Minhas 1" que fazia a fileira parecer
                // amontoada.
                className="hover:bg-surface-elevated/70 h-8 shrink-0 gap-1.5 rounded-full bg-surface-elevated px-3.5 text-[13px] font-normal text-text-muted transition-colors hover:text-foreground data-[state=active]:bg-accent-soft data-[state=active]:font-medium data-[state=active]:text-accent data-[state=active]:shadow-none"
              >
                {t(meta.label)}
                {typeof count === "number" && count > 0 && (
                  // Bolinha, e não um número solto do mesmo tamanho do rótulo:
                  // antes "Fila 10" lia-se como um nome de duas palavras.
                  <span className="bg-background/80 rounded-full px-1.5 text-[11px] font-medium tabular-nums">
                    {count}
                  </span>
                )}
              </TabsTrigger>
            );
          })}
        </TabsList>
      </Tabs>
    </div>
  );
}
