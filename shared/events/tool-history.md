# MasterAgent 工具历史契约

内部执行结果 output.tool_history 为按生成顺序排列的模型消息数组。assistant 包含 content 和 tool_calls，随后按顺序提供 role=tool、tool_call_id、content。参数与结果文本按原字符串保存。DM 经内部同步响应或 run.finished 获取，下一轮在 context.history 对应助手项的 tool_history 返回。缺失表示无工具历史。内部字段不得进入公开包。

公开 output.execution_trace 与历史助手项 execution_trace 均为有序数组。每项包含 name、kind、status（completed / failed）、duration_ms、result_bytes，可选 result_count 与 parameters（仅已声明的参数名称，不含值）。实时 delta 使用 name、kind、status（started / completed），终包覆盖临时步骤。客户端只读展示，不执行历史动作。
