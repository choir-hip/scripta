-- Migration date: 2026-12-18
--
-- Server-local chat handles: the unique, searchable name of an account on
-- this install's Matrix home. They are aliases for the immutable random
-- Matrix account. A retired row stays as a tombstone (`matrix_chat_handles_server_handle_key`
-- covers active and retired rows), so a handle is never silently reused.
-- Handles live in their own table rather than on user_profiles so they keep
-- their per-home uniqueness and survive account deletion as reserved names.

create table if not exists public.matrix_chat_handles (
  id uuid primary key default gen_random_uuid(),
  owner_user_id uuid references auth.users(id) on delete set null,
  server_name text not null,
  handle text not null,
  state text not null default 'active',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  retired_at timestamptz,
  constraint matrix_chat_handles_handle_format check (
    handle = lower(handle)
    and handle ~ '^[a-z0-9][a-z0-9._-]{1,30}[a-z0-9]$'
  ),
  constraint matrix_chat_handles_state_check check (state in ('active', 'retired')),
  constraint matrix_chat_handles_state_fields check (
    (state = 'active' and owner_user_id is not null and retired_at is null)
    or (state = 'retired' and retired_at is not null)
  ),
  constraint matrix_chat_handles_server_name_check check (char_length(server_name) between 1 and 255)
);

create unique index if not exists matrix_chat_handles_server_handle_key
  on public.matrix_chat_handles(server_name, handle);
create unique index if not exists matrix_chat_handles_one_active_owner
  on public.matrix_chat_handles(server_name, owner_user_id)
  where state = 'active';
create index if not exists idx_matrix_chat_handles_owner
  on public.matrix_chat_handles(owner_user_id);
create index if not exists idx_matrix_chat_handles_server_handle_prefix
  on public.matrix_chat_handles(server_name, handle text_pattern_ops);

create or replace function public.matrix_chat_handles_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.server_name is distinct from old.server_name or new.handle is distinct from old.handle then
    raise exception 'matrix_chat_handles identity columns are immutable'
      using errcode = '23514';
  end if;
  if old.state = 'retired' and new.state <> 'retired' then
    raise exception 'a retired chat handle cannot be reactivated'
      using errcode = '23514';
  end if;
  -- auth.users delete sets owner_user_id NULL through the FK; retire the row
  -- in the same update so the state/fields check and reserved handle hold.
  if old.owner_user_id is not null and new.owner_user_id is null then
    new.state := 'retired';
    new.retired_at := coalesce(new.retired_at, now());
    new.updated_at := now();
  end if;
  if new.state = 'retired' and new.retired_at is null then
    new.retired_at := now();
  end if;
  return new;
end;
$$;

revoke all on function public.matrix_chat_handles_guard() from public, anon, authenticated;

drop trigger if exists matrix_chat_handles_guard on public.matrix_chat_handles;
create trigger matrix_chat_handles_guard
  before update on public.matrix_chat_handles
  for each row execute function public.matrix_chat_handles_guard();

alter table public.matrix_chat_handles enable row level security;
revoke all on table public.matrix_chat_handles from public, anon, authenticated;
grant select, insert, update, delete on public.matrix_chat_handles to service_role;
