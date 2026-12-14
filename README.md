# Arco Cloud Slicer · 云切片工作台

无需下载，有网就能用，下载以后没网也能用～支持海量打印机预设。
把 OrcaSlicer 的切片内核（libslic3r）编译为 WASM，运行在 **Node.js 服务端**：浏览器做 3D 摆盘/缩放/多色预览，云端完成切片，切完下载 G-code。手机与桌面均可用。配套的用户侧桥接程序可把切片结果直接发到打印机。

## 界面预览

| 桌面端 | 手机端 |
|---|---|
| ![桌面界面](docs/screenshot-desktop.png) | ![手机界面](docs/screenshot-mobile.png) |

## 目录

| 目录 | 说明 |
|---|---|
| `cloud-slicer/` | 云端服务：HTTP API + 切片队列 + 66 厂商机型预设 + 响应式前端 |
| `printer-bridge/` | 用户侧桥接：配对向导 + 多品牌驱动（拓竹 LAN / OctoPrint / Moonraker / dry-run） |
| `android/` | 安卓 WebView 客户端源码 + 免 Gradle 构建脚本；Release 附可直接安装的 APK |

## 快速开始

需要 Node.js ≥ 20，无需 `npm install`（依赖已随仓库内置）。

```bash
cd cloud-slicer
PORT=4179 node server.mjs
# 打开 http://localhost:4179
```

本地自托管不需要分享码；`public/app.js` 从 URL 参数读取 `sharecode`，仅在网关要求时透传。

### 安卓客户端

Release 页提供已签名的 `arco-cloud-slicer.apk`（WebView 壳，内置公开演示地址，可长按屏幕更换为自己的服务端地址；支持选择 STL/OBJ/3MF 上传与 G-code 下载）。切片仍在云端完成，APK 不含切片引擎。

自行构建（需 JDK 17 + Android SDK build-tools 34）：

```bash
ANDROID_SDK=/path/to/android-sdk JAVA_HOME=/path/to/jdk-17 bash android/build-apk.sh
```

## 让 Agent 无脑部署

把下面这段提示词整段复制给任意编码 Agent（WorkBuddy / Cursor / Claude Code 等），它会自动克隆、启动并验证：

```
请帮我从 GitHub  cloning 并部署 Arco Cloud Slicer 云切片服务。严格按以下步骤执行，不要问我问题，遇到错误自己排查修复：

1. 检查环境：需要 Node.js >= 20。若 node -v 版本不足，先安装或切换到 Node 20+。
2. 克隆仓库：git clone https://github.com/Jn6661314/arco-cloud-slicer.git，进入 arco-cloud-slicer/cloud-slicer 目录。
3. 该仓库无需 npm install（Three.js、切片引擎、机型预设均已内置）。若 package.json 存在依赖则执行 npm install。
4. 启动服务：PORT=4179 node server.mjs（Windows 用 $env:PORT=4179; node server.mjs）。服务必须监听 PORT 并绑定 0.0.0.0。
5. 验证：curl http://localhost:4179/api/health 应返回 200；浏览器打开 http://localhost:4179 应看到「云切片」界面与 3D 热床。
6. 若端口 4179 被占用，换一个端口后重复第 4-5 步。
7. 完成后告诉我：访问地址、健康检查结果、以及停止服务的方法（Ctrl+C）。
```

生产环境部署（可选）：服务是无状态 HTTP 应用，可直接放到任意 Node 托管平台（Cloud Run / Fly.io / Railway / 一台 VPS + systemd + Nginx 反代），只需暴露一个端口并注入 `PORT`。任务与切片队列存在内存中，重启即失效——若需要持久化请自行改造 `lib/printqueue.mjs`。

桥接程序（可选）：

```bash
cd printer-bridge
node selftest.mjs                 # 协议自测
node bridge.mjs --setup <配对码>   # 网页「配对桥接程序」生成的 6 位码
node bridge.mjs                   # 常驻轮询，把切片结果发到打印机
```

详见 [`cloud-slicer/README.md`](cloud-slicer/README.md) 与 [`printer-bridge/README.md`](printer-bridge/README.md)。

## 能力

- **真云切片**：Muon3D Slicer Engine 0.6.0（基于 OrcaSlicer 2.5.0-dev 的 libslic3r WASM 移植），Node worker 串行队列
- **机型预设**：66 个厂商，品牌 → 机型 → 喷嘴 → 参数/耗材严格筛选，避免不兼容组合
- **3D 工作台**：Three.js 解析 STL/OBJ/3MF，拖动平移、缩放、旋转、自动摆盘、点击高亮、多色区域涂色
- **多色**：按高度分层与自定义区域，识别多色 3MF 颜色，G-code 含换料指令
- **云打印**：一次性配对码把网页与本地桥接绑定；桥接用 LAN 协议直发打印机，凭证留在用户本地
- **自包含**：Three.js / loaders / fflate / QR 库均本地内置，无 CDN 依赖

## 上游致谢

本项目站在以下上游项目的肩上，特此致谢；各上游保留其原始版权与许可：

- **[Muon3D Slicer Engine](https://github.com/Muon-3D/muon3d-slicer-engine)**（AGPL-3.0，Copyright © 2026 Muon 3D Technologies Limited）——本项目的服务端切片内核，将 OrcaSlicer 的 libslic3r 移植为 WebAssembly。
- **[OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer)**（AGPL-3.0）——切片算法来源。其上游谱系为 Bambu Studio（Bambu Lab）→ PrusaSlicer（Prusa Research）→ Slic3r（Alessandro Ranellucci 与 RepRap 社区），并含 SuperSlicer 与 Ultimaker CuraEngine（Arachne 壁厚生成器）的工作。版权声明见引擎内 `NOTICE`，构建来源与对应源码见 `SOURCE.md`、完整第三方清单见 `THIRD-PARTY-NOTICES.md`。
- **[Three.js](https://github.com/mrdoob/three.js)**、**[fflate](https://github.com/101arrowz/fflate)**、**[qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator)**（均 MIT）——浏览器端 3D 预览、3MF 解压与配对二维码。许可全文见 `cloud-slicer/public/vendor/NOTICES.md`。
- 机型预设来自 Muon3D 打包的 OrcaSlicer 厂商配置文件，版权归各自厂商与上游作者所有。

## 许可与第三方组件

本仓库自身新增代码采用 **AGPL-3.0**（见 [LICENSE](LICENSE)），与内置引擎许可一致，兼容其网络服务源码开放（AGPL 第 13 条）义务。

内置的第三方组件各自保留原许可：

| 组件 | 许可 | 位置 / 声明 |
|---|---|---|
| Muon3D Slicer Engine 0.6.0-m1.9 | AGPL-3.0 | `cloud-slicer/engine/muon3d-slicer-engine-*`（含 `LICENSE` / `NOTICE` / `SOURCE.md` / `THIRD-PARTY-NOTICES.md`） |
| Muon3D Slicer Profiles 0.6.0-m1.9 | AGPL-3.0 | `cloud-slicer/engine/muon3d-slicer-profiles-*`（含 `LICENSE`） |
| engine protocol 定义 | Apache-2.0 | `cloud-slicer/engine/protocol`（含 `LICENSE`） |
| Three.js / loaders / controls | MIT | `cloud-slicer/public/vendor`（见 `NOTICES.md`） |
| fflate | MIT | `cloud-slicer/public/vendor/libs`（见 `NOTICES.md`） |
| qrcode-generator | MIT | `cloud-slicer/public/vendor/qrcode.js`（见 `NOTICES.md`） |

若你要商用或再分发，请先核对上述组件的许可义务（尤其 AGPL-3.0 的网络服务源码开放要求）。本项目不修改引擎二进制；如二次修改，请遵守 AGPL 的标注与源码提供义务。

## 已知限制

- 切片队列串行、任务内存存储，进程重启即丢失
- 打印队列非持久化（任务 TTL 3 小时）
- 云打印当前覆盖拓竹 LAN、OctoPrint 兼容设备（含 Klipper/创想 K1·K2/闪铸 AD5M 等）与 Moonraker 原生；创想云/纵维云/闪铸云 API 未实现
- 仅使用官方支持的 LAN 协议，不代存用户云账号凭证
