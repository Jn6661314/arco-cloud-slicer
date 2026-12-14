# Arco Cloud Slicer · 云切片工作台

把 OrcaSlicer 的切片内核（libslic3r）编译为 WASM，运行在 **Node.js 服务端**：浏览器做 3D 摆盘/缩放/多色预览，云端完成切片，切完下载 G-code。手机与桌面均可用。配套的用户侧桥接程序可把切片结果直接发到打印机。

## 目录

| 目录 | 说明 |
|---|---|
| `cloud-slicer/` | 云端服务：HTTP API + 切片队列 + 66 厂商机型预设 + 响应式前端 |
| `printer-bridge/` | 用户侧桥接：配对向导 + 多品牌驱动（拓竹 LAN / OctoPrint / Moonraker / dry-run） |

## 快速开始

需要 Node.js ≥ 20，无需 `npm install`（依赖已随仓库内置）。

```bash
cd cloud-slicer
PORT=4179 node server.mjs
# 打开 http://localhost:4179
```

本地自托管不需要分享码；`public/app.js` 从 URL 参数读取 `sharecode`，仅在网关要求时透传。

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

## 许可与第三方组件

本仓库自身代码采用 **AGPL-3.0**（见 [LICENSE](LICENSE)）。

内置的第三方组件各自保留原许可：

| 组件 | 许可 | 位置 |
|---|---|---|
| Muon3D Slicer Engine 0.6.0-m1.9 | AGPL-3.0 | `cloud-slicer/engine/muon3d-slicer-engine-*` |
| Muon3D Slicer Profiles 0.6.0-m1.9 | AGPL-3.0 | `cloud-slicer/engine/muon3d-slicer-profiles-*` |
| engine protocol 定义 | Apache-2.0 | `cloud-slicer/engine/protocol` |
| Three.js / loaders / controls | MIT | `cloud-slicer/public/vendor` |
| fflate | MIT | `cloud-slicer/public/vendor/libs` |
| qrcode-generator | MIT | `cloud-slicer/public/vendor/qrcode.js` |

若你要商用或再分发，请先核对上述组件的许可义务（尤其 AGPL-3.0 的网络服务源码开放要求）。

## 已知限制

- 切片队列串行、任务内存存储，进程重启即丢失
- 打印队列非持久化（任务 TTL 3 小时）
- 云打印当前覆盖拓竹 LAN、OctoPrint 兼容设备（含 Klipper/创想 K1·K2/闪铸 AD5M 等）与 Moonraker 原生；创想云/纵维云/闪铸云 API 未实现
- 仅使用官方支持的 LAN 协议，不代存用户云账号凭证
