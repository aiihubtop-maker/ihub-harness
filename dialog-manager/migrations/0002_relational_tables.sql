-- DialogManager 关系表扩展迁移（ihub_dialog）
-- 目标：由 dm_state 单行整库 JSON 快照切换为 sessions / messages / approvals / runs / interactive_events 按主键行级读写。
-- 所有 DDL 均幂等，兼容已执行过 0001_init.sql 的存量库。

-- 1. sessions：补挂起状态与幂等缓存列、按归属+活跃时间索引
alter table sessions add column if not exists pending_json jsonb;
alter table sessions add column if not exists idempotency_json jsonb not null default '{}'::jsonb;
create index if not exists idx_sessions_owner on sessions(user_id, updated_at desc);

-- 2. messages：补齐业务 message_id（唯一）与因果/审批/事件/反馈等列
alter table messages add column if not exists message_id text;
alter table messages add column if not exists parent_message_id text not null default '';
alter table messages add column if not exists reply_to_message_id text not null default '';
alter table messages add column if not exists run_id text not null default '';
alter table messages add column if not exists parent_run_id text not null default '';
alter table messages add column if not exists feedback_json jsonb;
alter table messages add column if not exists change_records_json jsonb;
alter table messages add column if not exists interactive_json jsonb;
alter table messages add column if not exists approval_json jsonb;
alter table messages add column if not exists approval_id text not null default '';
alter table messages add column if not exists approval_state text not null default '';
alter table messages add column if not exists clarification_json jsonb;
create unique index if not exists idx_messages_message_id on messages(message_id) where message_id is not null and message_id <> '';

-- 3. approvals：补过期与更新时间列
alter table approvals add column if not exists expires_at timestamptz;
alter table approvals add column if not exists updated_at timestamptz not null default now();
create index if not exists idx_approvals_session on approvals(session_id);

-- 4. runs：执行记录按 run_id 单行存储
create table if not exists runs (
    run_id          text primary key,
    session_id      text not null default '',
    message_id      text not null default '',
    user_id         text not null default '',
    status          text not null default '',
    terminal        boolean not null default false,
    canceled        boolean not null default false,
    background      boolean not null default false,
    deadline        timestamptz,
    payload         jsonb not null,
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now()
);
create index if not exists idx_runs_session_active on runs(session_id) where not terminal;
create index if not exists idx_runs_deadline_active on runs(deadline) where not terminal and not canceled;

-- 5. interactive_events：前端交互事件按 event_id 单行存储
create table if not exists interactive_events (
    event_id        text primary key,
    run_id          text not null default '',
    session_id      text not null default '',
    status          text not null default 'pending',
    blocking        boolean not null default false,
    payload         jsonb not null,
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now()
);
create index if not exists idx_interactive_events_run on interactive_events(run_id);
