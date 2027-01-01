# Google Colab

通过 Google Colab 远程算力运行开源多模态模型配方，支持实时查看各账号的计算单元（CU）余额、消耗速率与已分配机器数量。

## 快速开始

1. 在「登录账号」中点击「一键网页登录」，登录你的 Google 账号后可查看当前订阅（Colab Pro / Pro+）和剩余计算单元。
2. 在「模型能力」中查看各个配方的硬件要求（CPU / T4）、输入格式与默认超时时间。
3. **CPU 与 T4 配方**：依赖本机 `google-colab-cli` 完成远端分配与执行，默认优先复用同一 CLI 账号下空闲且算力匹配的会话。插件创建的会话默认空闲 300 秒后回收，可在独立配置中调整，关闭复用后新任务按次释放实例。
4. 多账号时，每个账号必须单独绑定自己的 CLI 配置。请求里带有明确 `accountId` 时，只使用该账号已绑定且文件仍存在的配置；未绑定会返回 `CLI_ACCOUNT_UNBOUND` 且不执行，不会改用其他账号或默认 CLI。没有任何登录账号时，standalone 仍可使用默认 CLI 配置。模型清单只列出已绑定且具备该配方资格的账号。

## 按账号判断配方资格

刷新账号后，CPU 配方无需 GPU 资格。GPU 配方优先采用该账号返回的清单，空清单表示当前没有可申请的 GPU。缺少清单时，已知 Free、Pro 和 Pro+ 档均预检 T4。套餐也未知时，请先刷新账号权益。资格预检不申请机器，也不保证有库存。

## v1.1.0 模型

安装 `pip install google-colab-cli`，运行 `colab auth login`，多账号分别绑定 CLI 配置。输入媒体用 Base64 或 Data URL，也可放在 `file`。试运行同样需要真实输入。首次运行会在远端安装依赖并下载权重，同步配方超时 1200 秒。复用会话时跳过已安装的推理依赖，同一账号的 CPU 和 T4 可并行执行。

Whisper 默认使用 `beam_size=1` 和 `vad_filter=true`，可通过同名请求字段覆盖。设置 `async: true` 或去除 Data URL 前缀后的 Base64 文本超过 1,500,000 字节时，插件返回 202 和 `remote`。使用 `task: true` 和原 `remote` 轮询，运行中返回 202，成功返回 200 和完整字幕，查询时需检查返回的任务状态。后台 CLI 执行上限为 600 秒，向支持保活的宿主申请 12 分钟空闲保护。

异步转写会将账号标识、任务标识及成功字幕暂存到宿主本机插件存储，未加密，不缓存原始音频和 CLI 日志。未领取结果自完成起最多保留 72 小时，便于宿主稍后查询；首次按原账号和任务取回后，改回 30 分钟短时缓存。之后的查询不会延长保留期。过期记录在定时清理或下次读写时移除。上限 128 项、8 MiB：超限时先删除已领取结果；仍超限则拒绝新任务或将新结果标为仅进程内可用并返回 recoveryUnavailable。存储损坏或读写失败返回明确错误，不自动重跑。插件在结果写回前退出无法重连 CLI，网关查询会得到 failed 并提示核对会话，不自动重跑。此状态不保证云端已经停机。超过 72 小时仍未领取的结果会被删除。

| 模型 | 运行时 | 输入与输出 | 许可 |
| --- | --- | --- | --- |
| `whisper-large-v3-turbo` | CPU，0 CU | `audio` → faster-whisper large-v3-turbo INT8，返回 text、language、segments（含 words 和秒级起止时间）、srt | MIT |
| `qwen3-tts` | T4 16 GB | `input` 朗读文本 → FP16 合成 WAV。默认用 0.6B-CustomVoice 的 Vivian 音色。提供 `ref_audio`（兼容 `reference_audio`，建议约 3 秒清晰且获授权的 WAV）时改用 0.6B-Base 克隆声音。可传参考音频原文 `ref_text`，省略时仅提取说话人向量 | Apache-2.0 |
| `realesrgan-x2plus` | T4 16 GB | `image` → spandrel 加载 RealESRGAN_x2plus.pth，FP16 推理，输出宽高各两倍的 RGB PNG | BSD-3-Clause |

`minVramGb` 为规划估值，实际占用随输入大小变化。缺少素材、无有效输出、依赖或推理失败时返回错误。分配阶段限流（429/503）按账号冷却 120 秒，可切换其他账号。会话配置为 `reuseSession` 和 `idleTimeoutSec`。

## MiniMax-H3 数字人口播（仅限网页 Notebook）

当前 CLI 不支持直接申请 A100。网关目录和 `/v1/models` 仅列出上述 3 个 CPU/T4 模型。Notebook 中关于从 PrismGate 提交任务的旧说明已不适用。

1. 从插件引导卡片[打开内置 Notebook](https://colab.research.google.com/github/prismgate-dev/prismgate-plugin-colab/blob/main/notebooks/MiniMax_H3_A100.ipynb)，也可上传插件内的 `notebooks/MiniMax_H3_A100.ipynb`。
2. 在 Colab 网页端选择 A100，运行前两个代码单元，确认已部署 ComfyUI 的 `MiniMaxH3ReferenceToVideo` 节点和 `int8_convrot` 权重。
3. 将人像和 WAV 音频放入 `ComfyUI/input`，按第三个代码单元的说明手动调用函数。用完请断开并删除运行时，避免继续计费。
