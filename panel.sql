-- Paneles para OBS (chat): una fila por cada panel conectado con Twitch
create table if not exists dock_sessions (
  id bigserial primary key,
  token_hash text unique not null,
  twitch_id text not null,
  twitch_login text,
  display_name text,
  avatar text,
  access_token text,
  refresh_token text,
  expires_at timestamptz,
  scopes text,
  created_at timestamptz default now(),
  last_seen timestamptz default now()
);
create index if not exists dock_sessions_twitch_id on dock_sessions (twitch_id);
alter table dock_sessions enable row level security;
