-- 用户级远程 HTTP MCP 服务配置表（ihub_dialog）
-- 按 user_id 严格隔离；headers_enc 使用 AES-256-GCM 加密存储，禁止明文落库与回显。

create table if not exists user_mcp_servers (
    id              text primary key,
    user_id         text not null,
    name            text not null,
    enabled         boolean not null default true,
    url             text not null,
    headers_enc     text not null default '',
    header_keys     jsonb not null default '[]'::jsonb,
    default_args    jsonb not null default '{}'::jsonb,
    timeout_secs    integer not null default 30,
    tools_json      jsonb not null default '[]'::jsonb,
    last_refresh_at bigint,
    last_error      text not null default '',
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now()
);

create index if not exists idx_user_mcp_servers_owner
    on user_mcp_servers(user_id, created_at desc);
