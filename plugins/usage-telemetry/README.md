# Usage & Cache Telemetry · 缓存与消耗遥测 (Atrium Official Plugin v1.0.0)

Author: **Lucas Qiu**  
Category: **Telemetry** · Official Atrium Plugin

## Overview / 功能简介

By default, Atrium keeps the chat interface minimal and distraction-free while still recording accurate per-turn usage and enabling prompt caching automatically under the hood.

Installing and enabling **Usage & Cache Telemetry** unlocks full observability across both **Atrium Desktop** and **Atrium CLI**:

- **Chat Turn Footer & Hover Breakdown**：在每轮 AI 回复底部展示实时生成速度（`tok/s`）、首字延迟（`TTFT`）、整轮耗时、累计输入/输出 Token、**真实缓存命中率（`% cached`）**、缓存写入量、模型/子代理调用次数与预估 API 费用（`~$`），悬停可查看完整拆分明细。
- **Context Window & Side Chat Cache Badges**：在上下文窗口详情与 `/btw` Side Chat 卡片中展示实时提示词缓存命中 Token 数。
- **Settings → Usage Dashboard**：在用量面板解锁缓存读取、缓存写入、**总缓存命中率**、分场景缓存读取与预估累计花费统计。
- **Atrium CLI Parity**：在终端交互与单次模式下恢复底部实时耗时 / `tok/s` / 缓存命中率 / 预估费用行，并在 `/usage` 卡片中展示完整缓存命中与费用指标。

> 禁用或卸载本插件后，界面立即恢复清爽极简状态，但所有历史对话的 Token 与缓存记录仍完整保留，随时重新开启即可立刻查看。
