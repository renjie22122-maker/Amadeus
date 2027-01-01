# Amadeus 文档

[English](README.md) | [简体中文](README.zh-CN.md)

这是当前维护的一套中英文档，核对日期为 2026-10-05，代码基线 d663030。下列主题两种语言逐一对应；旧记录单独归档，不用于描述当前功能。

[安装与快速开始](../README.zh-CN.md) · [更新日志](../CHANGELOG.zh-CN.md) · [历史原文](history/README.zh-CN.md)

## 当前指南

- [运行行为、版本与诊断](architecture-runtime-contracts.zh-CN.md)

### 使用工作空间

- [功能指南](FEATURES.zh-CN.md)
- [对话、进度与恢复](INTERACTION.zh-CN.md)
- [办公文件与结构化分析](OFFICE.zh-CN.md)
- [视频读取与桌面交互](VIDEO-READING.zh-CN.md)
- [对话排版与媒体](CHAT-FORMATTING.zh-CN.md)
- [工具生态](TOOL-ECOSYSTEM.zh-CN.md)

### 接入聊天和语音

- [接入聊天](CHAT-CONNECTIONS.zh-CN.md)
- [Bot 启动与独立状态提示](BOT-STARTUP.zh-CN.md)
- [本地语音与回复朗读](LOCAL-VOICE.zh-CN.md)

### 导入与检索

- [记忆、知识库与检索](MEMORY.zh-CN.md)
- [本地检索与 GPU](LOCAL-RAG.zh-CN.md)
- [文件夹导入与自动维护](knowledge-import-resilience.zh-CN.md)

### 安装与权限

- [安全模型](SECURITY.zh-CN.md)
- [安全研究模式与离线工作区](DEFENSIVE-LAB.zh-CN.md)
- [持续值守、代码分析、GitHub 与服务诊断](PROJECT-TOOLS.zh-CN.md)
- [文件检查点与选择性撤销](FILE-CHECKPOINTS.zh-CN.md)
- [交互终端与断线重连](INTERACTIVE-TERMINAL.zh-CN.md)
- [浏览器布局验收与交互录像](BROWSER-ACCEPTANCE.zh-CN.md)
- [自动审批](AUTO-REVIEW.zh-CN.md)
- [安装、升级与执行后端](MIGRATION.zh-CN.md)
- [Windows Sandbox 设计与原型](WINDOWS-SANDBOX.zh-CN.md)

### 开发与评测

- [架构](ARCHITECTURE.zh-CN.md)
- [测试与证据](VERIFICATION.zh-CN.md)
- [本地运行报告与任务预算](RUNTIME-REPORT.zh-CN.md)
- [规划与经验反馈调度](PLANNING-AND-ROUTING.zh-CN.md)
- [前缀缓存与 Token 效率](DEEPSEEK-CACHE.zh-CN.md)
- [评测设计](BENCHMARKS.zh-CN.md)
- [评测下载清单](BENCHMARK-DOWNLOADS.zh-CN.md)

## 评测与历史结果

- [编码试点](../evals/coding/README.zh-CN.md)
- [上下文／控制探针](../evals/context-control/README.zh-CN.md)
- [规划比较](../evals/planning/README.zh-CN.md)
- [历史审批结果](APPROVAL-EVALUATION.zh-CN.md)
- [历史规划结果](PLANNING-EVALUATION-20261001.zh-CN.md)

## 维护约定

行为变化需同时更新对应双语指南；统计结果标记日期、代码／评分器版本和验证边界。旧事实移入历史，不用新测试数覆盖旧报告。命令只引用公开可用入口，跳过不写为通过。本轮只整理文档，不代表重新运行所有历史 API／OS 实验。
