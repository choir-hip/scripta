-- Migration date: 2026-12-13
--
-- Mission 21 S6 (B2 review fix): enforce at most one active private-agent
-- principal per owner at the database level so concurrent provisioning
-- cannot create duplicate active private-agent principals.

create unique index if not exists agent_principals_one_active_private_agent_per_owner
  on public.agent_principals(owner_user_id)
  where runtime = 'private-agent' and state = 'active';
