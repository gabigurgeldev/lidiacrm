-- 0257_event_log_indices_e_poda — o banco para de varrer o event_log inteiro.
--
-- O QUÊ: índices parciais por tipo para a fila (`pending`) e para o reaper
-- (`processing`) do event_log; índices para a thread do Inbox, para a última
-- mensagem por contato, para o resgate de `queued`, para a linha do tempo do
-- contato e para o rodízio; remoção de um GIN sem leitor; e
-- `fn_podar_event_log`, a poda que o cron `data-retention` passa a chamar.
--
-- POR QUÊ (medido numa instalação real, pg_stat_statements):
--   - o claim e o reaper do agent-engine (`lib/agent-engine/edge/crm/drain.ts`)
--     filtram `event_type + status` sem `organization_id`. Todo índice do
--     event_log começava por `organization_id`, então cada tick (a cada poucos
--     segundos) era uma varredura sequencial: ~1,4 mi de chamadas a 115–130 ms,
--     5,4 mi de seq scans na tabela — quase metade do tempo do banco;
--   - o event_log não tinha retenção. Eventos de tipos sem consumidor ficam
--     `pending` para sempre (registros que também caem na fila) e os
--     terminais nunca saíam;
--   - a thread do Inbox ordena por `sent_at desc, id desc`; com o índice
--     (conversation_id, sent_at) o desempate lia a conversa inteira do disco.
--
-- Idempotente: `if not exists` / `create or replace`. Nenhuma linha muda aqui —
-- a poda só roda quando o cron a chama. Sem `concurrently` (o runner envolve a
-- migration em transação); os índices são pequenos ou parciais.

-- Fila do agente e drain: o claim filtra `event_type + status` sem
-- `organization_id`, e todo índice anterior começava por `organization_id`.
create index if not exists event_log_pendente_por_tipo_idx
  on public.event_log (event_type, created_at)
  where status = 'pending';

-- Reaper de `processing` (roda a cada tick do worker).
create index if not exists event_log_processando_por_tipo_idx
  on public.event_log (event_type, updated_at)
  where status = 'processing';

-- GIN sem nenhum leitor (idx_scan = 0 medido) e reescrito a cada UPDATE de
-- `consumed_by` — custo de escrita na tabela mais quente, sem retorno.
drop index if exists public.event_log_consumed_by_gin;

-- Thread do Inbox: `order by sent_at desc, id desc limit N`. O índice antigo
-- (conversation_id, sent_at) obrigava a ler a conversa inteira para desempatar.
create index if not exists idx_messages_conversa_sent_id
  on public.messages (conversation_id, sent_at desc, id desc);
-- O novo cobre tudo o que o antigo cobria (mesmo prefixo): manter os dois é
-- escrever duas vezes em cada INSERT da tabela mais quente. O TTFR das métricas
-- (0037) passa a usar o novo — `tests/invariants/gov-8-metrics.test.ts`.
drop index if exists public.idx_messages_conversation_sent;

-- Última mensagem de cada contato (contato do agente, coordenador).
create index if not exists idx_messages_org_contato_sent
  on public.messages (organization_id, contact_id, sent_at desc);

-- Resgate de envio da IA preso em `queued` (session-reconciler).
create index if not exists idx_messages_queued_created
  on public.messages (created_at)
  where status = 'queued';

-- Linha do tempo do contato (filtra só `contact_id`).
create index if not exists idx_lead_activities_contato_perf
  on public.crm_lead_activities (contact_id, performed_at desc);

-- Rodízio: último evento de atribuição de cada atendente.
create index if not exists idx_cae_org_destino_created
  on public.conversation_assignment_events (organization_id, to_user_id, created_at desc);

-- FK `on delete set null` para event_log: sem índice, cada evento podado
-- varreria a tabela de execuções inteira.
create index if not exists idx_automation_rule_runs_event
  on public.automation_rule_runs (event_id)
  where event_id is not null;

-- Poda do event_log, chamada em lotes pelo cron `data-retention`.
--
-- Duas regras, as duas com piso NO CORPO (vale para qualquer chamador):
--   1. `done`/`dead` mais velhos que a retenção — piso de 90 dias, que é a
--      janela mais longa que uma tela lê (uso de IA: 90 dias de handoffs);
--   2. `pending` com mais de 30 dias e sem próxima tentativa marcada. Nenhum
--      consumidor deixa evento pendente por 30 dias (o backoff mais longo é de
--      minutos): o que sobra ali é tipo sem consumidor — registro de auditoria
--      que também caiu na fila e nunca ia sair dela.
-- Sem seletor de organização, entidade ou tipo.
create or replace function public.fn_podar_event_log(
  p_retencao_dias int default null,
  p_limite int default null
) returns int
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_dias int := greatest(coalesce(p_retencao_dias, 90), 90);
  v_limite int := least(greatest(coalesce(p_limite, 1000), 1), 10000);
  v_terminais int;
  v_pendentes int;
begin
  with vencidos as (
    select e.id
      from public.event_log e
     where e.status in ('done', 'dead')
       and e.created_at < now() - make_interval(days => v_dias)
     order by e.created_at
     limit v_limite
  )
  delete from public.event_log e
   using vencidos v
   where e.id = v.id;
  get diagnostics v_terminais = row_count;

  with abandonados as (
    select e.id
      from public.event_log e
     where e.status = 'pending'
       and e.created_at < now() - interval '30 days'
       and (e.next_attempt_at is null or e.next_attempt_at < now())
     order by e.created_at
     limit v_limite
  )
  delete from public.event_log e
   using abandonados a
   where e.id = a.id;
  get diagnostics v_pendentes = row_count;

  return v_terminais + v_pendentes;
end;
$$;

revoke execute on function public.fn_podar_event_log(int, int) from public, anon, authenticated;
grant  execute on function public.fn_podar_event_log(int, int) to service_role;
