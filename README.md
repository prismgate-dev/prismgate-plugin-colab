# Google Colab

通过 Google Colab 远程算力运行开源多模态模型配方，支持实时查看各账号的计算单元（CU）余额、消耗速率与已分配机器数量。

## 快速开始

1. 在「登录账号」中点击「一键网页登录」，登录你的 Google 账号后可查看当前订阅（Colab Pro / Pro+）和剩余计算单元。
2. 在「模型能力」中查看各个配方的硬件要求（CPU / T4）、输入格式与默认超时时间。
3. **CPU 与 T4 配方**：依赖本机 `google-colab-cli` 完成远端分配与执行，任务结束或超时后会自动释放远端实例以防持续扣费。

## 按账号判断配方资格

刷新账号后，CPU 配方无需 GPU 资格。GPU 配方优先采用该账号返回的清单，空清单表示当前没有可申请的 GPU。缺少清单时，已知 Free、Pro 和 Pro+ 档均预检 T4。套餐也未知时，请先刷新账号权益。资格预检不申请机器，也不保证有库存。

## 配方硬件分层

| 硬件规格 | 代表配方 | 说明 |
| --- | --- | --- |
| CPU | `kokoro-tts`、`whisper-srt`、`stem-split`、`video-to-gif` | 轻量处理，分配快、算力消耗极低 |
| T4 GPU | `rmbg`、`talking-sonic`、`voice-clone`、`foley`、`music-acestep`、`upscale-rife`、`ltx-video`、`sdxl-lightning` | 按次自动申请与释放；短时连续频繁申请可能触发后端 `503` 库存限流 |

## MiniMax-H3 数字人口播（仅限网页 Notebook）

当前 CLI 不支持直接申请 A100。网关目录和 `/v1/models` 仅列出上述 12 个 CPU/T4 配方。Notebook 中关于从 PrismGate 提交任务的旧说明已不适用。

1. 从插件引导卡片[打开内置 Notebook](https://colab.research.google.com/github/prismgate-dev/prismgate-plugin-colab/blob/main/notebooks/MiniMax_H3_A100.ipynb)，也可上传插件内的 `notebooks/MiniMax_H3_A100.ipynb`。
2. 在 Colab 网页端选择 A100，运行前两个代码单元，确认已部署 ComfyUI 的 `MiniMaxH3ReferenceToVideo` 节点和 `int8_convrot` 权重。
3. 将人像和 WAV 音频放入 `ComfyUI/input`，按第三个代码单元的说明手动调用函数。用完请断开并删除运行时，避免继续计费。

## 注意事项

- 可申请的硬件规格不保证随时有库存，遇到 `HTTP 503` 表示 Colab 区域算力紧张，请稍候重试。
- 需要通过网关生成口播视频时，可用 T4 配方 `colab/talking-sonic`。
