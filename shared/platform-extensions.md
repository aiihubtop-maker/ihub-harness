# ChatInput 扩展参数

可选顶层字段 `extensions` 是 JSON 对象。省略、null 和空对象视为未设置。值支持嵌套对象、数组、数字、布尔、字符串和 null。建议用业务名分组，跨语言大整数 ID 使用字符串。随请求和执行快照存储，不要传入密钥或令牌。沿用 Gateway 请求体大小上限。

```json
{
  "kind": "message",
  "message": "总结这个项目",
  "extensions": {
    "report": {"language": "zh-CN", "sections": ["概览", "风险"], "compact": true}
  }
}
```

适用于 message 和 action.type=regenerate。进入 DialogManager 进程内运行时 后路径为 `context.extensions`，业务 Agent 使用 `self.context.extensions.get("report")` 取值。未设置时读取为空字典。业务方自行验证类型、范围和权限。对象内的同名键不会覆盖上层身份、执行参数、权限或内部状态。禁止解包到模型调用、工具调用或服务端配置。未消费的参数不改变模型行为。
