-- Migration date: 2026-12-17
--
-- Mission 22 E4: durable receipts for explicit, consent-gated Scripta
-- document handoffs to the shared Choir corpus. Each row records which exact
-- document version and content hash the owner consented to publish and the
-- Choir publication/route/retrieval/citation ids returned. Service-role-only;
-- this is not an access grant to the document or its private computer files.

create table if not exists public.choir_corpus_publications (
  id uuid primary key default gen_random_uuid(),
  scripta_user_id uuid not null references auth.users(id) on delete cascade,
  document_id uuid not null references public.documents(id) on delete cascade,
  version_id uuid not null references public.document_versions(id) on delete cascade,
  title text not null,
  content_sha256 text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  publication_id text not null,
  publication_version_id text not null,
  route_path text not null,
  retrieval_source_id text,
  retrieval_span_ids jsonb not null default '[]'::jsonb,
  citation_ids jsonb not null default '[]'::jsonb,
  state text,
  replayed boolean not null default false,
  consent_audience text not null check (consent_audience = 'public'),
  consent_scope text not null check (consent_scope = 'document'),
  created_at timestamptz not null default now(),
  unique (scripta_user_id, publication_id, publication_version_id)
);

create index if not exists choir_corpus_publications_user_idx
  on public.choir_corpus_publications (scripta_user_id, created_at desc);

create index if not exists choir_corpus_publications_document_idx
  on public.choir_corpus_publications (document_id, version_id);

alter table public.choir_corpus_publications enable row level security;
revoke all on table public.choir_corpus_publications from public, anon, authenticated;
grant select, insert, update, delete on table public.choir_corpus_publications to service_role;
