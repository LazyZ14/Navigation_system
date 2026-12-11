# 开发与验证

当前维护高德实时/Demo 双模式导航、设备无关 GPS 总线与 iOS 采集/录制。旧离线地图和本地路线算法已移除；历史设计文档仅供追溯。

## 本地流程

启动步骤参见 [README](README.md)。服务使用后端单进程、前端 Vite；不需要地图下载、OSRM、Ollama 或生成 GeoJSON。

- 后端全量测试：在 `backend/` 运行 `.venv/bin/python -m pytest -q`。
- 前端全量测试：在仓库根目录运行 `npm --prefix frontend test`。
- 类型与生产构建：`npm --prefix frontend run build`。
- 容器配置校验：`docker compose config --quiet`。
- 本地冒烟检查：启动服务后运行 `bash scripts/smoke_test.sh`；可用 `API_BASE_URL`/`FRONTEND_BASE_URL` 调整端口。

GPS 测试使用合成坐标和测试令牌；高德控制器测试覆盖正常推进、无可达路线、路外/低精度噪点、偏航触发节流重算及模式切换。iOS 真机定位和在线高德算路仍需人工验收，自动测试不会调用收费 API。

## 隐私与提交

新增配置只能提交空值示例。真实 `.env*`、录制轨迹、日志、签名密钥和本地数据库不得入库。忽略规则测试使用 `git check-ignore --no-index` 验证任意层级路径；源码凭证检查只报告路径，不输出值。

`.gitignore` 不会阻止 `git add -f`，也不能清理已跟踪文件/历史。`VITE_` 配置会写进本地构建的 JS，构建产物不得提交。Docker 构建显式排除本地环境文件，避免把高德或 GPS 凭证带入镜像。

2026-11-27 本地审计发现高德 Key/安全密钥曾出现在旧提交 `28cba08` 的配置源码中，`87a2a5b` 已从当时源码移除；历史仍保留。需要在控制台轮换旧凭证，本分支不重写历史。

## 第四阶段人工验收

1. 启动后端和前端，用合成 Demo 路线导航至少 5 秒后刷新：应保留目的地/路线、停在上次同步位置并暂停，点击继续可推进。
2. 后端重启（保留同一 SQLite 文件）后刷新，仍可恢复未过期会话；用单独测试库设置 `NAVIGATION_SESSION_TTL_S=60`，关闭页面超过 60 秒后重开，应回到搜索。
3. 实车模式仅用测试设备/合成定位验证：刷新恢复分屏，GPS 未恢复前提示定位不可用；相机延迟不阻塞布局恢复。
4. 导航期间停止后端，应保持布局、显示会话恢复提示；重启后自动恢复。结束请求失败不能假装已结束；恢复后再次确认结束，再刷新不得复活。
5. 两个标签页同时更改目的地，过期版本必须被拒绝并同步；模拟 SDK 加载失败后使用地图重试，不得重复挂载地图或监听器。
6. 已有正常路线推进、无可达路线、低精度/路外噪点和偏航冷却场景由 Vitest 覆盖；在线高德权限、iPhone 与 Ubuntu 摄像头仍需真实环境人工验收。

API 模型与合成请求示例见 `/docs` 中的 navigation 组。会话恢复只查询 SQLite，绝不调用付费云 API。标准库 SQLite 使用每次操作独立连接和写事务，不需要安装数据库服务。不可将真实导航会话数据库提交 Git。

## 第五阶段浏览器验收

环境：Node.js ≥22.12、本机 Chrome/Chromium、现有 `backend/.venv`；前端依赖通过锁文件安装。`puppeteer-core` 仅作为开发依赖，不下载浏览器。默认检测 macOS Chrome 或 Linux Chrome/Chromium，也可用 `CHROME_BIN` 指定可执行文件。

```bash
npm --prefix frontend run test:e2e
# 可选：保存合成环境截图
npm --prefix frontend run test:e2e -- --screenshots
# 定向复现，例如结束失败或横屏实车流程
npm --prefix frontend run test:e2e -- --case=Failed
npm --prefix frontend run test:e2e -- --case=Live
```

`--case` 按用例名称子串匹配；未匹配任何用例会以非零状态退出，避免把空跑当成通过。

脚本自动启动随机本机端口的 Vite 与 FastAPI，使用临时 SQLite、合成 GPS 令牌/坐标和独立浏览器上下文；结束时关闭自身进程并清理临时数据库。仅替换外部高德 SDK，业务代码不包含验收入口或模拟模式后门。非本机页面请求被阻断，地图 Key 使用合成占位值；不会读取真实定位、下载模型或调用地图云服务。

本地日志和可选截图位于已忽略的 `.superpowers/phase5/browser/`。截图中的底图明确标注为合成示意，不代表真实高德效果。手机竖屏检查 390×844；短横屏实车检查 844×390 与 780×360。低高度屏幕允许整张抽屉滚动，常规视口仍固定头尾并独立滚动中间内容。

详见 [第五阶段验收报告](docs/superpowers/reports/2026-12-10-phase5-acceptance.md)。真实 iPhone、Ubuntu 摄像头/视频帧、线上高德权限与算路、VoiceOver/TalkBack 仍需单独人工签收。
