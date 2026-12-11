create extension if not exists vector with schema extensions;

create table workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  owner_email text,
  timezone text not null default 'Asia/Jerusalem',
  locale text not null default 'en',
  settings jsonb not null default '{}',
  created_at timestamptz not null default now()
);
alter table workspaces enable row level security;

create table connector_tokens (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  token_hash text not null unique,
  label text,
  scopes text[] not null default '{knowledge:read,knowledge:write}',
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz not null default now()
);
alter table connector_tokens enable row level security;
create index connector_tokens_workspace_idx on connector_tokens(workspace_id);
