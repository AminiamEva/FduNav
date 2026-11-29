# FduNav Tauri

Windows x64 安装包使用系统 Microsoft Edge WebView2，并跳过运行时安装步骤。macOS Apple Silicon 使用系统 WKWebView，分发格式为 DMG，应用使用临时签名（ad-hoc），未进行 Apple 公证。安装包自带运行 SQLite、邮件和校园服务的 Node.js 后端，用户无需另装 Node.js。

数据保存在 Tauri 的独立应用数据目录，已有 Electron 配置和凭据需要重新设置。系统通知可显示提醒，目前点击通知和撤回已显示通知的行为与 Electron 版有差异。

## 发布

Actions 中的 **Tauri Desktop** 每 15 分钟检查 `CPJiNan/FduNav-Desktop` 的 `main`。构建固定到检查时的上游提交，连续多次推送合并为最新一次检查观察到的提交。上游版本或包装代码发生变化时，Windows 和 macOS 都构建成功后才会在本 fork 的 Releases 发布。发布标签包含上游提交和包装代码的标识。Actions 里也可以手动检查。GitHub 可能延迟定时任务，公开仓库连续 60 天没有活动时可能停用定时任务。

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
