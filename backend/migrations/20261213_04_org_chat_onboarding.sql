-- Migration date: 2026-12-13
--
-- Mission 21 S9: organization chat onboarding settings (default human Matrix
-- room per organization). Strictly no shared org agent or org_agent_id column:
-- organizations have at most a default human room while each member keeps their
-- own private agent thread.

create table if not exists public.org_chat_settings (
  org_id uuid primary key references public.organizations(id) on delete cascade,
  default_room_id text,
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint org_chat_settings_default_room_id_check
    check (
      default_room_id is null
      or (char_length(default_room_id) between 4 and 255 and default_room_id ~ '^![^\s[:cntrl:]:]+:[^\s[:cntrl:]]+$')
    )
);

alter table public.org_chat_settings enable row level security;

revoke all on table public.org_chat_settings from public, anon, authenticated;
grant select, insert, update, delete on public.org_chat_settings to service_role;
