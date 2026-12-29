# DealerAI 决策记录

> 动手前先读本文件，了解当前架构、关键边界与已定规则。

## 1. 运行环境与架构
- **当前主应用**：`backend/server.mjs`（零外部运行时依赖，使用 Node.js `>= 24.14.0` 内置 SQLite，前端 SPA 挂载在 `/app/`）。
- **历史起点**：`backend/server.js`（PostgreSQL 版本），保持独立不混改。
- **测试命令**：`cd /root/projects/dealer-ai-web/backend && npm test`（`node --test test/*.test.mjs`）。
- **文件大小钩子**：`.git/hooks/pre-commit` 限制单个暂存文本文件 ≤ 20,000 字节（约 5,000 token），新功能优先放到独立小模块。

## 2. 顾客实时对话窗
- 公开提交询价（`POST /api/v1/public/inquiries`）只返回不可猜测的随机 `inquiry_token`，绝不暴露内部 `customer_id` / `lead_id` / `conversation_id`。
- 顾客提问后停留在 `#inquiry?token=...` 对话窗，通过 `GET/POST /api/v1/public/inquiries/:token(/messages)` 轮询接收销售回复并继续追问；响应严格脱敏，不含成本、内部备注、销售译文或员工信息。

## 3. AI 回复与中英双语规则
| 规则 | 拦截方式 |
|---|---|
| 面向顾客的草稿用销售第一人称（"I'll check/confirm for you"），不出现 `staff` / `our team` 转交 | `npm test`（`test/ai.test.mjs`）+ 真实模型浏览器截图 |
| 用户问什么就答什么，不发散、不主动塞未问到的 CARFAX/事故/车主/预约看车推销，语气平易近人、不堆感叹号 | `ai.mjs` 提示词严格范围约束（不用正则硬拦截以免误杀口语问法）+ 真实模型浏览器验证 |
| 顾客用中文提问时用中文回复；已审核价格/条款翻译不得改动数字 | `npm test`（`test/ai.test.mjs`）+ 真实模型浏览器截图 |
| 销售在个人设置（`PATCH /api/v1/me`）选择理解语言（`en` / `zh`）；顾客异语言入站消息自动翻译并缓存在 `message_translations`；AI 草稿按顾客语言生成并附带销售语言参考译文，点 `Use draft` 仅填入顾客语言草稿 | `npm test`（`test/inbox-api.test.mjs`、`test/ai.test.mjs`）+ 真实模型浏览器截图 |

## 4. 测试与多代理约定
- **测试原则**：只通过公开 HTTP API + 真实 SQLite 或公开 `generateReply` 测用户可感知行为；不用假 DOM/假数据库写自考测试，不死扣内部函数/提示词文案。
- **多代理分工**：主代理负责需求拆解、架构一致性、最终测试与真实浏览器验收；外部 CLI 子代理（`dsh` / `codex`）用法见 `.agents/skills/cli-subagents/SKILL.md`，并行写任务须隔离文件所有权或 worktree。
