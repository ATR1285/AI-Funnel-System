-- Only sanitized traces. No workspace/customer foreign keys.
create table if not exists public.observability_runs (
  id uuid primary key,
  created_at timestamptz not null default now(),
  source text not null check (source in ('sandbox','application')),
  name text not null,
  status text not null,
  duration_ms integer not null,
  payload jsonb not null
);
create index if not exists observability_runs_recent on public.observability_runs(source, created_at desc);
alter table public.observability_runs enable row level security;
revoke all on public.observability_runs from public, anon, authenticated;
grant insert, select, delete on public.observability_runs to service_role;

create extension if not exists pg_cron;
select cron.schedule('buildicy-observability-retention','*/5 * * * *',
  $$delete from public.observability_runs where created_at < now() - interval '7 days'$$);
