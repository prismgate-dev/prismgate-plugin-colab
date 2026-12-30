# 更新日志

## [1.0.2] - 2026-12-31

### 新增
- 为 `prerequisites` 中的 `colab` CLI 补充 PrismGate 通用声明式安装与版本更新字段（`versionArgs`、`install`、`registry`、`postInstallHint`），支持在插件详情页一键安装或升级 `google-colab-cli`。

### 优化
- `resolveColabCli` 新增 Windows 常见 Python 用户目录自动发现（`%LOCALAPPDATA%\Programs\Python\Python*\Scripts\colab.exe`、`%APPDATA%\Python\Python*\Scripts\colab.exe`）及 `where colab` / `which colab` 系统路径探测。
- 检测到本机已安装 `colab` CLI 且存在已启用账号或已绑定配置时，CPU / T4 CLI 配方模型不再因缺少私有配置文件而被死锁为离线状态，支持在「模型能力」中直接试运行。
- 当本机 CLI 尚未完成 `colab auth login` 授权或缺少独立配置文件时，`executeColabRecipe` 返回清晰可操作的中文错误提示，避免静默卡死，同时保留账号隔离锁与超时自动释放租约机制。

## [1.0.1] - 2026-12-30

- 补充 `permissions` 权限声明与 `colab` CLI 环境自检 `prerequisites`。
- 新增插件内置矢量图标 `icon.svg`。

## [1.0.0] - 2026-12-30

- 初始发布：支持 Google Colab 隔离网页登录、CU 余额查询、声明式 `recipes.json` 配方清单与 A100 Notebook 手册引导。
