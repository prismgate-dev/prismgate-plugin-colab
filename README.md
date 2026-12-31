# Google Colab

通过 Google Colab 远程算力运行开源多模态模型配方，支持实时查看各账号的计算单元（CU）余额、消耗速率与已分配机器数量。

## 快速开始

1. 在「登录账号」中点击「一键网页登录」，登录你的 Google 账号后可查看当前订阅（Colab Pro / Pro+）和剩余计算单元。
2. 在「模型能力」中查看各个配方的硬件要求（CPU / T4 / A100）、输入格式与默认超时时间。
3. **CPU 与 T4 配方**：依赖本机 `google-colab-cli` 完成远端分配与执行，任务结束或超时后会自动释放远端实例以防持续扣费。

## 按账号判断配方资格

刷新账号后，CPU 配方无需 GPU 资格。GPU 配方优先采用该账号返回的清单，空清单表示当前没有可申请的 GPU。缺少清单时，已知 Free 档仅预检 T4，Pro 和 Pro+ 预检 T4 与 A100。套餐也未知时，请先刷新账号权益。资格预检不申请机器，也不保证有库存。

## 配方硬件分层

| 硬件规格 | 代表配方 | 说明 |
| --- | --- | --- |
| CPU | `kokoro-tts`、`whisper-srt`、`stem-split`、`video-to-gif` | 轻量处理，分配快、算力消耗极低 |
| T4 GPU | `rmbg`、`talking-sonic`、`voice-clone`、`foley`、`music-acestep`、`upscale-rife`、`ltx-video`、`sdxl-lightning` | 按次自动申请与释放；短时连续频繁申请可能触发后端 `503` 库存限流 |
| A100 GPU | `talking-minimax-h3` | 优先复用同账号在线 A100，无会话时尝试 `colab run --gpu A100`，超时 900 秒 |

## MiniMax-H3 数字人口播（A100 量化版）

v1.0.1 恢复 `colab/talking-minimax-h3`。绑定并登录 Google Colab CLI 后，提交一张人像（`image` 或 `images[0]`）和驱动音频（`reference_audio` 或 `audio`），均支持 Base64 或 Data URL。可选 `prompt` 和 `fps`（默认 24，限制 16–30）。返回 MP4。

1. 用 CLI 登录的同一账号[打开内置 Notebook](https://colab.research.google.com/github/prismgate-dev/prismgate-plugin-colab/blob/main/notebooks/MiniMax_H3_A100.ipynb)，也可上传插件内的 `notebooks/MiniMax_H3_A100.ipynb`。选择 A100，执行前两个代码单元。
2. Notebook 将 ComfyUI 安装到 Google Drive 的 `.gm_cache/ComfyUI`。请确认已部署 ComfyUI v3 的 `MiniMaxH3ReferenceToVideo` 节点及 `int8_convrot` 量化权重，Notebook 不含权重。插件提交前会调用 `/free` 卸载模型，请使用空闲会话。
3. 保持网页连接，再从 PrismGate 提交。网页会话通过安装了 `google-colab-cli` 的 Python 环境连接。复用的 A100 会继续计费，用完请手动断开并删除运行时。

## 注意事项

- 可申请的硬件规格不保证随时有库存，遇到 `HTTP 503` 表示 Colab 区域算力紧张，请稍候重试。
- 若 A100 申请遇到 503、配额不足或环境未初始化，可按上方步骤初始化，或改用 T4 配方 `colab/talking-sonic`。
