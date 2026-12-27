# 代理规则：Sentry 域名

记录日期：2026-12-18

Sentry 界面（sentry.io）在规则模式代理下打不开，报 `ERR_CONNECTION_CLOSED`；
切全局代理可以打开。原因是代理规则未覆盖 Sentry 域名。

## 解决方法

在代理规则（Clash 等）中加入：

```yaml
prepend:
  - DOMAIN-SUFFIX,sentry.io,节点选择
  - DOMAIN-SUFFIX,sentry-cdn.com,节点选择
```

- `sentry.io`：Sentry 界面与 API（数据区只有美国/欧盟，无中国区）
- `sentry-cdn.com`：Sentry 静态资源 CDN，漏了会白屏

加上后规则模式即可打开，无需切全局。节点选美国或德国均可。
