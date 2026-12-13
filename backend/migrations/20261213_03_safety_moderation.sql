-- Migration date: 2026-12-13
--
-- Mission 21 S8b: safety moderation tables (in-app content/user/embed reporting
-- to a named human review queue, user & federated server block records, and
-- Terms of Use acceptance gating).

create table if not exists public.safety_reports (
  id uuid primary key default gen_random_uuid(),
  reporter_user_id uuid not null references auth.users(id) on delete cascade,
  target_kind text not null,
  room_id text,
  event_id text,
  reported_matrix_user_id text,
  reported_server_name text,
  reason text not null,
  details text,
  franked_payload jsonb,
  review_queue text not null default 'operator-safety',
  status text not null default 'open',
  reviewer_user_id uuid references auth.users(id) on delete set null,
  resolution_note text,
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  constraint safety_reports_target_kind_check
    check (target_kind in ('message', 'user', 'embed')),
  constraint safety_reports_reason_check
    check (reason in ('harassment', 'spam', 'impersonation', 'illegal_content', 'malicious_link', 'other')),
  constraint safety_reports_details_check
    check (details is null or char_length(details) <= 1000),
  constraint safety_reports_franked_payload_check
    check (franked_payload is null or jsonb_typeof(franked_payload) = 'object'),
  constraint safety_reports_status_check
    check (status in ('open', 'reviewing', 'actioned', 'dismissed')),
  constraint safety_reports_resolution_note_check
    check (resolution_note is null or char_length(resolution_note) <= 1000)
);
create index if not exists safety_reports_status_created_idx
  on public.safety_reports(status, created_at desc);
create index if not exists safety_reports_reporter_created_idx
  on public.safety_reports(reporter_user_id, created_at desc);

create table if not exists public.safety_blocks (
  id uuid primary key default gen_random_uuid(),
  blocker_user_id uuid not null references auth.users(id) on delete cascade,
  block_kind text not null,
  target text not null,
  created_at timestamptz not null default now(),
  constraint safety_blocks_kind_check
    check (block_kind in ('user', 'server')),
  constraint safety_blocks_target_check
    check (char_length(target) between 1 and 255),
  constraint safety_blocks_blocker_kind_target_key
    unique (blocker_user_id, block_kind, target)
);
create index if not exists safety_blocks_blocker_created_idx
  on public.safety_blocks(blocker_user_id, created_at desc);

create table if not exists public.user_terms_acceptances (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  terms_version text not null,
  accepted_at timestamptz not null default now(),
  constraint user_terms_acceptances_version_check
    check (char_length(terms_version) between 1 and 64),
  constraint user_terms_acceptances_user_version_key
    unique (user_id, terms_version)
);

alter table public.safety_reports enable row level security;
alter table public.safety_blocks enable row level security;
alter table public.user_terms_acceptances enable row level security;

revoke all on table public.safety_reports from public, anon, authenticated;
revoke all on table public.safety_blocks from public, anon, authenticated;
revoke all on table public.user_terms_acceptances from public, anon, authenticated;

grant select, insert, update, delete on public.safety_reports to service_role;
grant select, insert, update, delete on public.safety_blocks to service_role;
grant select, insert, update, delete on public.user_terms_acceptances to service_role;
