# 安全说明

Herdwarden 的本机网关拦截经它转发的 AI 写操作，例如关闭面板或向其他面板输入。它防误操作，不防故意绕过。它不是沙箱，也不限制用户直接操作 Herdr。

管家本身没有遥测。查询额度时会向对应服务商发送客户端已有的登录凭据。任务和会话数据保存在本机。

## 私密报告

请用 [GitHub Private Vulnerability Reporting](https://github.com/Jiuhau/herdwarden/security/advisories/new) 提交漏洞。写明受影响版本、影响范围和使用模拟数据的复现步骤。若入口不可用，请先请求维护者开启私密报告，暂缓披露细节。

切勿在公开 Issue 或 PR 中附带账号配置、令牌、会话日志或漏洞细节。私密报告也请使用脱敏样例。
