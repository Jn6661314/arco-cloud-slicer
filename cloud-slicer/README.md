# 云切片 Cloud Slicer

把 OrcaSlicer 的切片内核（libslic3r）编译成 WASM，放在 Node.js 服务端运行。浏览器内 3D 摆盘、缩放旋转、多色分层，云端切片，切完下载 G-code。手机和电脑都能用。

## 已完成

- **3D 工作台**：Three.js 在浏览器内解析 STL/OBJ/3MF 并渲染；多模型堆叠、拖动平移、缩放、Z 轴旋转、自动摆盘、越界提示
- **机型联动**：品牌 → 打印机 → 打印参数 → 耗材三级联动，参数与耗材按所选机型严格筛选（如 X1C 31 套参数/98 种耗材）
- **多色**：按模型高度分层上色（最多 8 色），引擎按三角形 paint 分配耗材槽，G-code 含自动换料指令；需打印机支持多耗材（AMS/CFS）
- 引擎：Muon3D Slicer Engine 0.6.0（基于 OrcaSlicer 2.5.0-dev 的 libslic3r WASM 移植）
- 机型预设：66 个厂商，含拓竹 BBL、创想三维 Creality、纵维立方 Anycubic、Elegoo、Prusa、Snapmaker、Voron 等
- 输入格式：STL（二进制/ASCII）、OBJ、3MF
- 输出：OrcaSlicer 原生 G-code，带完整切片统计（时间/层数/耗材/多色换料）
- 实测：拓竹 X1C、创想 Ender-3 V3 KE、纵维立方 Kobra 3 均切片成功；双色立方体 G-code 含 `; filament: 1,2` 与 T0/T1 换料指令

## 目录结构

```
cloud-slicer/
├── server.mjs              # HTTP 服务（单端口，监听 PORT，绑定 0.0.0.0）
├── lib/
│   ├── engine.mjs          # 引擎 worker 封装 + 串行切片队列
│   ├── presets.mjs         # 66 厂商预设加载/机型过滤/展平/热床尺寸
│   ├── mesh.mjs            # STL/OBJ/3MF 解析 + 模型摆盘（兼容旧接口）
│   └── paint.mjs           # 多色 paint 编码 + 多耗材机器配置
├── public/
│   ├── index.html          # 响应式界面（手机/桌面）
│   ├── app.js              # 机型联动 / 多色 / 切片轮询
│   ├── viewer.js           # Three.js 3D 工作台：解析/渲染/摆盘/染色/导出
│   └── vendor/             # 本地 Three.js + loaders + fflate（无 CDN 依赖）
├── engine/
│   ├── muon3d-slicer-engine-0.6.0-m1.9/   # WASM 引擎运行时（12MB）
│   ├── muon3d-slicer-profiles-0.6.0-m1.9/ # 机型预设库（2.8MB）
│   ├── protocol/           # 协议包（Apache-2.0，dist 已改名为 pdist 以适配部署）
│   └── verify.mjs          # 引擎自检脚本
└── package.json
```

## API

| 端点 | 说明 |
|---|---|
| `GET /api/health` | 健康检查、引擎版本、队列状态 |
| `GET /api/vendors` | 厂商列表 |
| `GET /api/vendor?id=BBL&machine=<机型>` | 机型对应的打印机/参数/耗材预设 |
| `POST /api/slice` | 提交切片（JSON：objects[]，每项含 name/positions(base64 Float32 床坐标)/可选 paint.assignments；或旧式 filename/data；多色加 multicolor/slotCount/colors） |
| `GET /api/job?id=<jobId>` | 查询进度与结果 |
| `GET /api/download/<jobId>` | 下载 G-code |

提交切片后返回 `jobId`，前端轮询 `/api/job`，避免长请求超时。结果保留 3 小时。

## 本地运行

```bash
cd cloud-slicer
node server.mjs        # 默认 3000 端口，可用 PORT 环境变量覆盖
node engine/verify.mjs # 引擎自检：切一个 20mm 立方体
```

## 部署到 WorkBuddy 云服务

项目已按沙箱要求实现：单端口 HTTP 服务、监听 `PORT`、绑定 `0.0.0.0`、无外部数据库依赖（任务状态在内存）。部署时整个目录约 15MB。

注意：切片是 CPU 密集型任务，服务端用串行队列 + 异步轮询模式，单个任务通常几秒到几十秒。

## 已知限制

- 切片计算在服务端串行执行，并发多任务会排队。
- 机型预设来自 OrcaSlicer 官方库，按机型名匹配打印参数与耗材，个别厂商标注可能需手动微调。
- 多色按**高度分层**上色；引擎不支持单物体内逐面自由涂色（该路径在 WASM 中会崩溃），复杂多色模型建议用桌面版 OrcaSlicer。多色需打印机硬件支持换料。
- 3MF 在浏览器内解析内嵌网格；复杂多物体 3MF 会合并为一个可摆盘对象，不保留对象级独立参数。
- 任务结果仅存内存，服务重启后丢失；生产环境可接云存储持久化。

## 许可

- 引擎 Muon3D Slicer Engine / OrcaSlicer 预设：**AGPL-3.0**。若对外提供服务，需向用户提供对应源码（引擎仓库已在 `engine/*/SOURCE.md` 标注出处）。
- 协议包 `@muon3d/slicer-engine-protocol`：**Apache-2.0**。
- 本项目自身代码：跟随 AGPL-3.0 合规要求。
