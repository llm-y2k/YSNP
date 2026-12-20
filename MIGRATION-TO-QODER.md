# YSNP 项目迁移到 Qoder 实施记录

> 日期：2026-12-15
> 方案：C（本地开发 + Sites 演示混合模式）
> 数据库：SQLite + PostgreSQL（删除 mysql2）
> P1.5 认卡归人：本期落地

---

## 一、已完成工作

### 1.1 高危 Bug 修复（6 项）

| # | Bug | 文件 | 修复内容 |
|---|-----|------|----------|
| 1 | PG 事务 client 不一致 | `src/db/pg-adapter.js` | transaction 方法创建 txAdapter，所有查询绑定到同一 client；支持嵌套事务（SAVEPOINT） |
| 2 | PG INSERT 无 RETURNING → lastId=0 | `src/db/pg-adapter.js` | execute/run 自动检测 INSERT 并追加 `RETURNING id` |
| 3 | 跨校越权改分 | `src/routes/sheets.js` | PUT scores / POST adopt-ai / POST review 三处增加 `sheet.school_id !== schoolId` 校验，返回 403 |
| 4 | 路径遍历 | `src/services/image-store.js` + `src/routes/scans.js` | 新增 `safeResolve(key)` 函数，拒绝 `..`、绝对路径、空字节；resolve 后验证在 DATA_ROOT 内；scans.js 上传时校验 original_key |
| 5 | 硬编码默认口令 | `src/db/seed.js` | 移除 `'ysnp@2026'` 默认值，要求 `SEED_ADMIN_PASSWORD` 环境变量；未设置则跳过种子创建并警告；console.log 不再打印密码 |
| 6 | MASTER_KEY 弱派生 | `src/routes/settings.js` | 要求 `LLM_ENCRYPTION_KEY` 或 `JWT_SECRET` 环境变量，未设置则 process.exit(1)；支持直接提供 64 字符 hex key 避免 scrypt 开销 |

### 1.2 其他安全加固

- **JWT_SECRET 重启失效**：`src/middleware/auth.js` 移除随机 fallback，要求环境变量，未设置则 fail fast
- **事务调用点批量修复**：13 处 `adapter.transaction(async () => {...})` 改为 `async (tx) => { const adapter = tx; ...}`，确保 PG 模式下事务内所有查询走同一 client
- **删除 mysql2 依赖**：`package.json` 移除未使用的 `mysql2`，统一为 SQLite + PostgreSQL

### 1.3 环境变量配置

新增 `.env.example` 文件，文档化所有必需环境变量：
- `DB_DRIVER`（sqlite/postgresql）
- `PG_*`（PostgreSQL 连接参数）
- `JWT_SECRET`（必填，32 字节 hex）
- `LLM_ENCRYPTION_KEY`（必填，API Key 加密主密钥）
- `SEED_ADMIN_PASSWORD`（首次部署必填）
- `PORT`、`UPLOAD_DIR`（可选）

### 1.4 P1.5 认卡与归人（后端核心）

新增两个端点到 `src/routes/scans.js`：

#### `POST /api/scans/sessions/:id/recognize`
**功能**：按卡序切分答卷 + 身份绑定预览（不落库，等教师确认）

**请求体**：
```json
{
  "pages": [
    { "sheet_id": 123, "card_no_hint": 1, "student_no_hint": "2026001" },
    { "sheet_id": 124, "card_no_hint": 2 }
  ],
  "bind_mode": "order",      // order | barcode | manual
  "id_mode": "printed",      // printed | barcode | template
  "missing_policy": "block"  // block | mark_absent
}
```

**响应**：切分预览
```json
{
  "success": true,
  "preview": {
    "total_pages": 2,
    "total_attempts": 1,
    "expected_cards_per_attempt": 2,
    "bind_mode": "order",
    "block_publish": false,
    "attempts": [
      {
        "attempt_index": 0,
        "attempt_no": 1,
        "student_id": 5,
        "student_no": "2026001",
        "student_name": "张三",
        "card_count": 2,
        "missing_cards": [],
        "status": "complete",
        "cards": [
          { "sheet_id": 123, "card_no": 1, "page_index": 0 },
          { "sheet_id": 124, "card_no": 2, "page_index": 1 }
        ]
      }
    ],
    "summary": {
      "complete": 1,
      "incomplete": 0,
      "bound": 1,
      "unbound": 0
    }
  }
}
```

**算法**：
1. **认卡型**：为每页确定 `card_no`（优先用 hint，否则按卡序循环推断）
2. **切答卷**：遇 `first_card`（卡序中最小 card_no）开新 attempt，后续卡归入当前 attempt
3. **检查缺卡**：每个 attempt 应包含 expectedCardNos 中的所有卡，缺失则标记 `incomplete`
4. **绑身份**：
   - `order`：第 N 份 = 名单第 N 人（按 seat_no/student_no 排序）
   - `barcode`：从 student_no_hint 匹配名单
   - `manual`：不自动绑定，留待复核时处理
5. **缺卡兜底**：`missing_policy=block` 且有 incomplete attempt → `block_publish=true`

#### `POST /api/scans/sessions/:id/confirm-split`
**功能**：教师核对预览后确认，落库创建 exam_attempt 并更新 sheets

**请求体**：
```json
{
  "attempts": [
    {
      "attempt_index": 0,
      "student_id": 5,
      "missing_cards": [],
      "cards": [
        { "sheet_id": 123, "card_no": 1 },
        { "sheet_id": 124, "card_no": 2 }
      ]
    }
  ]
}
```

**行为**：
- 事务内为每个 attempt 创建 `exam_attempt` 记录（attempt_no 自增）
- 更新每个 sheet 的 `attempt_id`、`card_no`、`student_id`
- 写审计日志 `scan.confirm_split`

---

## 二、未完成工作（需后续实现）

### 2.1 P1.5 前端集成

**扫描答题卡页（`prototype/ysnp-ui.html` scr-scan）需增加**：
1. **认卡归人配置区**（当前已移除，需恢复）：
   - `id_mode` 下拉：卡面印卡号 / 条码二维码 / 版式匹配
   - `bind_mode` 下拉：顺序对名单 / 读卡面学号条码 / 手动绑定
   - `missing_policy` 下拉：阻断发布 / 标记缺考
2. **切分预览界面**：
   - 调用 `POST /api/scans/sessions/:id/recognize` 获取预览
   - 表格展示：答卷序号 / 学生 / 卡数 / 缺卡 / 状态
   - 教师可手动调整 student_id 或标记缺考
   - 「确认切分」按钮调用 `confirm-split`
3. **采集队列增强**：
   - 显示卡型标签 C1/C2（已有）
   - 显示归属答卷与学生（新增）
   - 缺卡标红提示

### 2.2 本地 OMR（本期不做）

文档承诺"选择题本地 OpenCV 涂卡识别不调模型"，实际目前选择题也走多模态。用户确认本期不做，继续走多模态。

### 2.3 Qoder Sites 部署（方案 C）

** hybrid 模式架构**：
- **本地**：完整开发环境（SQLite + 全部功能），用于日常开发与测试
- **Sites**：前端原型 + 只读 API 演示，给学校/领导展示

**Sites 部署步骤**（需调用 `sites-building` + `sites-hosting` Skill）：
1. 准备 Sites 项目结构（前端静态文件 + 后端 API）
2. 配置 PostgreSQL 数据库（Sites 不支持 SQLite 文件存储）
3. 设置环境变量（JWT_SECRET、LLM_ENCRYPTION_KEY、PG_*）
4. 部署前端原型（`prototype/ysnp-ui.html` + `image-preprocess.js`）
5. 部署后端 API（Express 服务）
6. 配置存储卷（图像文件持久化）
7. 测试端到端流程

**挑战**：
- Sites 是否支持 Node.js 后端长驻服务？（需评估）
- 图像处理（Canvas 预处理）在云端浏览器端执行，无需后端支持
- AI 出网审计需配置（网关记录 payload 哈希）
- 30 天图像清理任务需定时调度

### 2.4 P3 运维增强（后续阶段）

- SQLite → PostgreSQL 迁移脚本演练
- 30 天图像清理任务
- 出网审计日志完善
- 限流重试（多模态模型并发上限 2，超时 30s，指数退避 3 次）
- 模板版本化
- 移动端只读页
- 双驱动测试套件（SQLite + PG）
- Docker Compose 部署脚本

---

## 三、验证清单

### 3.1 高危 Bug 修复验证

- [ ] PG 模式启动服务，执行建卷→采集→识别→复核→发布全流程，事务正常提交/回滚
- [ ] PG 模式下 INSERT 返回正确 lastId（非 0）
- [ ] 用学校 A 的 token 尝试修改学校 B 的答题卡分数，返回 403
- [ ] 上传含 `../../` 的 original_key，返回错误或拒绝
- [ ] 未设置 SEED_ADMIN_PASSWORD 时启动，跳过种子创建并警告（不崩溃）
- [ ] 未设置 JWT_SECRET 或 LLM_ENCRYPTION_KEY 时启动，process.exit(1) 并打印错误

### 3.2 P1.5 认卡归人验证

- [ ] 创建扫描会话，设置 card_order=[{card_no:1},{card_no:2}]
- [ ] 上传 4 张图（2 份答卷，每份 2 卡），调用 recognize 获取预览
- [ ] 预览显示 2 个 attempt，每个 card_count=2，status=complete
- [ ] bind_mode=order 时，attempt 按名单顺序绑定 student_id
- [ ] 缺少卡 2 的 attempt 标记 incomplete，missing_cards=[2]
- [ ] missing_policy=block 时，block_publish=true
- [ ] 调用 confirm-split，DB 中创建 exam_attempt 记录，sheets.attempt_id 更新

### 3.3 Sites 部署验证（待实施）

- [ ] Sites 前端原型可访问，8 屏交互正常
- [ ] Sites 后端 API 可调用（登录、建卷、采集、复核、发布）
- [ ] PostgreSQL 数据持久化
- [ ] 图像文件存储卷可读写
- [ ] 环境变量配置正确（JWT_SECRET、LLM_ENCRYPTION_KEY、PG_*）

---

## 四、下一步行动

### 立即执行（本地开发）
1. 设置 `.env` 文件（复制 `.env.example`，填入实际值）
2. 启动服务验证高危 Bug 修复：`npm start`（SQLite）或 `DB_DRIVER=postgresql npm start`（PG）
3. 测试 P1.5 recognize/confirm-split 端点（用 Postman 或 curl）

### 短期（1-2 天）
4. 实现 P1.5 前端集成（扫描页认卡归人配置区 + 切分预览界面）
5. 端到端测试：建卷→采集→切分→识别→复核→发布

### 中期（3-5 天）
6. 评估 Qoder Sites 可行性（调用 `sites-building` Skill）
7. 准备 Sites 部署配置（PostgreSQL、环境变量、存储卷）
8. 部署前端原型到 Sites（只读演示模式）
9. 部署后端 API 到 Sites（如支持长驻服务）

### 长期（后续迭代）
10. P3 运维增强（迁移脚本、清理任务、审计、限流、测试套件）
11. 本地 OMR 实现（如需求变化）
12. 多卡复核 UI（卡切换、缺卡补扫）
13. 移动端只读页

---

## 五、关键决策记录

| 决策点 | 选择 | 理由 |
|--------|------|------|
| 迁移方案 | C（本地+Sites 混合） | 本地保留完整开发环境，Sites 只做演示，降低风险 |
| 数据库口径 | SQLite + PG（删 mysql2） | 文档/依赖/代码三方不一致，统一为已实现的两种驱动 |
| 本地 OMR | 本期不做 | 用户确认，选择题继续走多模态，简化实现 |
| P1.5 认卡归人 | 本期落地 | 用户确认，多卡场景核心功能，设计已完备 |
| JWT_SECRET | 强制环境变量 | 避免重启后全量 token 失效，安全 best practice |
| MASTER_KEY | 强制环境变量 + 支持 hex key | 避免弱派生，支持高性能场景 |
| 默认口令 | 移除硬编码，要求环境变量 | 安全合规，避免明文泄露 |

---

## 六、文件变更清单

### 修改文件（9 个）
- `src/db/pg-adapter.js` — 事务 txAdapter + INSERT RETURNING
- `src/db/sqlite-adapter.js` — 注释更新（接口一致性）
- `src/db/seed.js` — 移除硬编码口令，要求环境变量
- `src/middleware/auth.js` — JWT_SECRET 强制环境变量
- `src/services/image-store.js` — safeResolve 路径遍历防护
- `src/routes/settings.js` — MASTER_KEY 强制环境变量 + hex 支持
- `src/routes/sheets.js` — 三处跨校越权校验
- `src/routes/scans.js` — 路径遍历校验 + P1.5 两个新端点
- `package.json` — 删除 mysql2 依赖

### 新增文件（2 个）
- `.env.example` — 环境变量模板
- `MIGRATION-TO-QODER.md` — 本文档

### 未修改但需后续更新
- `prototype/ysnp-ui.html` — P1.5 前端集成（扫描页认卡归人配置 + 切分预览）
- `docs/backend-architecture.md` — 更新 P1.5 实现状态
- `docs/multi-card-design.md` — 更新 4.3 切卷算法为已实现

---

## 七、风险与注意事项

1. **PG 事务修复需全面测试**：13 处调用点已批量替换，但需验证每个事务场景（建卷、采集、识别、复核、发布）在 PG 模式下正常
2. **环境变量强制要求**：未设置 JWT_SECRET/LLM_ENCRYPTION_KEY 时服务无法启动，需在部署文档中明确说明
3. **P1.5 前端未实现**：后端端点已就绪，但扫描页 UI 需恢复认卡归人配置区并增加切分预览界面
4. **Sites 部署可行性待评估**：需确认 Sites 是否支持 Node.js 后端长驻服务、PostgreSQL 数据库、持久化存储卷
5. **图像预处理在浏览器端**：Canvas 透视矫正/CLAHE/倾斜检测均在前端执行，Sites 部署无需后端支持，但需确保 HTTPS（getUserMedia 要求）
6. **AI 出网审计**：多模态模型调用需记录 payload 哈希、模型名、token 数，当前未完善
7. **30 天图像清理**：定时任务未实现，需后续补充（cron 或队列调度）

---

## 八、参考文档

- `docs/backend-architecture.md` — 总体架构（v2，无本地 Umi-OCR，SQLite/MySQL 双驱动 → 已改为 SQLite/PG）
- `docs/wizard-flow-design.md` — 三步向导流程（v9.1）
- `docs/multi-card-design.md` — 多卡设计（v3，4.3 切卷算法为 P1.5 实现依据）
- `docs/grading-operation-manual.md` — 阅卷实操手册
- `.workbuddy/memory/2026-12-14.md` — 全项目代码质检报告（6 个高危 Bug 来源）
- `.workbuddy/memory/2026-12-13.md` — 端到端联调记录
- `.workbuddy/memory/2026-12-12.md` — UI 原型设计与架构分析

---

> 本文档由 Qoder Agent 自动生成，记录 YSNP 项目迁移到 Qoder 的实施过程与决策。
