# Google Colab

通过 Google Colab 远程算力运行开源多模态模型配方，支持实时查看各账号的计算单元（CU）余额、消耗速率与已分配机器数量。

## 快速开始

1. 在「登录账号」中点击「一键网页登录」，登录你的 Google 账号后可查看当前订阅（Colab Pro / Pro+）和剩余计算单元。
2. 在「模型能力」中查看各个配方的硬件要求（CPU / T4 / A100）、输入格式与默认超时时间。
3. **CPU 与 T4 配方**：依赖本机 `google-colab-cli` 完成远端分配与执行，任务结束或超时后会自动释放远端实例以防持续扣费。
4. **A100 配方（MiniMax-H3 口播）**：因 Google 后端高峰期对 CLI 直申 A100 限流严重，请直接使用本页下方的「在 Colab 打开操作手册」按顺序运行代码块，或复用同账号已连接的 A100 运行时。

## 配方硬件分层

| 硬件规格 | 代表配方 | 说明 |
| --- | --- | --- |
| CPU | `kokoro-tts`、`whisper-srt`、`stem-split`、`video-to-gif` | 轻量处理，分配快、算力消耗极低 |
| T4 GPU | `rmbg`、`talking-sonic`、`voice-clone`、`foley`、`music-acestep`、`upscale-rife`、`ltx-video`、`sdxl-lightning` | 按次自动申请与释放；短时连续频繁申请可能触发后端 `503` 库存限流 |
| A100 GPU | `talking-minimax-h3` | 需通过预置 Notebook 手动启动，不自动消耗 A100 配额 |

## 注意事项

- 可申请的硬件规格不保证随时有库存，遇到 `HTTP 503` 表示 Colab 区域算力紧张，请稍候重试。
- 使用手动 Notebook 后，务必在 Colab 网页右上角**断开并删除运行时**，避免空闲状态下持续扣除计算单元。
