/**
 * 前端统一报错信息映射表：
 * 将后端 / 模型网关 / 网络层的英文或技术报错收敛为面向用户的友好中文提示，
 * 避免直接暴露内部错误信息。
 */

interface ErrorRule {
  test: (raw: string) => boolean;
  message: string;
}

const EXACT_ERROR_MAP: Record<string, string> = {
  'execution canceled': '已停止生成',
  'execution cancelled': '已停止生成',
  'canceled': '已停止生成',
  'cancelled': '已停止生成',
  'target message not found for regenerate': '未找到要重新生成的消息，请刷新会话后重试',
  'model gateway request failed': '模型服务请求失败，请稍后重试',
  'model gateway auth failed': '模型服务鉴权失败，请检查密钥配置',
  'missing security.model_key_secret for encrypted custom model key': '模型密钥解密配置异常，请联系管理员',
  'failed to decrypt custom model api key': '自定义模型密钥解密失败，请在设置中重新保存 API 密钥',
  'incomplete custom model configuration': '自定义模型配置不完整，请在设置中检查',
  'invalid internal token': '内部服务认证失败，请联系管理员',
  'run forbidden': '无权操作该执行任务',
  'unauthorized': '登录已过期，请重新登录',
  'forbidden': '没有权限执行该操作',
};

const PATTERN_ERROR_RULES: ErrorRule[] = [
  {
    test: (s) => s.includes('failed to fetch') || s.includes('networkerror') || s.includes('load failed'),
    message: '网络连接异常，请检查网络后重试',
  },
  {
    test: (s) => s.includes('timeout') || s.includes('timed out') || s.includes('deadline exceeded'),
    message: '请求超时，请稍后重试',
  },
  {
    test: (s) => s.includes('blocked by ssrf policy'),
    message: '自定义模型地址被安全策略拦截，请使用合法的公网地址',
  },
  {
    test: (s) => s.includes('unsupported custom model provider'),
    message: '不支持的自定义模型协议，请选择 OpenAI 或 Anthropic',
  },
  {
    test: (s) => s.includes('http status 429') || s.includes('rate limit') || s.includes('too many requests'),
    message: '请求过于频繁或上游限流，请稍后再试',
  },
  {
    test: (s) => s.includes('http status 401') || s.includes('invalid api key') || s.includes('authentication'),
    message: '模型 API 密钥无效或已过期，请在设置中检查',
  },
  {
    test: (s) => s.includes('http status 403') || s.includes('permission_denied'),
    message: '无权访问该模型或服务，请检查账号权限或区域配置',
  },
  {
    test: (s) => s.includes('http status 404'),
    message: '请求的资源或模型不存在，请检查配置',
  },
  {
    test: (s) => s.includes('http status 5') || s.includes('internal server error') || s.includes('bad gateway') || s.includes('service unavailable'),
    message: '服务暂时不可用，请稍后重试',
  },
  {
    test: (s) => s.includes('abort') || s.includes('canceled') || s.includes('cancelled'),
    message: '已停止生成',
  },
  {
    test: (s) => s.includes('metaso api_key is not configured'),
    message: '联网搜索密钥未配置，请联系管理员',
  },
  {
    test: (s) => s.includes('decrypt'),
    message: '自定义模型密钥解密失败，请在设置中重新保存 API 密钥',
  },
  {
    test: (s) => s.includes('model gateway'),
    message: '模型服务调用失败，请稍后重试',
  },
];

/** 将原始报错转为适合展示给用户的中文文案；已为中文则直接返回。 */
export function formatUserError(raw: string | undefined | null): string {
  const text = String(raw ?? '').trim();
  if (!text) return '';

  // 去掉常见前缀如 "网络异常：" 以便匹配底层错误
  const cleaned = text.replace(/^网络异常[:：]\s*/i, '').trim();
  const lower = cleaned.toLowerCase();

  if (EXACT_ERROR_MAP[lower]) {
    return EXACT_ERROR_MAP[lower];
  }
  for (const rule of PATTERN_ERROR_RULES) {
    if (rule.test(lower)) {
      return rule.message;
    }
  }
  // 如果本身已经包含中文，直接保留
  if (/[\u4e00-\u9fa5]/.test(text)) {
    return text;
  }
  // 兜底：不把未知英文/堆栈直接展示给用户
  return '请求处理失败，请稍后重试';
}
