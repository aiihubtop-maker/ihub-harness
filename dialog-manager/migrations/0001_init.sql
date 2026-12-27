-- DialogManager 数据库 ihub_dialog
create table if not exists dm_state (
    key         text primary key,
    payload     jsonb not null,
    version     bigint not null default 0,
    updated_at  timestamptz not null default now()
);
alter table dm_state add column if not exists version bigint not null default 0;
create table if not exists sessions (
    id          text primary key,
    user_id     text not null,
    created_at  timestamptz not null default now(),
    updated_at  timestamptz not null default now(),
    expires_at  timestamptz
);
create table if not exists messages (
    id          bigserial primary key,
    session_id  text not null references sessions(id),
    role        text not null,
    content     text not null,
    request_id  text,
    created_at  timestamptz not null default now()
);
create index if not exists idx_messages_session on messages(session_id, id);
create table if not exists approvals (
    id          text primary key,
    session_id  text not null references sessions(id),
    request_id  text,
    payload     jsonb not null,
    status      text not null default 'pending',
    created_at  timestamptz not null default now(),
    decided_at  timestamptz
);
