Agy Desk (Windows x64 · Tauri v2)
===================================

运行前提：
- 本机已安装并登录 Google Antigravity CLI (`agy`)
- 无需安装 Node.js 或 Rust（已内置 Web 界面与微软 DevTunnel）

使用方法：
1. 双击 `Agy Desk.exe` 启动桌面端与本地网关（默认监听 `:3188`）
2. 点击左侧「连接 Antigravity」，再用手机扫码打开网页版对话
3. 远程公网访问：
   - 同 Wi-Fi 直接扫描右侧二维码
   - 外网使用推荐点击「微软登录开启」（或「GitHub 登录开启」），首次登录一次，之后一键直连
4. 关闭窗口即自动通过 Windows Job Object 彻底清理本地网关、`agy acp` 与公网隧道，零后台残留

自动更新发布说明（开发者）：
- 签名私钥保存在本机 `%USERPROFILE%\.gemini\agy-desk\tauri-updater.key`（切勿提交到仓库）
- 在 GitHub 仓库 Settings -> Secrets -> Actions 添加 `TAURI_SIGNING_PRIVATE_KEY`（值为私钥文件内容）
- 更新 `src-tauri/tauri.conf.json` 与 `src-tauri/Cargo.toml` 版本号后，推送 `v*` 标签（如 `git tag v0.2.0 && git push origin v0.2.0`），GitHub Actions 将自动构建、签名并发布 `latest.json` 与安装包
