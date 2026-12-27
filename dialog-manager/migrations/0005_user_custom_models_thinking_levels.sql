-- 为用户自定义模型配置增加自定义思考等级选项列表（ihub_dialog）
-- 每项格式：{"key": "low", "name": "低"}

alter table user_custom_models
    add column if not exists thinking_levels jsonb not null default '[]'::jsonb;
