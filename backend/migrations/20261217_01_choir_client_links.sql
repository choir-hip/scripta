-- Migration date: 2026-12-17
--
-- Mission 22: durable links between Scripta accounts and Choir accounts /
-- Choir computers. Both tables are additive and service-role-only; Choir's
-- own auth and vmctl ownership registry stay authoritative. The credential on
-- the identity link is a sealed computer-bound Choir API key, never a
-- password/passkey or owner-wide key.

create table if not exists public.choir_identity_links (
  id uuid primary key default gen_random_uuid(),
  scripta_user_id uuid not null unique
    references auth.users(id) on delete cascade,
  choir_host text not null,
  choir_user_id text not null,
  state text not null default 'linked'
    check (state in ('linked', 'grace', 'revoked')),
  proof text not null
    check (proof in ('verified_email', 'explicit_claim', 'admin_import')),
  choir_credential_ciphertext text,
  choir_credential_iv text,
  choir_credential_tag text,
  linked_at timestamptz not null default now(),
  verified_at timestamptz,
  revoked_at timestamptz,
  created_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (choir_host, choir_user_id),
  constraint choir_identity_links_credential_complete check (
    (choir_credential_ciphertext is null and choir_credential_iv is null and choir_credential_tag is null)
    or (choir_credential_ciphertext is not null and choir_credential_iv is not null and choir_credential_tag is not null)
  )
);

create index if not exists choir_identity_links_host_user_idx
  on public.choir_identity_links (choir_host, choir_user_id);

alter table public.choir_identity_links enable row level security;
revoke all on table public.choir_identity_links from public, anon, authenticated;
grant select, insert, update, delete on table public.choir_identity_links to service_role;

create table if not exists public.choir_computer_links (
  id uuid primary key default gen_random_uuid(),
  scripta_user_id uuid not null references auth.users(id) on delete cascade,
  choir_host text not null,
  choir_computer_id text not null,
  desktop_id text not null default 'primary',
  legacy_vm text,
  state text not null default 'provisioning'
    check (state in ('provisioning', 'active', 'degraded', 'retired')),
  files_subroot text not null default 'Workspace',
  created_at timestamptz not null default now(),
  verified_at timestamptz,
  retired_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (choir_host, choir_computer_id),
  unique (scripta_user_id, choir_host, desktop_id)
);

create index if not exists choir_computer_links_user_host_idx
  on public.choir_computer_links (scripta_user_id, choir_host);

alter table public.choir_computer_links enable row level security;
revoke all on table public.choir_computer_links from public, anon, authenticated;
grant select, insert, update, delete on table public.choir_computer_links to service_role;

-- Short-lived PKCE/state records for the Scripta -> Choir client handoff.
-- The verifier is sealed under the server envelope key; state is stored only
-- as a SHA-256 hash and is consumed once.
create table if not exists public.choir_handoff_states (
  id uuid primary key default gen_random_uuid(),
  intent text not null default 'link'
    check (intent in ('link', 'sign_in')),
  scripta_user_id uuid references auth.users(id) on delete cascade,
  scripta_email text,
  state_hash text not null unique,
  choir_host text not null,
  client_id text not null,
  redirect_uri text not null,
  code_verifier_ciphertext text not null,
  code_verifier_iv text not null,
  code_verifier_tag text not null,
  next_path text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  constraint choir_handoff_states_expiry_check check (expires_at > created_at),
  constraint choir_handoff_states_link_fields check (
    intent <> 'link' or (scripta_user_id is not null and scripta_email is not null)
  )
);

create index if not exists choir_handoff_states_user_idx
  on public.choir_handoff_states (scripta_user_id, expires_at);

alter table public.choir_handoff_states enable row level security;
revoke all on table public.choir_handoff_states from public, anon, authenticated;
grant select, insert, update, delete on table public.choir_handoff_states to service_role;
