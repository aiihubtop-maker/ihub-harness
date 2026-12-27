-- 用户自定义模型配置表（ihub_dialog）
-- 按 user_id 严格隔离；api_key_enc 使用 AES-256-GCM 加密存储，禁止明文落库。

create table if not exists user_custom_models (
    id                text primary key,
    user_id           text not null,
    provider          text not null check (provider in ('openai', 'anthropic')),
    model_id          text not null,
    model_name        text not null,
    base_url          text not null,
    api_key_enc       text not null,
    api_key_mask      text not null,
    max_input_tokens  integer,
    max_output_tokens integer,
    thinking          boolean not null default false,
    temperature       double precision,
    top_p             double precision,
    top_k             integer,
    created_at        timestamptz not null default now(),
    updated_at        timestamptz not null default now()
);

create index if not exists idx_user_custom_models_owner
    on user_custom_models(user_id, created_at desc);
