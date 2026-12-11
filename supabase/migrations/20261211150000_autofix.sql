-- Factorial auto-correction: tables, access rules and daily schedule.
-- Everything is prefixed autofix_ so it never touches the other apps in this project.

-- Who may use the dashboard (username → Supabase Auth email)
create table if not exists public.autofix_staff (
  username     text primary key,
  email        text not null unique,
  display_name text,
  created_at   timestamptz not null default now()
);

-- Single row of settings, editable from the dashboard
create table if not exists public.autofix_settings (
  id         int primary key default 1 check (id = 1),
  config     jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by text
);

create table if not exists public.autofix_runs (
  id           uuid primary key default gen_random_uuid(),
  work_date    date not null,
  dry_run      boolean not null,
  trigger      text not null default 'cron',
  triggered_by text,
  status       text not null default 'running' check (status in ('running','done','error')),
  error        text,
  stats        jsonb,
  created_at   timestamptz not null default now(),
  finished_at  timestamptz
);
create index if not exists autofix_runs_date_idx on public.autofix_runs (work_date desc, created_at desc);

create table if not exists public.autofix_fixes (
  id            uuid primary key default gen_random_uuid(),
  run_id        uuid not null references public.autofix_runs(id) on delete cascade,
  work_date     date not null,
  employee_id   text not null,
  employee_name text,
  team          text,
  type          text not null,
  summary       text,
  basis         text,
  evidence      text,
  ops           jsonb not null,
  results       jsonb,
  status        text not null check (status in ('proposed','applied','failed','undone','undo_failed','dismissed')),
  error         text,
  acted_by      text,
  acted_at      timestamptz,
  created_at    timestamptz not null default now()
);
create index if not exists autofix_fixes_date_idx on public.autofix_fixes (work_date desc);

create table if not exists public.autofix_reviews (
  id            uuid primary key default gen_random_uuid(),
  run_id        uuid not null references public.autofix_runs(id) on delete cascade,
  work_date     date not null,
  employee_id   text not null,
  employee_name text,
  type          text not null,
  reason        text,
  handled       boolean not null default false,
  handled_by    text,
  handled_at    timestamptz,
  note          text,
  created_at    timestamptz not null default now()
);
create index if not exists autofix_reviews_date_idx on public.autofix_reviews (work_date desc);

-- ── access rules ─────────────────────────────────────────────
create or replace function public.autofix_is_staff()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.autofix_staff s where lower(s.email) = lower(auth.jwt() ->> 'email'));
$$;

-- Login screen: turn a username ("melissa") into the account email.
create or replace function public.autofix_login_email(p_username text)
returns text language sql stable security definer set search_path = public as $$
  select email from public.autofix_staff where username = lower(trim(p_username));
$$;
revoke all on function public.autofix_login_email(text) from public;
grant execute on function public.autofix_login_email(text) to anon, authenticated;

alter table public.autofix_staff    enable row level security;
alter table public.autofix_settings enable row level security;
alter table public.autofix_runs     enable row level security;
alter table public.autofix_fixes    enable row level security;
alter table public.autofix_reviews  enable row level security;

create policy autofix_staff_read    on public.autofix_staff    for select to authenticated using (public.autofix_is_staff());
create policy autofix_settings_read on public.autofix_settings for select to authenticated using (public.autofix_is_staff());
create policy autofix_settings_edit on public.autofix_settings for update to authenticated using (public.autofix_is_staff()) with check (public.autofix_is_staff());
create policy autofix_runs_read     on public.autofix_runs     for select to authenticated using (public.autofix_is_staff());
create policy autofix_fixes_read    on public.autofix_fixes    for select to authenticated using (public.autofix_is_staff());
create policy autofix_reviews_read  on public.autofix_reviews  for select to authenticated using (public.autofix_is_staff());
create policy autofix_reviews_edit  on public.autofix_reviews  for update to authenticated using (public.autofix_is_staff()) with check (public.autofix_is_staff());

-- Staff may only change these columns directly; everything else goes through the Edge Function.
revoke insert, update, delete on public.autofix_staff, public.autofix_settings, public.autofix_runs, public.autofix_fixes, public.autofix_reviews from anon, authenticated;
revoke select on public.autofix_staff, public.autofix_settings, public.autofix_runs, public.autofix_fixes, public.autofix_reviews from anon;
grant select on public.autofix_staff, public.autofix_settings, public.autofix_runs, public.autofix_fixes, public.autofix_reviews to authenticated;
grant update (config, updated_at, updated_by) on public.autofix_settings to authenticated;
grant update (handled, handled_by, handled_at, note) on public.autofix_reviews to authenticated;

-- ── seed ─────────────────────────────────────────────────────
insert into public.autofix_settings (id, config) values (1, jsonb_build_object(
  'dryRun', true,
  'ntfyServer', 'https://ntfy.sh',
  'ntfyTopic', 'cabaneetcie-pointages-' || substr(md5(gen_random_uuid()::text), 1, 10),
  'consensusShare', 0.5, 'minPeers', 3, 'toleranceMin', 10, 'sameSlotMin', 45,
  'historyDays', 28, 'maxFixesPerRun', 25,
  'rules', jsonb_build_object('forgottenClockOut', true, 'missingBreakReturn', true, 'shortBreak', true),
  'excludedTeams', '[]'::jsonb
)) on conflict (id) do nothing;

insert into public.autofix_staff (username, email, display_name) values
  ('helene',  'helene@cabaneetcie.fr', 'Hélène'),
  ('pauline', 'pauline@gmao.cabane',   'Pauline'),
  ('melissa', 'melissa@pointages.cabane', 'Melissa BESSE')
on conflict (username) do nothing;

-- ── daily schedule ───────────────────────────────────────────
-- Shared secret between pg_cron and the Edge Function (never leaves the database).
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'autofix_cron_secret') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(24), 'hex'), 'autofix_cron_secret', 'pg_cron → autofix Edge Function');
  end if;
end $$;

create or replace function public.autofix_check_cron_secret(p_secret text)
returns boolean language sql stable security definer set search_path = public, vault as $$
  select exists (select 1 from vault.decrypted_secrets where name = 'autofix_cron_secret' and decrypted_secret = p_secret);
$$;
revoke all on function public.autofix_check_cron_secret(text) from public, anon, authenticated;
grant execute on function public.autofix_check_cron_secret(text) to service_role;

-- 05:15 UTC = 06:15 Paris (winter) / 07:15 (summer); corrects yesterday.
select cron.schedule('autofix-daily', '15 5 * * *', $cron$
  select net.http_post(
    url     := 'https://imshktitkfqtszpuwcwf.supabase.co/functions/v1/autofix',
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'x-autofix-cron', (select decrypted_secret from vault.decrypted_secrets where name = 'autofix_cron_secret')),
    body    := '{"action":"run"}'::jsonb,
    timeout_milliseconds := 10000
  );
$cron$);

-- Send NTFY from the database (own IP) like gmao_ntfy does: ntfy.sh rate-limits the
-- shared Edge Function IPs. Only the Edge Function (service_role) may call it.
create or replace function public.autofix_ntfy(p_url text, p_body jsonb, p_headers jsonb default '{}'::jsonb)
returns bigint language plpgsql security definer set search_path = public, extensions as $$
declare req bigint;
begin
  select net.http_post(url := p_url, body := p_body,
    headers := coalesce(p_headers, '{}'::jsonb) || '{"Content-Type":"application/json"}'::jsonb,
    timeout_milliseconds := 5000) into req;
  return req;
end $$;
revoke all on function public.autofix_ntfy(text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.autofix_ntfy(text, jsonb, jsonb) to service_role;
revoke execute on function public.autofix_is_staff() from public, anon;
