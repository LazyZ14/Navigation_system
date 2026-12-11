# 第五阶段 Qwen 团队审查与修复

日期：2026-12-11。分支：`feature/amap-frontend-phase5`。
审查范围：`9f292e5...2f729f3`，17 个文件；修复继续位于同一分支。

## 执行方式与结论

按 team 技能启动 3 个独立 Claude Code `code-reviewer` 子代理，实际模型均为当前配置的 **`qwen3.7-max[1m]`**。不是 Claude 模型。仅开放 Read/Glob/Grep，禁止修改、执行命令、读取密钥和继续委派；未启用额外 Codex 预检。

3/3 成功返回非空报告，退出码均为 0，`is_error=false`，无权限拒绝或超时；耗时分别为 108.9、280.4、192.8 秒。原始提示、结果和执行元数据保存在未跟踪的 `.superpowers/team-phase5-2026-12-11/`。

| 代理 | 重点 | 审查结果 |
| --- | --- | --- |
| Qwen 1 | 弹窗焦点、键盘、抽屉状态、结束导航与模式隔离 | 无缺陷发现 |
| Qwen 2 | CSS 级联、响应式布局、触控尺寸和 HTML 语义 | 1 项 MINOR：危险按钮悬停无颜色变化 |
| Qwen 3 | 浏览器验收隔离、清理、可靠性、fetch 边界 | 2 项 MINOR 硬化建议、2 项 NIT，逐项核实如下 |

原始报告合计：0 BLOCKER / 0 MAJOR / 3 MINOR / 2 NIT。没有代理报告阻断或重大缺陷。核实后修复 1 项代理发现和 1 项主审补充发现。最终 **APPROVED**：没有未解决的阻断或重大问题。

## 确认并修复

| 来源 | 问题与影响 | 失败证据 | 最小修复与回归 |
| --- | --- | --- | --- |
| Qwen 2，MINOR | `frontend/src/amap-style.css` 的危险按钮默认与 hover 都是 `#b91c1c`，丢失悬停反馈 | 先添加实际 Chrome 计算样式断言，定向 Demo lifecycle 用例等待颜色变化超时失败 | hover 改为 `#991b1b`；浏览器断言验证有颜色变化且文字对比度仍 ≥4.5:1 |
| 主审补充，MINOR | `frontend/e2e/acceptance.mjs` 的 `--case` 拼错时报告 0 项通过并以 0 退出，可能产生错误验收结论 | `--case=NoSuchAcceptanceScenario` 实际输出 `0 scenarios passed`、exit 0；负向检查失败 | 汇总前断言至少通过一个场景；同一负向检查变绿，命令明确非零退出并说明未匹配；文档同步说明 |

两个问题均先观察失败再修复。危险按钮回归保留在完整浏览器验收流程中；空匹配保护由运行器本身断言，负向命令验证其退出行为。未改变导航业务、坐标或持久化协议。

## 其他建议的处理

| 来源 | 建议 | 核实与处理 |
| --- | --- | --- |
| Qwen 3，MINOR | 子进程继承父进程环境可能携带其他秘密变量 | 当前地图 Key、安全密钥、GPS Token、摄像头配置及数据库路径均被合成值覆盖；代理也确认没有现用的额外 `VITE_*` 凭据。未提供当前代码向外发送秘密的证据，作为条件性硬化建议保留。运行器仍继承其他环境变量，不声称进行了全环境净化 |
| Qwen 3，MINOR | SIGKILL 后若进程仍处于不可中断系统调用，stop 可能等待退出 | 常规 SIGTERM→SIGKILL 和 exit 清理成立；建议的超时 resolve 并不能终止真实进程，反而会提前删除仍可能使用的临时存储。未采用无复现证据的兜底 |
| Qwen 3，NIT | active() 未单独检查 response.ok，故障诊断可能不够直接 | 保留为诊断性小项；测试链中的后续请求与断言仍会暴露错误，当前实际 API 全套验收通过。此次未为错误信息重构测试辅助函数 |
| Qwen 3，NIT | 给 Vite 子进程增加具名变量，供未来重启使用 | 当前无需重启 Vite；已有 children Set 管理并清理其句柄。未添加未使用变量 |

## 验证

- `npm --prefix frontend test`：143 项通过，16 个测试文件。
- `npm --prefix frontend run build`：TypeScript / Vite 通过。
- `npm --prefix frontend run test:e2e`：8 组完整浏览器验收通过，包含新增 hover 回归。
- `npm --prefix frontend run test:e2e -- --case='Demo lifecycle'`：定向回归通过。
- `npm --prefix frontend run test:e2e -- --case=NoSuchAcceptanceScenario`：预期非零退出，并包含 `No acceptance scenarios matched`；负向检查通过。
- 后端 `.venv/bin/python -m pytest -q`：124 项通过，2 项现有依赖弃用警告；此次未修改后端。
- `docker compose config --quiet`、`git diff --check`：通过。

浏览器继续使用合成高德 SDK、真实本机 API/SQLite 和合成 GPS。未调用收费接口、未下载模型、未使用真实轨迹。真实高德 SDK/权限、真机 GPS/摄像头、VoiceOver/TalkBack 仍需人工验收。没有推送或创建 PR。
