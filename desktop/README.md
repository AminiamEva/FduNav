# FduNav Tauri

Windows x64 安装包使用系统 Microsoft Edge WebView2，并跳过运行时安装步骤。macOS Apple Silicon 使用系统 WKWebView，分发格式为 DMG，应用使用临时签名（ad-hoc），未进行 Apple 公证。安装包自带运行 SQLite、邮件和校园服务的 Node.js 后端，用户无需另装 Node.js。

数据保存在 Tauri 的独立应用数据目录，已有 Electron 配置和凭据需要重新设置。系统通知可显示提醒，目前点击通知和撤回已显示通知的行为与 Electron 版有差异。

## 发布

Actions 中的 **Tauri Desktop** 每 15 分钟检查 `CPJiNan/FduNav-Desktop` 的 `main`。有新提交时，工作流先将上游合并并推送到本 fork 的 `main`，保留 fork 在 `.github` 中的自动化配置。若同步遇到其他合并冲突或推送失败，本轮暂停构建和发布，需先解决冲突或推送问题。

Windows 和 macOS 从同一个已同步的 fork 提交构建，两个安装包都通过检查后发布到本 fork 的 Releases。发布记录同时链接上游提交和实际构建的 fork 提交。同一上游提交和 fork 文件内容只发布一次。Actions 里也可以手动同步和检查。GitHub 可能延迟定时任务，公开仓库连续 60 天没有活动时可能停用定时任务。

## 本地构建

在与目标架构匹配的 Windows 或 macOS 主机上使用 Node.js 26、稳定版 Rust 和对应系统的 Tauri 构建依赖。

```sh
npm ci --ignore-scripts
cd desktop
npm ci --ignore-scripts
npm run build -- --bundles nsis  # Windows
npm run build -- --bundles dmg   # macOS
node scripts/smoke-services.mjs
```

默认使用当前仓库中的上游源文件。指定 `FDUNAV_UPSTREAM` 可改用另一份上游 checkout。打包过程只生成构建目录中的文件。
