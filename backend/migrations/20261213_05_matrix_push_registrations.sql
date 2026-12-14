-- Migration date: 2026-12-13
--
-- Mission 21 S7a: content-free Matrix push device registrations for
-- event_id_only Sygnal gateway dispatch (iOS APNs and Android FCM).

create table if not exists public.matrix_push_registrations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id text not null,
  platform text not null,
  app_id text not null,
  pushkey text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint matrix_push_registrations_platform_check
    check (platform in ('ios', 'android')),
  constraint matrix_push_registrations_device_id_check
    check (char_length(device_id) between 1 and 255),
  constraint matrix_push_registrations_app_id_check
    check (char_length(app_id) between 1 and 255),
  constraint matrix_push_registrations_pushkey_check
    check (char_length(pushkey) between 1 and 4096)
);

create unique index if not exists matrix_push_registrations_user_platform_pushkey_idx
  on public.matrix_push_registrations(user_id, platform, pushkey);

create index if not exists matrix_push_registrations_user_device_idx
  on public.matrix_push_registrations(user_id, device_id);

create index if not exists matrix_push_registrations_app_pushkey_idx
  on public.matrix_push_registrations(app_id, pushkey);

alter table public.matrix_push_registrations enable row level security;

revoke all on table public.matrix_push_registrations from public, anon, authenticated;
grant select, insert, update, delete on public.matrix_push_registrations to service_role;
