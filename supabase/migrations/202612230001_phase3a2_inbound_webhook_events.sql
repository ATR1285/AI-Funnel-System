-- Phase 3A.2: Durable Inbound Webhook Events, Fencing Tokens, & Event Linkage
-- NOTE: Repository migration file only. Do NOT run against a live database without explicit approval.

create table if not exists public.inbound_webhook_events (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  provider text not null check (provider in ('whatsapp', 'email', 'web_chat', 'telephony')),
  provider_event_id text not null,
  state text not null default 'claimed'
    check (state in ('claimed', 'completed', 'failed_retryable', 'failed_permanent')),
  owner_token text,
  generation bigint not null default 1,
  lease_until timestamptz,
  attempts integer not null default 1 check (attempts >= 1),
  last_error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, provider, provider_event_id),
  unique (workspace_id, id)
);

create index if not exists idx_inbound_webhook_events_lease
  on public.inbound_webhook_events (state, lease_until)
  where state in ('claimed', 'failed_retryable');

alter table public.inbound_webhook_events enable row level security;

create policy inbound_webhook_events_select_member
  on public.inbound_webhook_events
  for select
  to authenticated
  using (public.is_workspace_member(workspace_id));

-- Atomic claim RPC using INSERT ... ON CONFLICT DO NOTHING + FOR UPDATE row locking
create or replace function public.claim_inbound_webhook_event(
  p_workspace_id uuid,
  p_provider text,
  p_provider_event_id text,
  p_owner_token text,
  p_lease_seconds integer default 120
)
returns table (
  claim_status text,
  event_id uuid,
  generation bigint,
  lease_until timestamptz,
  attempts integer
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := now();
  v_lease timestamptz := now() + make_interval(secs => greatest(10, least(3600, coalesce(p_lease_seconds, 120))));
  v_row public.inbound_webhook_events%rowtype;
begin
  insert into public.inbound_webhook_events (
    workspace_id, provider, provider_event_id, state, owner_token, generation, lease_until, attempts, created_at, updated_at
  ) values (
    p_workspace_id, p_provider, p_provider_event_id, 'claimed', p_owner_token, 1, v_lease, 1, v_now, v_now
  )
  on conflict (workspace_id, provider, provider_event_id) do nothing
  returning * into v_row;

  if found then
    return query select 'claimed'::text, v_row.id, v_row.generation, v_row.lease_until, v_row.attempts;
    return;
  end if;

  select * into v_row
  from public.inbound_webhook_events
  where workspace_id = p_workspace_id
    and provider = p_provider
    and provider_event_id = p_provider_event_id
  for update;

  if v_row.state = 'completed' then
    return query select 'completed'::text, v_row.id, v_row.generation, v_row.lease_until, v_row.attempts;
    return;
  end if;

  if v_row.state = 'failed_permanent' then
    return query select 'failed_permanent'::text, v_row.id, v_row.generation, v_row.lease_until, v_row.attempts;
    return;
  end if;

  if v_row.state = 'claimed' and v_row.lease_until is not null and v_row.lease_until > v_now then
    return query select 'in_progress'::text, v_row.id, v_row.generation, v_row.lease_until, v_row.attempts;
    return;
  end if;

  update public.inbound_webhook_events
  set state = 'claimed',
      owner_token = p_owner_token,
      generation = v_row.generation + 1,
      lease_until = v_lease,
      attempts = v_row.attempts + 1,
      updated_at = v_now
  where id = v_row.id
  returning * into v_row;

  return query select 'reclaimed'::text, v_row.id, v_row.generation, v_row.lease_until, v_row.attempts;
end;
$$;

revoke all on function public.claim_inbound_webhook_event(uuid, text, text, text, integer) from public;
grant execute on function public.claim_inbound_webhook_event(uuid, text, text, text, integer) to service_role;

-- Additive nullable linkage on conversation_messages (prevents duplicate messages per inbound event)
alter table public.conversation_messages
  add column if not exists inbound_event_id uuid;

create unique index if not exists idx_conversation_messages_inbound_event
  on public.conversation_messages (workspace_id, inbound_event_id)
  where inbound_event_id is not null;

-- Additive nullable linkage on follow_up_tasks (one review task per inbound event + conversation FK)
alter table public.follow_up_tasks
  add column if not exists inbound_event_id uuid,
  add column if not exists conversation_id uuid;

create unique index if not exists idx_follow_up_tasks_inbound_event
  on public.follow_up_tasks (workspace_id, inbound_event_id)
  where inbound_event_id is not null;

-- Composite tenant-safe foreign keys (added NOT VALID so existing rows are not blocked during rollout).
-- Both referenced unique constraints are verified:
--   - public.inbound_webhook_events: unique (workspace_id, id) (line 19 above)
--   - public.conversations: unique (workspace_id, id) (202611200006_knowledge_conversations_admin.sql:16)
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'fk_conversation_messages_inbound_event_ws'
  ) then
    alter table public.conversation_messages
      add constraint fk_conversation_messages_inbound_event_ws
      foreign key (workspace_id, inbound_event_id)
      references public.inbound_webhook_events (workspace_id, id)
      on delete set null (inbound_event_id)
      not valid;
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'fk_follow_up_tasks_conversation_ws'
  ) then
    alter table public.follow_up_tasks
      add constraint fk_follow_up_tasks_conversation_ws
      foreign key (workspace_id, conversation_id)
      references public.conversations (workspace_id, id)
      on delete set null (conversation_id)
      not valid;
  end if;
end $$;

-- Read-only audit queries to run BEFORE validating constraints (DO NOT execute automatically):
-- select count(*) as orphan_msg_events from public.conversation_messages m
--   where m.inbound_event_id is not null
--     and not exists (select 1 from public.inbound_webhook_events e where e.workspace_id = m.workspace_id and e.id = m.inbound_event_id);
-- select count(*) as orphan_task_convs from public.follow_up_tasks t
--   where t.conversation_id is not null
--     and not exists (select 1 from public.conversations c where c.workspace_id = t.workspace_id and c.id = t.conversation_id);
--
-- Once both audit queries return 0, validate:
-- alter table public.conversation_messages validate constraint fk_conversation_messages_inbound_event_ws;
-- alter table public.follow_up_tasks validate constraint fk_follow_up_tasks_conversation_ws;
