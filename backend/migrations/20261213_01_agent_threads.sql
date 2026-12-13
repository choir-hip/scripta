-- Migration date: 2026-12-13
--
-- Mission 21 S6 (B1): agent principals, thread grants, delivery credentials,
-- and content-free delivery records (docs/reports/mission-21-s6-artifact-threads-design-2026-12-13.md).
--
-- 1. Widen public.matrix_accounts so `kind` accepts `'agent'` with an
--    `a` + 20 base32 localpart (`^a[a-z2-7]{20}$`), while `person` and
--    `reset_sink` keep `^p[a-z2-7]{20}$`. The partial unique index
--    `matrix_accounts_one_person_per_home` (where kind = 'person') already
--    permits one owner to hold multiple `agent` accounts.
-- 2. Add `agent_principals`, `agent_thread_grants`,
--    `agent_delivery_credentials`, and `agent_deliveries`.
--    Privacy invariant: `agent_deliveries` stores host and URL SHA-256 only
--    — never a title, URL, or content.

alter table public.matrix_accounts
  drop constraint if exists matrix_accounts_kind_check;
alter table public.matrix_accounts
  add constraint matrix_accounts_kind_check
    check (kind in ('person', 'reset_sink', 'agent'));

alter table public.matrix_accounts
  drop constraint if exists matrix_accounts_localpart_format;
alter table public.matrix_accounts
  add constraint matrix_accounts_localpart_format check (
    (kind in ('person', 'reset_sink') and localpart ~ '^p[a-z2-7]{20}$')
    or (kind = 'agent' and localpart ~ '^a[a-z2-7]{20}$')
  );

create table if not exists public.agent_principals (
  id uuid primary key default gen_random_uuid(),
  matrix_account_id uuid not null references public.matrix_accounts(id),
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  runtime text not null,
  device_id text,
  state text not null default 'active',
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_reason text,
  constraint agent_principals_matrix_account_key unique (matrix_account_id),
  constraint agent_principals_runtime_check
    check (runtime in ('private-agent', 'computer')),
  constraint agent_principals_state_check
    check (state in ('active', 'revoked'))
);
create index if not exists agent_principals_owner_idx
  on public.agent_principals(owner_user_id, state);

create table if not exists public.agent_thread_grants (
  id uuid primary key default gen_random_uuid(),
  principal_id uuid not null references public.agent_principals(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  room_id text not null,
  label text not null,
  kinds text[] not null
    default array['document', 'image', 'video', 'audio', 'interactive_code', 'external']::text[],
  max_per_hour integer not null default 10,
  max_per_day integer not null default 40,
  standing boolean not null default false,
  expires_at timestamptz not null,
  state text not null default 'pending',
  revoke_reason text,
  created_at timestamptz not null default now(),
  activated_at timestamptz,
  revoked_at timestamptz,
  constraint agent_thread_grants_label_check
    check (char_length(label) between 1 and 120),
  constraint agent_thread_grants_kinds_check check (
    cardinality(kinds) between 1 and 6
    and kinds <@ array['document', 'image', 'video', 'audio', 'interactive_code', 'external']::text[]
  ),
  constraint agent_thread_grants_max_per_hour_check check (max_per_hour > 0),
  constraint agent_thread_grants_max_per_day_check check (max_per_day > 0),
  constraint agent_thread_grants_rate_order_check check (max_per_day >= max_per_hour),
  constraint agent_thread_grants_state_check
    check (state in ('pending', 'active', 'revoked')),
  constraint agent_thread_grants_revoke_reason_check check (
    revoke_reason is null
    or revoke_reason in (
      'owner',
      'removed',
      'owner-left',
      'offboarding',
      'account-deleted',
      'identity-changed',
      'expired'
    )
  )
);
create index if not exists agent_thread_grants_owner_idx
  on public.agent_thread_grants(owner_user_id, state, created_at desc);
create index if not exists agent_thread_grants_principal_room_idx
  on public.agent_thread_grants(principal_id, room_id, state);
create index if not exists agent_thread_grants_room_idx
  on public.agent_thread_grants(room_id, state);
create unique index if not exists agent_thread_grants_live_principal_room_key
  on public.agent_thread_grants(principal_id, room_id)
  where state in ('pending', 'active');

create table if not exists public.agent_delivery_credentials (
  id uuid primary key default gen_random_uuid(),
  principal_id uuid not null references public.agent_principals(id) on delete cascade,
  secret_sha256 text not null,
  label text,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  constraint agent_delivery_credentials_secret_sha256_key unique (secret_sha256),
  constraint agent_delivery_credentials_secret_sha256_format
    check (secret_sha256 ~ '^[0-9a-f]{64}$'),
  constraint agent_delivery_credentials_label_check
    check (label is null or char_length(label) between 1 and 120)
);
create index if not exists agent_delivery_credentials_principal_idx
  on public.agent_delivery_credentials(principal_id, revoked_at);

create table if not exists public.agent_deliveries (
  id uuid primary key default gen_random_uuid(),
  grant_id uuid not null references public.agent_thread_grants(id) on delete cascade,
  principal_id uuid not null references public.agent_principals(id) on delete cascade,
  txn_id text not null,
  kind text not null,
  url_host text not null,
  url_sha256 text not null,
  event_id text,
  state text not null,
  refusal_code text,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint agent_deliveries_grant_txn_key unique (grant_id, txn_id),
  constraint agent_deliveries_kind_check check (
    kind in ('document', 'image', 'video', 'audio', 'interactive_code', 'external')
  ),
  constraint agent_deliveries_url_sha256_format
    check (url_sha256 ~ '^[0-9a-f]{64}$'),
  constraint agent_deliveries_state_check
    check (state in ('queued', 'sent', 'refused', 'failed'))
);
create index if not exists agent_deliveries_grant_created_idx
  on public.agent_deliveries(grant_id, created_at desc);
create index if not exists agent_deliveries_principal_created_idx
  on public.agent_deliveries(principal_id, created_at desc);

alter table public.agent_principals enable row level security;
alter table public.agent_thread_grants enable row level security;
alter table public.agent_delivery_credentials enable row level security;
alter table public.agent_deliveries enable row level security;

revoke all on table public.agent_principals from public, anon, authenticated;
revoke all on table public.agent_thread_grants from public, anon, authenticated;
revoke all on table public.agent_delivery_credentials from public, anon, authenticated;
revoke all on table public.agent_deliveries from public, anon, authenticated;

grant select, insert, update, delete on public.agent_principals to service_role;
grant select, insert, update, delete on public.agent_thread_grants to service_role;
grant select, insert, update, delete on public.agent_delivery_credentials to service_role;
grant select, insert, update, delete on public.agent_deliveries to service_role;
