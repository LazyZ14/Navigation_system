# ADR-005 — Phased Branch & Linked Worktree Migration Strategy

- **Decision Status**：`PROPOSED`
- **Date / Verification Date**：2026-12-01
- **Baseline**：`origin/main` @ `d422fac83c6ca093a784e084ac26d3255e6c894f`

---

## Context

`Navigation_system` 仓库内同时存在多条活跃工作流（主干高德 Web 导航、GPS/iOS 分支、Vision 分支、Ubuntu 摄像头实验文件等）。原生 Qt 迁移涉及 UI 壳体、地图/算路、GPS、Vision、Voice、Coordinator 与 Ubuntu 部署多个域，若在主工作区串行大改或过早删除 `frontend/`，将造成严重合并冲突与业务回退风险。

## Decision

采用 **契约先行 + 门禁驱动 + Linked Worktree 并行 + 末尾 Cutover** 的迁移分支策略：

1. **8 阶段职责隔离分支**：按 `docs/native-qt-architecture-plan`（Planning）→ `feature/native-qt-foundation`（Phase 1）→ 并行域分支（Phase 2 Map/Nav、Phase 3 GPS、Phase 4 Vision、Phase 5 Voice）→ `feature/native-ar-coordinator`（Phase 6）→ `feature/native-ubuntu-delivery`（Phase 7）→ `refactor/native-ui-cutover`（Phase 8）推进。
2. **强制 Linked Worktree**：所有新分支在 `.worktrees/<name>` 中创建独立 Linked Worktree，保护主工作区与未跟踪实验文件，严禁在主工作区试验新地图引擎或执行破坏性 Git 操作（`reset --hard`、`clean`、`force push`）。
3. **契约与实现解耦 + 槽位化 QML**：Phase 1 冻结 `shared_contracts/` 与 `MainWindow.qml` 的 `Loader` 槽位，使 Phase 2–5 可在各自独立子目录中并行开发而极少触碰共享文件。
4. **双门禁保护**：Phase 2 受 **Map Feasibility Gate** 门禁保护；Phase 8 受 **Legacy Cutover Gate** 门禁保护且在删除 `frontend/` 前必须对 `main` 打稳定回滚标签。

## Evidence

- 仓库 `.gitignore` 已内置 `.worktrees/` 忽略规则，且当前已有 `.worktrees/iphone-gps-sender` 的成熟实践先例。
- **Verification Date**：2026-12-01

## Trade-offs

- **优势**：最大化并行开发吞吐量；全程保持现有高德 Web 导航可运行、可回滚；降低多开发者同时修改 QML/Python 装配代码的冲突率。
- **代价**：需要维护清晰的 Stacked PR 纪律与契约版本约定，禁止循环 cherry-pick。

## Open Questions

- `OPEN`：CI 流水线（如 GitHub Actions）何时增加 Linux `QT_QPA_PLATFORM=offscreen` 无头测试任务（建议在 Phase 1 同步评估）。
