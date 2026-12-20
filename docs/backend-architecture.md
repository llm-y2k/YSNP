# YSNP 阅卷助理（you shall not pass）后台架构分析

> 依据：`prototype/ysnp-ui.html`（UI 原型 v1，8 个界面）＋ 项目记忆库中的四份技术记录（项目规划、阅卷与登录鉴权实现、Umi-OCR 手写实测、Web OCR-LLM 架构）。
> 日期：2026-12-12（v2：移除本地 Umi-OCR；增加 MySQL 支持）
> 说明：当前工作区只有 UI 原型，没有后端源码。以下设计以历史记录中**已经部署跑通的 `jiaowutong` 实现（React + TypeScript / Node Express + SQLite）**为基线做增量演进；早期规划中的 Python/FastAPI 方案作为本地视觉计算的补充，而不替换现有业务后台。
> 本次变更假设：MySQL 是**新增支持**而非立即替换 SQLite——通过 `DB_DRIVER=sqlite|mysql` 在部署时切换，SQLite 仍作为开发/单机默认。如需直接切为 MySQL-only，可删除 SQLite 适配器与对应迁移目录。

---

## 0. 结论摘要

1. **业务后台不重写。** 登录鉴权（scrypt + JWT）、考卷 CRUD、成绩发布接口已在 Node/Express + SQLite 上验证通过，继续作为 BFF/业务 API。
2. **移除本地 Umi-OCR。** 不再部署 `umi-ocr` 容器，不再有 8080 端口、base64 OCR 调用和「串行 OCR」瓶颈。本机视觉计算只保留几何类工作：透视矫正、结构分析、锚点配准、OMR 涂卡识别。
3. **非 OMR 题统一走多模态模型。** 填空、简答、作文的答题区切图（脱敏后）直接送多模态模型，一次请求完成「转录 + 按 Rubric 判分 + 批注」；出网载荷从「纯文本」扩大为「脱敏题型区域图像 + Rubric」，UI 文案必须同步修改。
4. **数据库双驱动。** 增加 `DbAdapter` 抽象与 MySQL 8 实现（`mysql2/promise` 连接池）；SQLite 保留 `node:sqlite` 实现。迁移脚本双份、测试套件双跑；生产切 MySQL 后可支持多 Worker。
5. **LLM 调用收口到网关模块。** 教师级全局配置（Base URL / Model / 加密 API Key）只被网关读取；所有出网请求带 schema 校验、超时、重试、审计，可一键关闭。
6. **教师确认分是唯一权威数据。** AI 分、置信度、批注全部是草稿字段；任何改分都写审计日志；发布生成不可变快照。
7. **必须先定三件事**：① 脱敏题型图像是否允许出内网；② 判分模型选型与月度预算；③ 学生端是否在本期范围（详见第 12 节）。

---

## 1. 现状与约束

| 项 | 现状 / 约束 | 对架构的影响 |
|---|---|---|
| 已上线后台 | Node/Express + `node:sqlite`（`/app/data/jiaowutong.db`），`scryptSync` 凭据，JWT 存 `sessionStorage` | 沿用 Node 业务层；凭据初始化逻辑下沉到启动流程 |
| 已有接口 | `GET/POST /api/exams`、`POST /api/seed-exams`、`DELETE /api/exams/:id`、`POST /api/exams/:id/publish` | 在其上扩展，不改契约；发布返回结构保持兼容 |
| 部署环境 | InstaBox m1：4 vCPU / 8 GiB / 20 GiB `/data`，Docker 29，Debian 13，CPU 支持 AVX-512 | 不引进 GPU 依赖；Worker 1–2 实例；MySQL 需限制 buffer pool |
| 历史 OCR 结论 | Umi-OCR（PaddleOCR）对手写英文逐字转录错误率极高、横格线导致版面失效；印刷体/数字可用但并发差 | **本次决定彻底移除本地 OCR**，不再依赖其印刷体能力，所有语义识别交给多模态模型 |
| 判分原则 | 手写作文按 rubric 整体评价，不依赖逐字转录 | 多模态一次出分；手写 OCR 证据链不再存在 |
| 数据库现状 | 生产数据此前落在 SQLite 单文件；历史依赖中已有 `mysql2` 相关记录 | 用 `mysql2/promise` 接入 MySQL 8；抽象层隔离方言差异 |
| 原型交互 | 建卷/复核/模板圈选为桌面端专用；其余需兼容手机端 | 后端 API 与端无关；摄像头采集仅桌面浏览器，依赖 HTTPS/localhost |
| 数据规模 | 单场 38–50 份，300 DPI A4 原图约数 MB/张 | 文件系统存图，DB 只存路径与元数据；30 天清理任务必需 |

---

## 2. 总体架构

```mermaid
flowchart LR
  subgraph Browser[教师浏览器]
    UI[UI 原型 / React 前端]
  end
  subgraph Intranet[内网 Docker 网络]
    API[Node/Express<br/>业务 API + 网关]
    DB[数据库适配层<br/>SQLite 或 MySQL 8]
    WK[Python vision-worker<br/>矫正 / 配准 / OMR]
    FS[(/data/sheets<br/>原图与切图)]
  end
  subgraph Cloud[云端 / 可选私有模型]
    LLM[多模态 LLM<br/>转录 + Rubric 判分]
  end
  UI -->|JWT| API
  API --> DB
  API --> FS
  API -->|任务入队| WK
  WK --> FS
  WK -->|OMR 结果写回| DB
  API -->|脱敏题型区图像 + Rubric| LLM
```

### 服务职责

| 服务 | 技术 | 职责 | 不负责 |
|---|---|---|---|
| `web` | Node/Express + 静态资源 | 认证授权、exam/学生/题目/模板 CRUD、任务编排、复核改分、统计发布、导出、出网网关 | 图像处理、OCR |
| `vision-worker` | Python 3.11 + OpenCV + ONNX Runtime | 拉取任务、透视矫正、三层切图、锚点配准、OMR 涂卡识别、产出 crop 与配准置信度 | 业务权限、LLM 调用、文字识别 |
| `db-adapter` | `node:sqlite` / `mysql2/promise` | 统一查询、事务、批量插入、任务领取接口；按 `DB_DRIVER` 加载实现 | 业务规则 |
| `mysql` | mysql:8.0（可选） | `DB_DRIVER=mysql` 时承载全部结构化数据与队列表 | 存图（仍走 `/data/sheets`） |
| `llm-gateway` | `web` 内模块，可拆独立服务 | 组装 prompt/schema、批量送图、JSON 校验、重试熔断、成本与出网审计 | 决定最终分数 |

**队列方案随数据库切换：**
- SQLite：`UPDATE jobs SET status='running' WHERE id=(SELECT id FROM jobs WHERE status='queued' ORDER BY id LIMIT 1) RETURNING *`，配合 WAL + `busy_timeout=5000`，单 Worker。
- MySQL 8：事务内 `SELECT ... FOR UPDATE SKIP LOCKED LIMIT n` 批量领取，支持多 Worker；仍以 `(ref_id, type, stage)` 唯一键保证幂等。

---

## 3. 数据库设计（SQLite / MySQL 双驱动）

### 3.1 适配层约定

```
src/db/
  adapter.js          # 接口：query / execute / transaction / insertId / claimJobs
  sqlite-adapter.js   # node:sqlite, /data/db/jiaowutong.db, WAL
  mysql-adapter.js    # mysql2/promise 连接池, MySQL 8.0+
  migrations/
    sqlite/001_init.sql
    mysql/001_init.sql
  migrate.js          # 读取 schema_migrations，幂等执行
tools/migrate-sqlite-to-mysql.js
```

- 环境变量：`DB_DRIVER=sqlite|mysql`、`MYSQL_HOST`、`MYSQL_PORT=3306`、`MYSQL_USER`、`MYSQL_PASSWORD`、`MYSQL_DATABASE`、`MYSQL_SSL=false`。凭据只从环境/secret 注入，不写进代码或前端配置。
- 方言差异处理：主键统一用数值自增（SQLite `INTEGER PRIMARY KEY AUTOINCREMENT` / MySQL `BIGINT UNSIGNED AUTO_INCREMENT`）；JSON 字段统一由适配层 `JSON.stringify` 后存 SQLite `TEXT` / MySQL `JSON`；布尔用 `TINYINT(1)`；时间统一存 ISO8601 字符串，避免时区漂移。
- MySQL DDL 隐式提交：迁移脚本必须幂等（`CREATE TABLE IF NOT EXISTS`、可重复的 `ADD COLUMN` 保护），不在显式事务里跑 DDL。
- 迁移路径：`migrate-sqlite-to-mysql.js` 按表批量导出导入 → 校验行数与关键聚合 → 切换 `DB_DRIVER` 重启；过渡期不做双写，以只读窗口完成切换。
- 测试：同一套 repository 测试分别跑 SQLite 与 MySQL（CI 用 MySQL 容器），避免方言分叉。
- 历史记录中 `tsc --noEmit` 的 `mysql2` 模块解析告警需要在引入适配层时一并清理。

### 3.2 核心表

按 `school_id` 做多租户隔离，所有业务查询强制带该条件；同一学校的教师共享本校考试与答题卡模板（查询不按 `created_by` 收窄，`created_by` 仅用于展示创建人）。跨校操作仅限平台管理员（`teachers.is_platform_admin=1`）在后台「学校管理」中进行。

| 实体 | 关键字段 | 说明 |
|---|---|---|
| `schools` | `id, code(unique), name, status(active/disabled)` | 学校代码为登录租户标识；`status=disabled` 时该校师生无法登录，数据保留 |
| `teachers` | `id, school_id, employee_no, name, role(admin/teacher), is_platform_admin, status` | 工号 + 学校码唯一；`is_platform_admin=1` 为平台管理员，可跨校管理学校与他校教师 |
| `credentials` | `teacher_id, salt, password_hash, algorithm='scrypt'` | 启动种子逻辑不得覆盖已有凭据；MySQL 加唯一索引 |
| `refresh_tokens` | `hash, teacher_id, expires_at, revoked` | 「7 天保持登录」；access token 15–30 分钟 |
| `students` | `id, school_id, student_no, name, class_name` | 名单导入去重 |
| `exams` | `id, school_id, name, subject, grade_class, full_score, exam_date, status, ai_enabled, template_id, card_mode, card_count, created_by` | `status`: draft/collecting/grading/reviewing/published；`card_mode`: single/multi，`card_count` = 每生应交卡数（单卡=1）。多卡详见 `multi-card-design.md` |
| `exam_students` | `exam_id, student_id, seat_no` | 考试与学生多对多 |
| `questions` | `id, exam_id, order_no, part, q_no, q_type, answer, per_score, stem, rubric, channel` | **v6 起一行一题**，直接对应第 2 步表格一行（对齐 answers_template.xlsx 的 7 列）。`part` = Part（如 `Part 2`），`q_no` = 题号原样（`1`/`16`/`46`，局部与全局编号共存），`q_type`: choice/subjective；`answer` 选择题字母、主观题可空；`per_score` 单题分（可 0.5）；`stem` 题干、`rubric` 评分要点（均为可选文本）；`channel`: **omr / multimodal**（由 `q_type` 推导，已无 ocr）。v5 的 `sections` 与 `rubric_dimensions` 归组模型已取消 |
| `templates` | `id, school_id, name, sample_image_key, regions(json), anchors(json), version, created_by` | 归一化坐标 0.0–1.0；同校教师共享使用 |
| `exam_card_plan` | `id, exam_id, card_no, name, template_id, question_ids(json), expected_score, required, id_mode, bind_mode, missing_policy` | **多卡**：一张卡一行；由「扫描答题卡」页的采集会话生成/快照（**不在建卷向导中填写**）；题目分配到卡、互不重叠且恰好覆盖全部题；`Σ expected_score == exam.full_score`。`id_mode`=printed/barcode/template（认卡型）；`bind_mode`=order/barcode/manual（归人）；`missing_policy`=block/mark_absent；卡行顺序即扫描卡序，`card_no` 最小者为切卷触发卡 |
| `scan_sessions` | `id, exam_id, school_id, created_by, card_order(json), id_mode, bind_mode, missing_policy, status, created_at` | **采集会话**：扫描页选择考试项目后创建；当前保存本批次模板与卡序；`id_mode/bind_mode/missing_policy` 及"识别时快照到 `exam_card_plan`"为**后续实现**的字段与流程。支持同一考试分多次扫描 |
| `exam_attempt` | `id, exam_id, student_id(nullable), attempt_no, status, total_score, card_count, missing_cards(json), reviewed_at, published_at` | **多卡**：1 学生 × 1 场 = 1 条；`status`: incomplete/complete/reviewing/reviewed/published；学生成绩的权威聚合层 |
| `sheets` | `id, exam_id, attempt_id, card_no, template_id, student_id, original_key, rectified_key, status, registration_conf, low_confidence, published_at` | 一份物理答题卡 = 一个处理单元；`student_id` 从 attempt 冗余；`card_no` + `attempt_id` 定位同一学生的第几张卡 |
| `crops` | `id, sheet_id, section_id, image_key, box(json)` | 切图结果，可单独重跑 |
| `recognitions` | `id, crop_id, channel, raw(json), confidence, engine_version` | OMR 答案 / 多模态转录，`channel`: omr / multimodal |
| `score_items` | `id, sheet_id, section_id, dimension_id(nullable), ai_score, ai_confidence, final_score, updated_by, updated_at` | **核心表**：AI 与教师分并存 |
| `annotations` | `id, sheet_id, section_id, line_index 或 box, category, original, suggestion, source` | 逐句批注，支持点击定位 |
| `jobs` | `id, type, ref_id, payload(json), status, attempts, idempotency_key, error, created_at, finished_at` | 队列表；唯一键 `(ref_id, type, stage)` |
| `llm_settings` | `teacher_id, base_url, model, key_cipher, key_iv, key_tag, last_tested_at` | AES-256-GCM，主密钥来自环境变量 |
| `audit_logs` | `id, school_id, actor_id, action, entity, entity_id, before(json), after(json), created_at` | 改分、发布、配置变更必写 |
| `schema_migrations` | `version, applied_at` | 双方言迁移记录 |

**分数一致性约束（服务端强制，不信任前端）：** 第 2 步表格一行一题，`channel` 由 `q_type` 推导（choice→omr、subjective→multimodal），拒绝前端传值；`Σ per_score == exams.full_score`，不等则不能激活；题号映射以 `(part, q_no, order_no)` 为复合键，局部编号与全局编号可共存，题号本身不作全局唯一键。主观题的定档/采分点/维度 Rubric 在**复核阶段**由模型产出并记录到 `score_items` / `annotations`，建卷时不要求结构化子表（v6 简化）。判分时每题 `final_score <= per_score`。**多卡**：卡方案 `question_ids` 互不重叠且恰好覆盖全部题，`Σ expected_score == full_score`，单卡题分小计 `<= expected_score`；学生成绩 `exam_attempt.total_score = Σ 该 attempt 下所有 sheet 的 score_items`（派生，不冗余存储），统计人数按 attempt 而非 sheet。缺卡的 attempt 标 `incomplete` 并阻断发布，缺考按 0 分记入并审计。`published` 后 `score_items` 与快照只读，修订走版本号 + 重新发布。MySQL 用事务保证，SQLite 用短事务保证。详见 `multi-card-design.md`。

**采集归组流水线（多卡，顺序扫描；后续实现设计）：** 当前原型扫描页只做"选考试项目 → 选/添加答题卡模板形成卡序（C1→C2→…）→ 上传整摞图片或高拍仪连续扫描 → 采集队列显示页序与卡型"，认卡归人规则的配置区与代码已移除。以下为后续实现的完整设计：先设置认卡归人规则，再按卡面标识与卡序自动归组。教师按学生把卡叠成一摞、高拍仪连续进纸，文件名由设备生成、不含卡号。系统按卡方案三步自动归组：① **认卡型**（`id_mode`：卡面印卡号 → 条码二维码 → 版式匹配兜底）得到每张图的 `card_no`；② **切答卷**（遇 `first_card` 开新 attempt，后续卡按卡行顺序归入当前 attempt，`C1 C1` 等序列缺口自动判缺卡）；③ **绑身份**（`bind_mode`：顺序对名单 / 读卡面学号条码 / 手动绑定）。`/api/scans/sessions/:id/recognize` 返回切分预览（几份答卷、每份哪些卡）供教师核对确认后才触发判分；识别失败或序列错乱进待处理队列，不猜。卡面必须印可机器识别的卡型标识，否则只能退回人工逐张拍——这是印刷前提，非软件可绕过。详见 `multi-card-design.md` 4.3。

---

## 4. 判分流水线与状态机

```
uploaded → queued → rectifying → segmenting → multimodal_scoring
        → pending_review → reviewed → published
任意阶段失败 → failed_* / needs_manual → 教师圈选模板或人工录入 → pending_review
```

- `rectifying` / `segmenting` 阶段在本地完成几何矫正、模板配准、OMR 涂卡识别；**不产生 OCR 文本**。
- `multimodal_scoring` 阶段由 `web` 网关把同一份试卷的多个题型区切图**批量打包成一个请求**（带各自 rubric 与题号），一次返回所有题的转录、分数、批注与置信度，降低调用次数与成本；审计时按 `section_id` 拆分落库。
- **幂等：** 每阶段以 `(sheet_id, stage)` 为幂等键；重跑只覆盖该阶段产物，不重复扣费调模型。
- **限流：** 多模态模型并发上限建议 2，超时 30s，指数退避 3 次；MySQL 下即使 Worker 多于 1，也要在网关侧全局限流。
- **失败可见：** 切图失败、低配准置信度、OMR 涂卡模糊、模型超时/返回不合法 JSON，均给出明确错误码并落入「待处理」，不返回 500。
- **人工兜底：** 教师圈选模板 → 保存归一化区域 → 重新配准 → 重跑切图；单份试卷可拖拽微调，仅对该份生效。
- **进度：** `GET /api/exams/:id/progress` 返回 `sheetCount / rectifiedCount / gradedCount / pendingReviewCount / lowConfidenceCount`。

---

## 5. 分题型判分通道（移除 Umi-OCR 后）

| 题型 | 本地处理 | 模型请求 | 输出 |
|---|---|---|---|
| 选择题 | 透视矫正 → 题号区定位 → 涂黑识别（OpenCV 阈值 + 轮廓） | **不调用模型** | 每题答案 + 置信度，低置信标出 |
| 填空/词汇 | 矫正 → 答案区切图 → 脱敏 | 切图 + 答案键 + 允许答案变体规则 | 转录文本 + 每题分 + 置信度 |
| 阅读简答 | 矫正 → 答题区切图 → 脱敏 | 切图 + Rubric + 要点清单 | 转录 + 要点命中 + 分数 |
| 作文 | 矫正 → 作文区切图 → **脱敏**（裁掉姓名/学号/得分栏） | 切图 + 三维 Rubric + 满分约束 | 三维分、评语、逐句批注（行号或归一化框） |

硬性要求：
- 模型必须返回结构化 JSON：`{items:[{sectionId, transcript, scores:[{dimensionId, score}], annotations:[{line|box, category, original, suggestion}], confidence}], comment}`；服务端逐字段校验，维度分之和必须等于题满分。
- 印刷体/数字不再有本地 OCR 兜底；若模型不可用，整场进入「待处理」，由教师手工录入，不降级到已删除的 OCR。
- 出网图像一律先脱敏（裁掉身份区与得分栏），并在网关记录 payload 哈希；模型输出只作为草稿分。

---

## 6. API 概览

在既有 `/api/exams` 契约上扩展，统一走 JWT（`Authorization: Bearer`）与 `school_id` 作用域。

| 分组 | 端点 |
|---|---|
| 认证 | `POST /api/auth/login`、`POST /api/auth/refresh`、`POST /api/auth/logout`、`GET /api/auth/me` |
| 设置 | `GET/PUT /api/settings/llm`、`POST /api/settings/llm/test`、`GET/PUT /api/settings/preferences` |
| 阅卷工作 | `POST/GET /api/exams/drafts`、`GET /api/exams/:id/draft`、`PATCH /api/exams/:id/draft/basic`、`POST /api/exams/:id/activate`、`GET /api/exams/:id/progress` |
| 题目表格（第 2 步） | `PUT /api/exams/:id/draft/questions`（7 列一行一题，整表覆盖 + `updated_at` 乐观锁）、`GET .../draft/questions/template`（下载导入模板）。整块粘贴与 Excel 读取在浏览器端完成，服务端只收整表 PUT；v5 的 import/归组/两阶段端点已取消 |
| 学生名单（第 2 步可选） | `POST /api/exams/:id/draft/roster`（粘贴/Excel 导入，替换语义）、`DELETE .../draft/roster`（清空）、`GET /api/exams/:id/draft` 内嵌名单 |
| 模板 | `GET/POST /api/templates`、`GET/PUT /api/templates/:id`、`POST /api/templates/:id/auto-detect`、`PUT /api/templates/:id/regions` |
| 采集会话 / 卡序（扫描页） | `POST /api/scans/sessions`（选考试项目 + 卡模板与卡序）、`GET/PUT /api/scans/sessions/:id/card-plan`（卡数、模板、绑定；整表覆盖 + 乐观锁）。认卡/归人/缺卡规则及"识别时快照到 `exam_card_plan`"为后续实现。**建卷向导不再有 card-plan 接口**。多卡设计见 `multi-card-design.md` |
| 考生答卷 | `POST /api/exams/:id/attempts`（创建/按名单预生成）、`GET /api/exams/:id/attempts?filter=incomplete|reviewed`、`GET /api/attempts/:id/grading`、`POST /api/attempts/:id/mark-absent`（缺考记 0）、`POST /api/attempts/:id/rebind`（身份兜底/合并临时答卷） |
| 采集（扫描页） | `POST /api/scans/sessions/:id/pages`（multipart 批量上传 / 追加高拍仪图像）、`POST /api/scans/sessions/:id/recognize`（**后续实现**：按卡序切 attempt + card，返回切分预览供教师核对后确认）、`POST /api/exams/:id/sheets`（带 `attempt_id + card_no`；文件名 `学号_C1.jpg` 或卡面条码可自动解析）、`POST /api/sheets/:id/reprocess`、`GET /api/sheets/:id` |
| 复核 | `GET /api/exams/:id/sheets?filter=pending|low|reviewed`、`GET /api/sheets/:id/grading`、`PUT /api/sheets/:id/scores`、`POST /api/sheets/:id/adopt-ai`、`POST /api/sheets/:id/review` |
| 批注 | `POST /api/sheets/:id/annotations`、`PUT /api/annotations/:id`、`GET /api/sheets/:id/annotations` |
| 统计发布 | `GET /api/exams/:id/statistics`、`POST /api/exams/:id/publish`（保持现有返回体）、`GET /api/exams/:id/export.xlsx` |
| 任务/审计 | `GET /api/jobs/:id`、`GET /api/audit?entity=&entityId=` |
| 运维 | `GET /healthz`（DB 可读写，含驱动标识）、`GET /readyz`（模型配置可用） |

数据库驱动是**部署配置**而非教师设置，不暴露 `/api/settings/database`。所有写接口返回更新后的行；改分与发布写 `audit_logs`。统计口径：“采纳率 = final_score 等于 ai_score 的题项数 / 已复核题项数”，与原型 87% 对齐。**多卡**：人数与成绩统计按 `exam_attempt`（学生答卷）而非 sheet；`/progress` 增加 `expectedAttempts / completeAttempts / incompleteAttempts`（卡齐/缺卡人数）。

---

## 7. 模板与图像配准

1. 教师在样卷上画框，保存为 `regions = [{slot_key, slot_type, x, y, w, h}]`，坐标归一化到 0–1，槽位不直接存 `question_id` 以便模板复用；创建考试时按 `(part, 题号范围)` 映射到槽位（如 `P2_SA_1_7` 听力 1—7 题涂卡区、`P1_ESSAY` 作文区、`P4_TRANS` 翻译区），支持局部/全局题号混用；锚点单独存（姓名/学号）。
2. 新答题卡先用锚点做特征匹配（ORB/模板匹配）求单应性矩阵，再把模板区域映射到该图；记录 `registration_conf`。
3. `registration_conf` 低于阈值 → `needs_manual`，进入待处理列表，教师圈选或微调。
4. 单张微调写 `sheet_overrides`，不改全局模板；「一次圈选，全场复用」只对同版式试卷生效。
5. 模板版本化：修改模板不影响已发布考试，`exams.template_id` 指向具体版本。

---

## 8. 低置信、审计与发布

- `low_confidence = (model_confidence < 0.70) OR (registration_conf < 0.75) OR (|final_score - ai_score| >= 该大题满分的 20%) OR (模型返回不合法 JSON)`。阈值放设置里可调；已无 OCR 置信度这一项。
- 复核页展示 AI 建议分、教师确认分与差值；「采纳 AI 评分」是一次批量写 + 审计事件，不是隐藏的静默覆盖。
- 发布是事务：校验全部 `reviewed` → 计算统计 → 写 `published_at` + 快照版本 → 生成导出表。发布后成绩只读。
- 工作台 KPI、成绩分布、各大题得分率均从 `score_items` 聚合，不在前端硬编码。

---

## 9. 安全与隐私

| 风险 | 措施 |
|---|---|
| 凭据泄露 | 沿用 scrypt + 随机 16B salt；种子逻辑只在凭据缺失时创建；JWT 短期 + refresh token httpOnly cookie |
| API Key 泄露 | AES-256-GCM 加密落库，主密钥仅环境变量/secret 文件；界面掩码回显；不随导出数据带走 |
| 数据库凭据 | MySQL 账号最小权限（仅本库 CRUD）；密码从 secret 注入；远程连接强制 TLS；不写入仓库 |
| 越权 | 所有 SQL 带 `school_id`；教师只能看自己参与或本班考试；管理员可看全校 |
| 出网审计 | 网关记录请求时间、模型、token 数、payload 哈希、接收方与出网图像区域编号；支持「禁止出网」开关 |
| 原图扩散 | 原图与切图仅存内网 `/data/sheets`；按 `published_at + 30d` 清理；导出只含分数与批注文本 |
| 摄像头 | `getUserMedia` 需 HTTPS 或 localhost；桌面专用环节不强求移动端 |

**隐私口径必须修改（原冲突在移除 OCR 后更突出）：** 原型当前写的是「图像不出内网 · 仅文本与细则上云」。现在填空/简答/作文都要把**脱敏题型区图像**送出内网，原句已不成立。建议：
- **方案 A（推荐 MVP）**：UI 文案改为「仅脱敏答题区图像与细则上云，整张原图与姓名学号不出内网」；显式征得学校同意并记录出网审计。
- **方案 B**：内网部署私有多模态模型，真正实现图像不出内网；需重新评估 8 GiB / 4 vCPU 上的模型可行性与延迟，成本与工期上升。

---

## 10. 部署与容量

```yaml
services:
  web:            # Node/Express + 静态资源, 3000
  vision-worker:  # Python + OpenCV + ONNX, 无对外端口
  mysql:          # 仅 DB_DRIVER=mysql 时启动, mysql:8.0, 3306
  nginx:          # 反向代理 + HTTPS（摄像头必需）
volumes:
  - /data/db          # SQLite 文件（DB_DRIVER=sqlite 时）
  - /data/mysql       # MySQL 数据目录
  - /data/sheets      # 原图 / 切图 / 缩略图
  - /data/logs        # 结构化日志
environment:
  DB_DRIVER: mysql        # 或 sqlite
  MYSQL_HOST: mysql
  MYSQL_DATABASE: ysnp
  MYSQL_USER: ysnp_app
  MYSQL_PASSWORD: <secret>
```

- 资源限制（8 GiB 主机）：`web` ≤1 GiB、`vision-worker` ≤2 GiB、`mysql` ≤2 GiB（`innodb_buffer_pool_size=1G`），留余量给系统与图像缓存。
- `DB_DRIVER=mysql` 时 `web` 依赖 MySQL 健康（`mysqladmin ping`）；`DB_DRIVER=sqlite` 时不启动 mysql 服务。
- 健康检查：`/healthz` 返回驱动类型与连通性；`/readyz` 检查模型配置可用（**不再检查 OCR**）。
- 备份：MySQL 每日 `mysqldump` + 开启 binlog；SQLite 按日拷贝文件；原图按考试目录打包冷备。
- 监控：队列积压、各阶段失败率、平均单份耗时、多模态延迟与失败率、出网图像数量、DB 慢查询与连接池占用。

---

## 11. 实施路线

| 阶段 | 范围 | 验收标准 |
|---|---|---|
| P0 基线加固 | DB 适配层与双方言迁移、MySQL 容器、凭据种子下沉、健康检查、单测骨架；**删除 Umi-OCR 服务与调用代码** | 两种驱动下登录/考卷/发布接口均通过；容器内不再有 `umi-ocr` 服务与 8080 端口 |
| P1 最小判分闭环 | 三步向导 API、扫描答题卡 API（采集会话/卡序/上传）、模板区域 CRUD、图片上传、vision-worker 矫正切图、本地 OMR、LLM 网关批量出草稿分 | 1 份样卷走完 建卷→扫描页选项目与模板→采集切图→OMR+模型预评分→复核页展示；MySQL 模式下同样通过 |
| P1.5 认卡与归人（后续） | `id_mode/bind_mode/missing_policy` 配置、卡面标识识别、卡序切卷、身份绑定、缺卡兜底、切分结果人工核对 | 一摞多卡顺序扫描后自动切成 N 份学生答卷，缺卡阻断发布；见 `multi-card-design.md` 4.3 |
| P2 复核与发布 | 服务端分数校验、低置信筛选、审计日志、采纳/确认、统计、发布、导出 | 50 份模拟数据全流程通过；改分有审计；发布后只读 |
| P3 运维增强 | SQLite→MySQL 迁移脚本演练、30 天清理、出网审计、限流重试、模板版本、移动端只读页、单元与端到端测试 | 连续跑 3 场无人工干预失败；双驱动测试套件均绿 |

---

## 12. 待决问题与风险

| 优先级 | 问题 | 影响 | 建议 |
|---|---|---|---|
| P0 | 出网口径从「纯文本」变成「脱敏题型图像」 | 决定模型能否用公有云、学校是否同意 | 先按方案 A 做并改 UI 文案；出网审计留痕 |
| P0 | 判分模型选型与预算 | 图像 token 成本显著高于纯文本 | Qwen-VL 先跑通，GPT-4o 对照；按份设上限；同卷多题批量请求 |
| P0 | MySQL 切换窗口 | 历史数据在 SQLite，切换期间不可写 | 只读窗口 + 迁移脚本 + 行数校验；保留回滚到 SQLite 的 env 能力 |
| P1 | 双方言行为分叉 | 同一 repository 在两种 DB 上表现不同 | 接口收敛、类型统一、同一测试套件双跑；CI 启 MySQL 容器 |
| P1 | 无本地 OCR 兜底 | 模型不可用时填空/简答无法自动出分 | 「待处理」+ 教师手工录入；网关熔断与重试；不保留已删除的 OCR 链路 |
| P1 | 8 GiB 内存下 MySQL 与 Worker 争用 | 图像处理与 InnoDB 缓存抢内存 | 限制 buffer pool 1G、Worker 2G；必要时错峰处理 |
| P1 | 模板配准失败率 | 歪斜/褶皱试卷无法自动套框 | 教师圈选兜底与单卷微调为一等公民 |
| P2 | 复评与重发布 | 发布后改分的合规路径 | 版本化 `score_items`，保留历史，不原地覆盖 |

---

## 附：与 UI 原型的对应关系

| 原型界面 | 后台支撑 |
|---|---|
| 登录 | `/api/auth/login` + `credentials` + `school_id/employee_no` 定位（SQLite 或 MySQL） |
| 工作台 KPI | `/api/exams` + `/api/exams/:id/progress` 聚合 |
| 新建阅卷三步向导 | 草稿模式逐步 PATCH + `POST /api/exams/:id/activate` 原子激活；学生名单在第 2 步可选录入；**第 2 步（v6）是一张扁平在线表格**：7 列（Part / 题号 / 题型 / 答案 / 单题分 / 题干可选 / 评分要点可选），一行一题，对齐 answers_template.xlsx；教师直接整块 `Ctrl+V` 粘贴答案与评分（所见即所得，无预览/确认），可选"从 Excel 导入"（浏览器端解析），并提供"下载导入模板"；选择题→OMR、主观题→多模态 rubric，channel 由题型推导；`Σ单题分 == 满分` 才可进入步骤 3（确认）。**原第 3 步模板/卡方案已移除**。取消 v5 的归组/评分单元/两阶段预览/评分结构子表 |
| 扫描答题卡（侧栏平级菜单） | 当前三区：选考试项目 → 选/添加卡模板形成卡序（默认一张卡行，无单/双/三卡预设）→ 上传或高拍仪扫描；`POST /api/scans/sessions` 创建采集会话、`POST .../pages` 批量上传，采集队列显示页序与卡型。**认卡型、切卷、归人、缺卡兜底及 `recognize` 接口后续实现**，相关配置区与代码已从原型移除；多卡规则见 `multi-card-design.md` |
| 阅卷复核 | `/api/sheets/:id/grading` 返回 AI 分 + 教师分 + 批注 + 置信度；`PUT scores` 与 `POST review` |
| 模板圈选 | `/api/templates` 归一化区域 CRUD + 配准任务 |
| 成绩发布 | `/api/exams/:id/statistics` + `POST publish` + 导出 |
| 个人设置 | `/api/settings/llm` 加密存取 + 连通性测试 + 偏好开关 |
| 侧栏隐私文案 | **需改**：原「仅文本与细则上云」在新架构下不准确，应改为「仅脱敏答题区图像与细则上云」 |
| 设计规范 | 无后台依赖；语义色与层级由前端固定 |
