# 云切片打印桥接（Printer Bridge）

把云切片的打印结果直接送到你自己的 3D 打印机。零依赖，仅需 Node.js 18+。

## 为什么需要它

云端服务器无法直接访问你家里的打印机（在局域网内、经过 NAT）。因此采用**用户侧桥接**：

```
网页切片完成 → 云端打印队列（按设备码存放）→ 你电脑上的桥接程序轮询取回 → 本地协议上传到打印机并触发打印
```

打印机账号 / 访问码 / API Key 只保存在你本地的 `config.json`，**不会上传到云端**。

## 支持范围（多驱动）

| `printer.type` | 品牌 | 方式 |
|---|---|---|
| `bambu-lan` | 拓竹 Bambu Lab（P1/X1/A1/mini 等） | LAN 模式：隐式 FTPS(990) 上传 + MQTT(8883) 触发 |
| `octoprint` | **OctoPrint**，以及兼容它的 Moonraker / Klipper 设备（含创想 K1/K2、闪铸 AD5M/AD5X 等刷 Klipper 的机器） | HTTP `POST /api/files/local` 上传 + `select,print` 触发 |
| `moonraker` | Klipper / Fluidd / Mainsail / Voron（Moonraker 原生 API） | HTTP `POST /server/files/upload` + `/printer/print/start` |
| `dry-run` | 无打印机时自测 | 只把 G-code 下载到 `received/`，不连接打印机 |

> **覆盖大量第三方机型的关键**：OctoPrint 兼容 API 是事实标准。Moonraker（Klipper 生态）自带 `octoprint_compat` 兼容层，Prusa Link 也兼容它。所以很多品牌只要跑 Klipper/OctoPrint，用 `octoprint` 或 `moonraker` 驱动即可直发。

## 快速开始：配对向导（推荐）

1. 在云切片网页切片完成后，点 **「🔗 配对桥接程序 · 生成二维码」**，会显示一个 6 位配对码（15 分钟内有效、仅可用一次）。
2. 在你电脑上、与打印机同一局域网的机器运行：

   ```bash
   node bridge.mjs --setup <配对码>
   ```

   按提示选机型、填打印机 IP / 访问码，向导会自动用配对码换取设备码并写好 `config.json`。
3. 看到「桥接已就绪」后回到网页，设备码已自动填好。启动桥接：

   ```bash
   node bridge.mjs
   ```

4. 切片完成后点「发送」即可。

> 配对码只用来把「网页」和「你本地的桥接」关联到同一设备码，不含任何打印机凭证；打印机信息全程只在本地填写。

## 手动配置（可选）

```bash
cp config.example.json config.json
```

拓竹示例见 `config.example.json`。其他驱动示例：

**OctoPrint / Moonraker 兼容**
```json
{
  "device": "dev-a1b2c3d4",
  "cloudUrl": "http://localhost:4179",
  "sharecode": "",
  "printer": { "type": "octoprint", "host": "192.168.1.50", "port": 80, "apiKey": "你的APIKey", "autoStart": true }
}
```

**Moonraker 原生**
```json
{
  "printer": { "type": "moonraker", "host": "192.168.1.51", "port": 7125, "apiKey": "", "autoStart": true }
}
```

- 用 Klipper 设备走 `octoprint` 驱动时，需在 `moonraker.conf` 加 `[octoprint_compat]` 并重启 Moonraker；否则改用 `moonraker` 原生驱动。
- Moonraker 默认无鉴权，`apiKey` 留空即可；OctoPrint 的 Key 在「设置 → API」里复制。
- `autoStart: false` 表示只上传、不自动开始打印（需手动在界面点打印）。

## 自测

```bash
npm run selftest
```

用本地 mock 的 FTPS / MQTT / OctoPrint / Moonraker 服务验证全部驱动的上传与打印命令（无需真实打印机）。

## 常见问题

- **拓竹 MQTT 返回码 5 / 连接被拒绝**：accessCode 填错，或未开启局域网模式。
- **拓竹 FTP 上传失败**：确认 IP 正确、端口 990 未被防火墙拦截。
- **OctoPrint/Moonraker 上传 403**：API Key 错误，或 OctoPrint 未开启 API；Moonraker 需检查 `trusted_clients`。
- **Klipper 用 octoprint 驱动上传成功但不打印**：服务端的 start 命令失败，改用 `moonraker` 原生驱动，或检查 `[octoprint_compat]` 是否已配置。
- **发送后没反应**：网页设备码必须与 `config.json` 的 `device` 完全一致；桥接须保持运行（可在网页看任务状态流转）。
- **任务过期**：G-code 在云端保留 3 小时，超时需重新切片。

## 安全说明

- 零依赖：只用 Node.js 内置模块，无需 `npm install`。
- 打印机凭证仅在本地；云端队列只存切片结果与设备码。
- 设备码相当于配对密钥，由配对向导自动生成，不易猜。
- 配对码一次性、15 分钟过期，兑换后立即失效。
