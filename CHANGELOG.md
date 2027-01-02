# 更新日志

## 1.3.5

- 移除对宿主 `googleIdentity` 的依赖，改为插件内自包含 `google-web.mjs`，并通过 `pageIdentity` 识别当前 Google 账号。
- 账号权益不再返回 `computeUnits` / `unitsPerHour` / `runtimeCount` / `eligibleGpus`，统一改为通用 `metrics[]` 与 `note`。
- 配方对外改为 `requiredTier` / `badge`，不再返回 `computeTier`。

## 1.3.4

- 指定账号时只使用该账号已绑定且文件仍有效的 CLI 配置；未绑定会明确拒绝，不再回落到其他账号或默认 CLI。无账号的 standalone 仍可使用默认 CLI。
- 模型清单只把已绑定且具备资格的账号列为可执行账号，避免自动选中未绑定或无资格账号。
- 异步转写未领取结果最多保留 72 小时；首次取回后改回 30 分钟短时缓存。查询不会延长保留期。达到 128 项或 8 MiB 时优先清理已领取结果，超限和存储异常返回明确错误。字幕仍以未加密形式暂存在宿主插件私有存储，不保存原始音频和 CLI 日志。

## 1.3.3

- 异步转写在宿主私有存储中暂存结果，绑定账号和任务。中途退出后明确提示无法重连，避免重复提交。

## 1.3.2

- 将 `whisper-large-v3-turbo` 的模型分类从 `audio` 改为 `transcribe`，清单能力同步声明 `transcribe`。

## 1.3.1

- 清单声明 `mediaHosts`、`accountPrompt` 与 `identityMissingHint`，供宿主鉴权预览与 Google 登录引导使用。

## 1.3.0

- 原子模型声明 `badge`、`offlineGuide` 与 `canTestWhenOffline`，保留 A100 Notebook 引导与三个原子模型。
- 账号权益补充通用 `metrics`，同时保留 `computeUnits` / `unitsPerHour`。
- 配置读取优先使用 `ctx.config.get()`，并兼容旧的 `ctx.store`。

## 1.2.0

- Whisper 支持异步提交和轮询，长音频自动转入后台，CLI 执行上限为 10 分钟。
- 默认启用语音活动检测和单束解码，关闭前文条件，保留逐词时间戳与完整 SRT。
- 复用已安装的推理依赖，同一账号的 CPU 与 T4 可并行执行。

## 1.1.3
- Whisper 使用 FFmpeg 解码为 16 kHz 单声道 float32 波形，绕过部分 Colab 环境不兼容的 av.open(metadata_errors=...)。1.1.2 的临时文件方案仍会触发此错误。

## 1.1.2
- 修复 Colab Python 3.13 + PyAV 在 `faster-whisper` 中直接从 `io.BytesIO` 解码音频报错的问题，改为写入临时文件传路径并在完成后自动清理。

## 1.1.1
- 修复 Colab T4（Turing 架构无原生 BF16）运行 `qwen3-tts` 时 `float16` 采样溢出触发 `CUDA error: device-side assert triggered` 的问题，改为 `torch.float32`（0.6B 权重约 2.4GB，T4 16GB 稳定零溢出）。

## 1.1.0

- 对外仅使用原子模型 ID `whisper-large-v3-turbo`、`qwen3-tts`、`realesrgan-x2plus`。语音默认用 Vivian 合成，提供 `ref_audio` 后切换至声音克隆。

- 网关仅保留 CPU Whisper large-v3-turbo 字幕、新增的 T4 Qwen3-TTS 声音克隆和 RealESRGAN 2× 超分。旧配方 ID 不再接受请求。
- 移除自动生成测试素材和占位产物。缺失输入、推理异常和无效输出均返回错误。
- 计算资源分配遇到 429/503 时按账号冷却 120 秒。保留会话配置与网页 A100 引导。

## 1.0.5

- 配置同账号运行时复用和插件会话的空闲回收时间。

## 1.0.4

- 补充多账号故障转移信号和契约测试。

## [1.0.3] - 2027-01-01

- 网关仅提供 12 个 CPU/T4 配方，移除 talking-minimax-h3，保留独立的 MiniMax-H3 A100 网页 Notebook 引导。

## [1.0.2] - 2027-01-01

- 根据各账号的 GPU 清单与套餐分别判断配方资格，显示不可用原因。区分登录过期、人工验证与算力不足，保留 MiniMax-H3 的 A100 复用和 Notebook 指引。

## [1.0.1] - 2026-12-31

- 恢复 MiniMax-H3 数字人口播（A100 量化版）和内置 Notebook，支持 ComfyUI v3、int8_convrot、自动清理显存与动态端口探测。
- 优先复用同账号在线 A100，无会话时尝试 CLI 申请。超时仅清理插件新建的会话，保留用户手动连接的运行时。

## [1.0.0] - 2026-12-31

- 初始正式发布：正式收纳为 PrismGate 官方插件（`@prismgate/plugin-colab`），支持隔离网页登录、账号邮箱与 Pro/Pro+ 订阅识别、CU 计算单元余额查询、声明式 `google-colab-cli` 一键安装与 PyPI 更新检测，内置 12 个 CPU / T4 配方及按类型自动构造试运行示例载荷。
