# YSNP 阅卷助理 — 项目详细总结（含使用说明书）

> **项目代号：YSNP（you shall not pass）**。三条设计红线：
> 1. 在教师亲自复核确认之前，AI 的分数不许直接成为成绩；
> 2. 成绩必须可复现（建卷时快照模型配置、发布后只读并版本化）；
> 3. 答题卡原图不出内网，只有脱敏后的答题区切图上云。
>
> 定位：面向一线教师的答题卡阅卷系统，覆盖「建卷 → 扫描采集 → AI 预评分 → 教师复核 → 统计发布」完整闭环。
> 总结日期：2026-12-29 · 对应提交：`0433e7b`（main 分支）· 仓库：`E:\Dev\YSNP`

---

## 一、项目缘起与开发方式

### 1.1 这是一个"没有一句人写代码"的项目

作者是完全不懂编程的一线教育工作者。全部实现——后端 API、双数据库迁移、图像预处理算法、AI 判分链路、Docker 打包、安全加固——都由 AI 编程助手（Qoder）对话式生成。作者负责的是：提出需求、描述真实教学场景的痛点、验收功能、挑毛病。

### 1.2 要解决的痛点

- 客观题涂卡判分是纯粹的重复劳动；
- 主观题（英语作文等）粗筛耗时，且很难给每个学生逐处标注错误；
- 直接让 AI 出分不可信——所以系统把"教师确认分"设为唯一权威，AI 分永远是草稿，任何路径都无法跳过复核直接生效。

### 1.3 前身与迁移

项目并非从零起步。2026-12-12 至 12-14，作者在另一套工具环境下完成了 UI 原型设计、架构分析、端到端联调与全项目代码质检（记忆文件 `.workbuddy/memory/2026-12-1{2,3,4}.md`，现已不在仓库内）。2026-12-15 迁移到 Qoder，第一批工作就是修掉质检发现的 6 个高危缺陷（详见 `MIGRATION-TO-QODER.md`）：

| # | 缺陷 | 修复 |
|---|---|---|
| 1 | PostgreSQL 事务内 client 不一致 | `pg-adapter.transaction` 建 txAdapter，所有查询绑同一 client，支持 SAVEPOINT 嵌套 |
| 2 | PG INSERT 无 RETURNING 导致 lastId=0 | execute/run 自动检测 INSERT 并追加 `RETURNING id` |
| 3 | 跨校越权改分 | `sheets.js` 改分/采纳/复核三处补 `school_id` 比对，返回 403 |
| 4 | 图片存储路径遍历 | `image-store.safeResolve()` 拒绝 `..`、绝对路径、空字节，resolve 后校验仍在 DATA_ROOT 内 |
| 5 | 硬编码默认口令 | 移除 `'ysnp@2026'`，改由 `SEED_ADMIN_PASSWORD` 决定，且不打印口令 |
| 6 | 加密主密钥弱派生 | 强制 `LLM_ENCRYPTION_KEY` 环境变量，缺失即 `process.exit(1)` |

同期决策：删除未使用的 `mysql2`，数据库口径统一为 SQLite + PostgreSQL；本地 OpenCV OMR 本期不做（选择题继续走多模态模型）。

Git 仓库首次入库是 **2026-12-20 12:31**（Initial commit，52 文件 / 16506 行）——此前所有工作都没有进版本库。

---

## 二、完整时间线（从开始到结束）

| 阶段 | 日期 | 主要产出 |
|---|---|---|
| **0 设计与原型** | 12-12 ~ 12-14 | UI 原型 8 屏、`backend-architecture.md`（v2）、`wizard-flow-design.md`（v9.1 三步向导）、`multi-card-design.md`（v3 多卡设计）、`grading-operation-manual.md`（阅卷实操手册）、端到端联调、全项目代码质检 |
| **1 迁移与加固** | 12-15 | 迁入 Qoder，修 6 个高危 bug；强制 `JWT_SECRET` / `LLM_ENCRYPTION_KEY`；13 处事务调用点改为注入 tx；删 mysql2；新增 `.env.example` |
| **2 治理与判分链路** | 12-16 ~ 12-19 | 学校管理迁移 `003_school_mgmt`（schools.status、teachers.status/is_platform_admin、模板 created_by）；平台管理员跨校边界与 `requirePlatformAdmin`；同校共享口径修正；越权改分/重绑二次封堵；主观题 AI 评分 + 复核页红线标注首版；导出汇总表含每题得分；考卷编辑边界放宽（仅 published 只读）+ 题目主键按 (part,q_no) 复用；前端删除明文演示账号 |
| **3 打包与部署** | 12-20 | 首启引导 `/setup`（`setup.js` + `setup-ui.html`，闸门由库内是否存在平台管理员判定，支持 `SETUP_TOKEN` 防抢注）；Dockerfile 两阶段构建、非 root、HEALTHCHECK；仓库清理；README（功能、纯 AI 生成说明、部署指南）；8 张真机截图（学生信息马赛克）；部署到 InstaBox m1 云主机并端到端核验；git 首次入库 |
| **4 术语统一与根因排查** | 12-21 ~ 12-22 | 教师端命名统一：阅卷工作→**考试场次**、考卷阅卷→**教师复核**（覆盖侧栏、面包屑、标题、toast；代码内部标识与接口路径未改）；顶部工具栏单行化、处理队列改小方框网格（悬停显示学生信息切片）、移除完成弹窗；查明多卡归并链路"后端已实现但前端从未调用"的根因，确认实际按"一卡一人"建答卷 |
| **5 图像预处理攻坚** | 12-24 ~ 12-26 | 预处理链整体移植 **OSS-DocumentScanner** 算法：`cleanColorCanvas`（网格估背景→逐像素除背景→前景保护→墨色一致性重涂）取代旧提白成为默认清纸；可选四角检测器 `detectQuadOssds`；vendored OpenCV.js（13 MB，`prototype/vendor/opencv/`）入库，禁用 CDN；新增独立调参台 `ysnp-tuner.html`（实时对比、参数存 localStorage）；高拍仪真机连拍验证；识别链路一度切到本机 8118 的 PaddleOCR-VL 并端到端判分；DeepSeek OCR / 文档解析接口实验 |
| **6 采集端定档** | 12-27 | 高拍仪改走浏览器 `ImageCapture` **拍照模式**（实测可取 3264×2448 原生档，设备直出 PNG 无损）；修复纸缘裁切富余与配准白边；预处理脚本加版本号参数防浏览器缓存旧模块 |
| **7 AI 链路收口** | 12-28 | **取消全部模拟兜底**：识别只剩一条路径，学生信息切片 + 答题切图一次性提交判分模型直出结构化 JSON；判分默认对接 **DeepSeek 官方**（`https://api.deepseek.com` / `deepseek-flash`，附加 `thinking:{type:'disabled'}` + `response_format:{type:'json_object'}`）；连通性测试从"写死成功"改为真实小请求测延迟；复核错误红线改为**行号 + 墨迹行带对位**（模型词框不可信），错误报告扩展为拼写 + 语法两类；新增 `GET /api/statistics/dashboard` 聚合接口，工作台 KPI/考试场次/待处理全部换成真实数据；复核页支持**删卡**与**学号改绑**；登录支持回车提交与忘记密码提示；OCR 设置与整卡留档迁移补齐 PG 方言 |
| **8 现状** | 12-29 | 本机 SQLite 模式常驻运行（3000 端口），m1 云主机容器化运行；本文档全面重写 |

---

## 三、技术栈与代码规模

| 层 | 选型 | 说明 |
|---|---|---|
| 后端 | Node.js ≥ 20（镜像基线 Node 24）+ Express 5 | **运行时依赖只有 2 个**：`express`、`pg`。无 ORM、无框架、无 dotenv（`.env` 由 `start-local.ps1` 或编排工具注入进程） |
| 数据库 | SQLite（默认）/ PostgreSQL 双驱动 | `DB_DRIVER` 切换；启动时自动执行幂等迁移，版本登记在 `schema_migrations` |
| 鉴权 | 自实现 JWT | scrypt 密码哈希（N=16384, r=8, p=1, 16 字节随机盐）+ refresh token，支持 7 天保持登录 |
| 前端 | 原生 HTML/JS 单文件原型 | 零构建、零 CDN；SheetJS（881 KB）与 OpenCV.js（13 MB）本地化到 `prototype/vendor/`，可完全离线内网运行 |
| 图像处理 | 浏览器 Canvas 2D 自研链 + vendored OpenCV.js | `image-preprocess.js` 2962 行；OpenCV 提供 `adaptiveThreshold`/`boxFilter`/轮廓与多边形逼近，CLAHE 与 LSD 因该 build 缺失而保留 JS 实现 |
| AI | 视觉大模型（默认 DeepSeek 官方 `deepseek-flash`） | 教师在个人设置自助配置 Base URL / Model / API Key；任何 OpenAI 兼容端点均可 |
| 部署 | Docker 两阶段构建、非 root（uid 1000） | 已实际部署到 InstaBox m1 云主机（公网仅经端口映射可达） |

代码规模（不含 vendored 库与 node_modules）：

| 区域 | 行数 |
|---|---|
| 后端 `src/**/*.js` | 5,278 |
| 数据库迁移 SQL（sqlite + postgresql 各 6 版） | 598 |
| 前端 `prototype/*`（4 个页面 + 预处理模块） | 9,163 |
| 诊断脚本 `tools/*.js` | 1,262 |
| **合计** | **约 16,300 行** |

---

## 四、目录结构

```
├── server.js                # 后端主入口：适配器 → 迁移 → 种子 → 静态 → 引导 → 鉴权 → 路由
├── package.json             # ysnp v1.0.0，依赖 express + pg
├── src/
│   ├── db/
│   │   ├── adapter.js       # 驱动选择工厂
│   │   ├── sqlite-adapter.js / pg-adapter.js
│   │   ├── migrate.js       # 幂等迁移执行器（按方言读 migrations/<dialect>/*.sql）
│   │   ├── seed.js          # 按 SEED_ADMIN_PASSWORD 决定是否落演示数据
│   │   └── migrations/{sqlite,postgresql}/001_init … 006_sheet_raw_crop.sql
│   ├── middleware/auth.js   # JWT 签发/校验，缺 JWT_SECRET 即拒绝启动
│   ├── routes/              # 11 组 REST API
│   │   ├── auth.js  exams.js  scans.js  attempts.js  sheets.js
│   │   ├── statistics.js  settings.js  audit.js  templates.js
│   │   └── admin.js  setup.js
│   ├── services/
│   │   ├── ai-vision.js     # 唯一识别判分路径（无模拟兜底）
│   │   ├── deepseek-ocr.js  # DeepSeek Tools OCR 客户端，现仅用于连通性探测
│   │   └── image-store.js   # dataURL ↔ 磁盘，含路径遍历防护
│   └── utils/tsv-parser.js
├── prototype/
│   ├── ysnp-ui.html         # 教师端单页应用（4965 行，9 个屏）
│   ├── admin-ui.html        # 平台管理员后台
│   ├── setup-ui.html        # 首启引导页
│   ├── ysnp-tuner.html      # 图像预处理离线调参台
│   ├── image-preprocess.js  # 预处理链（2962 行，window.YsnpImagePreprocess）
│   └── vendor/              # xlsx.full.min.js、opencv/opencv.js
├── docs/                    # 本文档 + 架构/手册/设计文档 + 题目录入模板 + 8 张截图
├── tools/                   # 诊断与实验脚本（不进镜像）
├── data/                    # 运行时状态：ysnp.db(+wal/shm) 与 uploads/（gitignore）
├── Dockerfile / .dockerignore / .env.example / start-local.ps1
└── MIGRATION-TO-QODER.md    # 迁移期实施记录与决策
```

---

## 五、后端架构

### 5.1 启动序列（`server.js`）

1. `express.json({limit:'50mb'})`（切图 dataURL 体积大）；
2. `createAdapter()` 按 `DB_DRIVER` 选驱动；
3. `migrate(adapter)` 幂等执行迁移（**迁移先于种子**，保证权限列已存在）；
4. `seedCredentials(adapter)`（仅当 `SEED_ADMIN_PASSWORD` 非空）；
5. 静态挂载 `prototype/` 与 `/docs`；
6. `/setup` 与 `/api/setup` **挂在鉴权中间件之前**（此阶段无人可登录）；
7. `/healthz`（含驱动标识 + `SELECT 1` 读探测）、`/readyz`、`/api/version`（读 package.json，供前端底栏展示）；
8. 鉴权中间件：放行登录、健康检查、版本、GET 静态页；其余要求 `Bearer`，解出 `teacherId / schoolId / teacherRole / teacherName / platformAdmin` 注入请求上下文；
9. 挂载 10 组业务路由；`/` → 教师端，`/admin` → 后台（页面公开可达，数据接口由守卫拦截，非 admin 由前端渲染 403）。

### 5.2 双驱动适配层

统一接口：`query / one / execute / transaction / insertId / claimJobs`。方言约定：

- 主键数值自增：SQLite `AUTOINCREMENT`，PG 由适配层自动追加 `RETURNING id`；
- JSON 字段：适配层 stringify 后存 TEXT（SQLite）/ JSONB（PG）；
- 时间统一 ISO8601 字符串，跨方言用字符串区间比较（如 `reviewed_at` 近 7 天统计）；
- 事务必须写成 `adapter.transaction(async (tx) => { const adapter = tx; … })`，PG 下才能保证同一 client。

### 5.3 多租户与权限

- **学校级隔离**：适配层**不会**自动按学校过滤，因此每个按 ID 读写的接口都必须取出记录后显式比对 `record.school_id === req.schoolId`，不一致即 403。子记录同样要管：只校验父记录（答题卡）属于本校、却用裸主键更新 `score_items` 或改写 `exam_attempt.student_id`，仍可被他校 ID 穿透——正确写法是先按父 ID 列出合法子记录集合、校验传入 ID 在集合内，再在 UPDATE 的 WHERE 里带上父 ID 约束，同时校验分数边界（不越单题满分、不为负）。12-18 已按此封堵改分与重绑两处越权（实测 200 → 403）。
- **同校共享**：考试、模板等业务查询只按 `school_id` 过滤，不按 `created_by` 收窄（`created_by` 仅用于展示创建人）。写成 `school_id OR created_by` 任一匹配即放行会放宽隔离，该写法已修正。
- **平台管理员**：`teachers.is_platform_admin=1` 且 `role='admin'`，登录时写入 JWT 的 `platformAdmin`；`/api/admin/schools*` 由 `requirePlatformAdmin` 守卫，并以数据库实时值复核（撤销标记立即生效，不等 token 过期）。校级管理员只能管本校。
- **学校不提供删除**（cascade 会连带师生与考试），只支持停用；`schools.status='disabled'` 时该校师生登录被拒。

### 5.4 API 概览（11 组）

| 组 | 代表端点 |
|---|---|
| `auth` | `POST /login`、`GET /me` |
| `exams` | `GET/POST /drafts`、`GET/PATCH /:id/draft/basic`、`PUT /:id/draft/questions`、`GET /:id/draft/questions/template`、`POST/DELETE /:id/draft/roster`、`POST /:id/draft/validate`、`POST /:id/activate`、`GET /`、`GET/DELETE /:id` |
| `scans` | `POST /sessions`、`GET /sessions/:id`、`POST /sessions/:id/pages`、`POST /sessions/:id/sheets`、`POST /sheets/:sheetId/recognize`、`POST /sessions/:id/recognize`、`POST /sessions/:id/confirm-split` |
| `attempts` | `GET/POST /exam/:examId`、`GET /:attemptId/grading`、`POST /:attemptId/mark-absent`、`POST /:attemptId/rebind` |
| `sheets` | `GET /review-list`、`GET /exam/:examId`、`GET /:sheetId/grading`、`PUT /:sheetId/scores`、`POST /:sheetId/adopt-ai`、`POST/GET /:sheetId/review`、`PUT /:sheetId/student`（学号改绑）、`DELETE /:sheetId`（删卡） |
| `statistics` | `GET /exam/:examId`、`GET /dashboard`、`POST /exam/:examId/publish`、`GET /exam/:examId/export.xlsx` |
| `settings` | `GET/PUT /llm`、`POST /llm/test`、`GET/PUT /ocr`、`POST /ocr/test` |
| `audit` | `GET /` |
| `templates` | `GET /`、`POST /`、`GET/PUT/DELETE /:id` |
| `admin` | `GET/POST /schools`、`PATCH /schools/:id`、`POST /schools/:id/admins`、`GET /overview`、`GET/POST /teachers`、`PATCH /teachers/:id`、`POST /teachers/:id/reset-password`、`POST /teachers/:id/revoke-sessions`、`GET /audit`、`GET /audit/export.csv` |
| `setup` | `GET /status`、`POST /bootstrap` |

### 5.5 数据库（22 张表，6 版迁移）

- **治理**：`schools`（active/disabled）、`teachers`（role、status、is_platform_admin、last_login_at）、`credentials`（scrypt）、`refresh_tokens`、`audit_logs`；
- **考试**：`exams`（状态机 draft→collecting→grading→reviewing→published，含 card_mode/card_count）、`exam_students`、`questions`（一行一题）、`students`；
- **模板与采集**：`templates`（归一化区域 0–1、同校共享、版本化、created_by）、`exam_card_plan`（多卡方案，**死表**）、`scan_sessions`；
- **答卷与判分**：`exam_attempt`（1 学生 × 1 场 = 1 条，成绩权威聚合层）、`sheets`（一份物理卡 = 一个处理单元，含 registration_conf / low_confidence / full_key / raw_key / crop_key）、`crops`、`recognitions`、`score_items`（`ai_score` 草稿与 `final_score` 权威并存）、`annotations`；
- **运维**：`jobs`（幂等队列）、`llm_settings`（AES-256-GCM 密文）、`ocr_settings`、`schema_migrations`。

---

## 六、核心链路详解

### 6.1 建卷向导（三步，`scr-wizard`）

1. **基本信息**：考试名称、科目、班级、满分、日期。科目清单仅前端定义，后端无白名单。
2. **题目与评分细则 + 名单**：v6 起"一行一题"的扁平在线表格（Part / 题号 / 题型 / 答案 / 单题分 / 题干 / 评分要点），支持整块 Ctrl+V 粘贴与 Excel/TSV 导入（浏览器端 SheetJS 解析，注意 SheetJS 需按 UTF-8 文本读，否则中文静默乱码）。校验 `Σ 单题分 == 满分` 才可进入下一步；题型自动推导判分通道（choice → OMR、subjective → 多模态），不接受手工指定。
3. **确认创建**：服务端重算汇总后激活，`draft → collecting`，直接跳「扫描答题卡」。

编辑边界：只有 `status='published'` 的考卷不可修改，`collecting` 等已激活考卷仍允许继续编辑。重建题目列表必须按 `(part, q_no)` 匹配复用原题目 ID，不能删除重插——`crops` 与 `score_items` 都通过 `section_id` 关联 `questions` 主键，主键变动会让已采集的切图与评分项悬空。

**答题卡模板不在建卷时选**，它移到扫描页，考后面对实物卡再选，避免考前做无效决策。

### 6.2 答题卡模板编辑器（`scr-tpl`）

在样张底图上拖框划区，区域存归一化矩形 `{type, part, qno, x, y, w, h}`，`type ∈ student | choice | subjective`。**一条模板记录 = 一页**：只有一个 `sample_image_key` 与一个扁平 `regions` 数组，模板层没有页序号、页集合或"每套几张卡"的结构。模板同校共享、整体读取整体保存。

### 6.3 扫描采集（`scr-scan`）

- **两种输入**：批量上传图片，或高拍仪 `getUserMedia` 采集；
- **设备与档位**：本机实测设备为 E1690 高拍仪（USB `VID_0C45&PID_2106`，以通用 UVC 摄像头暴露）。原生档位从高到低：3264×2448、2592×1944、2048×1536、1920×1080、1600×1200，**最高档只在拍照模式可用**。页面档位：最大档 / 300 DPI·A4（约 2592×1944）/ 2048×1536 / 1920×1080 / 1600×1200。这类 UVC 设备本身没有 DPI 概念——3264 像素铺满 A4 长边约合 279 dpi，真 300 dpi 需 3508 像素而设备不提供，因此策略是**按原生像素采集、只在导出元数据标注 dpi，不做插值放大**；
- **拍照模式**：12-27 起改走浏览器 `ImageCapture`，实测能取 3264×2448 原生档，设备直出 **PNG 无损**（单张约 4.4 MB），对手写字迹清晰度最优、存储占用最大；
- **取景辅助**：实时纸缘叠加层每 420 ms 自动检测四边形（`detectQuadAuto` + `snapQuadEdges`），叠加层 `pointer-events:none`，**没有手动点四角的 UI**（`method:'manual'` 只表示"调用方已提供 quad"）；
- **连拍**：连续拍摄节奏 2/3/5 秒可选，单次连拍上限 40 张；
- **处理队列**：小方框网格，悬停显示学生信息切片；阶段标签 `图像增强 → 透视矫正 → 模板切割 → AI 识别 → 对比判分`；
- **失败重试**：失败方框悬停出现 ↻，切图已入库则只重跑识别请求（接口幂等覆盖旧结果），未落库则整条预处理重跑；重试只对失败行开放，避免覆盖教师已人工修正的评分；
- **单套归并模式**：扫描页提供「批量扫描 / 单套归并」与 1–4 页/套、主卡/副卡角色选项，但这些只用于队列方框显示，**从不落库**（见 §九已知边界）；
- **A3 双页拆分**：调试面板里有 `dSplit` 开关与 a3l/a3p 幅面选项，但正式队列的 `tuneQueueOpts()` 会剥掉 `split`/`aspect`，即**双页拆分只在调试预览生效**。

### 6.4 图像预处理链（`prototype/image-preprocess.js`，零后端依赖）

入口 `prepare(dataUrl, opts)` → `window.YsnpImagePreprocess`（VERSION `20261227f`）。链序：

1. **降采样**：`scaleCanvas(original, opts.maxSide || CONFIG.sourceMaxSide=2400)`。高拍仪拍照源传原生档时 `maxSide=3400` 直通不降采样；
2. **四角检测**：取景 quad 复用必须带 `quadSize` 换算像素空间。自动路径 `detectQuadAuto` → `detectQuadOssds`（移植 DocumentDetector，依赖 vendored OpenCV.js）/ `detectQuadByDocScan` / 纯 JS `detectPaperQuad`。默认走更稳的 **contour + refine 两级**：700px 粗检测（`detectQuadByContours` ‖ `detectQuadByHough`）→ 映射回全分辨率 → bbox 外扩 `refineMargin=0.12` → 裁 ROI → 1600px 重检测 → 仅当 `maxDev ≤ bw*bh*refineMaxDev(0.28)` 才采纳（method 后缀 `+refine`）。**面积比护栏** `validateQuad`：`area < w*h*0.55` 或 `> 0.98` 一律拒绝（防止把卷内作答框当纸面），此下限不可回退。随后 `snapQuadEdges` 沿纸缘法线剖面**由外向内**吸附亮边（面积安全阀 0.45–1.25×）；
3. **方向归一** `orientQuadScore`：0/90/180/270 四轮模板边缘 IoU，采纳需 `score ≥ 0.25` 且非 0° 轮高出 0° 至少 `0.06`（同版式不同题的模板四轮会全落在 0.12~0.17 噪声带，阈值过松会误倒 180°）；
4. **透视拉正** `warpPerspective`（分块让出必须用 `MessageChannel`，不能用 `setTimeout`）；拉正后可选 `keepCrop` 输出未清纸未配准的纸缘裁切图作留档；
5. **纸面复裁** `trimToPaper`（仅拉正成功时替代 `trimBlackBorder`）：从四边向内按行/列亮像素占比 ≥ 0.5 扫描，单边上限 15%；带区均灰 < 纸面中位 × 0.55 或均彩色偏差 > 18 才认定桌面，否则视为纸面自身阴影留白不裁；
6. **（可选）双页拆分** `splitSpreadPages`：400px 投影，中缝暗带 → 列墨迹最长空白 gap → 50% center 兜底，**必须吃清纸前的拉正图**；
7. **清纸** `cleanStage`：默认 `cleanColorCanvas`（12-24 起逐行移植 OSS-DocumentScanner 的 `CleanColorTransform.cpp`：网格估背景 → 逐像素除背景 → 前景保护 → 墨色一致性重涂），旧 `whitenCanvas` / `removeShadow` / CLAHE 增强退出主链但仍导出；
8. **模板边缘配准** `registerToTemplate`：对模板与当前图各取**边缘结构特征**（`edgeMaskOf` + `drawPose`，非内容像素）→ 膨胀 → 半分辨率粗搜 + 全分辨率 `shiftedIoU` 平移搜索 → 旋转（−2…+2°，0.5 步长）/ 缩放（±0.04）候选只在半分辨率比较、且需比纯平移高出 `regRefineGain=0.015` 才采纳 → `score ≥ regMinScore=0.22` 才 `applyRegistration`。用于消除切图残余平移；
9. **增强** `tailOf` → `enhanceCanvas`：灰度 → CLAHE（JS 实现，8×8 tiles，clip 2.0）或直方图自动色阶 → 3×3 轻锐化 → 色阶（仅显示）→ JPEG 0.92；
10. **二值化** `binarizeCanvas`：吃**增强前**的灰度（CLAHE/锐化增益绝不进阈值链），方法 `sauvola`（默认，抗光照不均）/ `bradley`（更快）/ `otsu`（全局回退）/ `adaptive`（OpenCV，无 CV 时退回 sauvola）；半径 = `min(w,h)*0.018`，clamp 8–40；OpenCV `boxFilter` 快路径 + JS 滑动积分回退；后接 `despeckle`。二值图仅用于客观题切图与复核展示。

**切图与学生信息旋转在 UI 层**：`scCutByTemplate` 按模板归一化 `regions` 切割，同 `part|qno` 合并；`choice` 题（或开启 `binAll` 时全部题）使用二值图；学生信息区单独收集合并后 `scRotateLandscape` 在 `height > width` 时顺时针转 90°。正式队列固定开关 `PREP_DEFAULTS = {perspective, deskew, trim, enhance:false, binarize}`。全链约 **2.5 ~ 12 秒/张**。

关键 CONFIG 阈值（集中在文件头，便于按实拍照片调参）：`sourceMaxSide 2400`、`detectSide 700`、`refineSide 1600`、`refineMargin 0.12`、`refineMaxDev 0.28`、`minQuadAreaRatio 0.55`、`approxPolyDP 容差 0.02×凸包周长`、`edgeMinMag 36`、`claheTiles 8 / claheClip 2.0`、`trimDarkRatio 0.45 / trimMaxFrac 0.3 / paperTrimMaxFrac 0.15`、`tiltRange 6 / tiltStep 0.5`、`binarMethod sauvola / binarRadiusFrac 0.018 / binarK 0.2`、`regSide 700 / regMaxShift 0.08 / regMinScore 0.22`、`orientMinScore 0.25 / orientMinGain 0.06`、`wp*`（OSS-DS 清纸 8 参）、`ds*`（OSS-DS 检测 12 参）。

### 6.5 AI 识别与判分（`src/services/ai-vision.js`，322 行）

**只有一条路径，没有模拟兜底**：`recognize()` → `mapCropsToQuestions` → `buildPrompt` → `callChat` → `extractJson` → `reconcile`。

- **Key 闸门**：解密后校验非"解密失败"、非 `sk-test` 前缀、长度 ≥ 12，否则抛 `code='NO_API_KEY'`，路由返回 400 并提示去设置里配置 API Key，**不发起任何外部调用**；
- **JSON 契约**：
  ```json
  { "student": {"student_no","name","school","class_name"},
    "results": [{ "crop_index","part","q_no","recognized",
                  "lines":[{"text","box"}], "score","confidence",
                  "errors":[{"word","suggest","type":"spelling|grammar","box","reason","line"}] }] }
  ```
  提示词明确禁止标点类错误条目；无法辨认时 `confidence` 落在 0–0.3；
- **坐标约定**：`[x1,y1,x2,y2]` 整数，归一化到**所在切图内 0–1000**，原点左上；
- **DeepSeek 专属**：模型名匹配 `/deepseek/i` 时附加 `thinking:{type:'disabled'}` 与 `response_format:{type:'json_object'}`，其余 OpenAI 兼容端点行为不变。公共参数 `temperature:0`、`max_tokens:12000`、图片 `detail:'high'`、超时 `AI_CALL_TIMEOUT_MS` 默认 180 s；
- **重试**：解析失败重试 1 次，仍失败整体抛错（路由 500）。接口**不再返回 200 + 假数据**，响应体已删除 `simulated` 与 `aiError` 字段；
- **判分口径**：客观题（`q_type==='choice'` 或 `channel==='omr'`）由 `answerAt` 抽取涂黑字母（区间/列表型切图按题号在切图内二次定位）与标准答案核对，**二值给分**（对 = 满分，错 = 0）；主观题取模型分截断到 `0..per_score`、四舍五入到 0.1，模型漏给分按 0 处理，另规范化 `lines`（≤200）与 `errors`（≤60，type 默认 spelling，匹配到 1-based 行号）；
- **学生信息首读冻结**：冻结命中时本次提交不含学生切片，`normalizeStudent` 返回 `null`；学号只留数字，姓名截断 12 字，置信度分档 0.9 / 0.6 / 0.2；
- **已删除**：逐切片 OCR 转录路径（DeepSeek OCR 端点、本地 PaddleOCR-VL 兼容）与 `simulateRecognize` 整体移除，**纯转录类模型不能再作为判分模型**。`deepseek-ocr.js` 仍保留，但只服务于 `POST /api/settings/ocr/test` 的连通性探测。

### 6.6 教师复核（`scr-grade`）

- **队列**：`GET /api/sheets/review-list`，服务端 `ORDER BY sh.id DESC`；色带：`low_confidence` 红 `!`、`reviewed` 绿 `✓`、其余琥珀；
- **每份卡片头**：学生信息切片 + 可编辑学号/姓名/学校/班级 + 引擎/置信度 + **绑定**按钮（学号改绑，`PUT /api/sheets/:id/student`）；每张卡右上角 `×` **删卡**（`DELETE /api/sheets/:id`）；
- **客观题区**：题号 / 学生答案 / 标准答案 / 是否正确 / 得分 / 满分 / 置信度；
- **主观题区**：题号 / 要点 / 满分 / **AI 分** / **教师分** / 置信度，并列出拼写、语法错误清单；
- **红线错误标注**（12-28 现行链路）：模型直出的词级/行级坐标框是按转录行数臆造的均布网格（行 y 恒等距、x 恒 90/930，甚至 y1<y2），前端**一律不再信任**。`rvDrawErrors` 改用后端按行文本匹配算出的转录行号 `e.line` 定位**墨迹行带** `rvInkBands(img, lines.length)`，词的横向位置取行内字符占比 `rvWordSpan`；行号失配时全图搜词重定行；词形被模型抄错找不到时退化为按假框 y 中点就近猜行带。行带数多于转录行数时优先剔除高度 < 0.6× 中位行高的**扁带**（答题纸底部空白印刷横线高约 15px 但横向铺满，旧"按宽度剔最窄"会误删缩进首行导致整体错位一行），无扁带可剔才按宽度升序剔最窄。真机两张卡 6 个错误词目检全部命中词底；
- **落分动作**：`采纳 AI 评分`（`POST /adopt-ai`，显式批量写 + 审计事件，不是静默覆盖）、逐题改分（`PUT /scores`）、`确认复核完成`（`POST /review`）；
- **快捷键**：`J` 下一份 / `K` 上一份；
- **服务端强制**：`final_score ≤ per_score`、不为负，跨校拒绝。

### 6.7 统计、发布与导出（`scr-score`）

- KPI：平均分 / 最高最低分 / 复核进度 / AI 采纳率；分数段分布；
- **发布前检查** 5 项：答卷份数、未完成复核、未绑定学生、缺卡、发布状态；
- **发布是事务**：全部 `reviewed` 才允许，写 `published_at` + 快照版本，发布后成绩只读，修订走版本号 + 重新发布；
- **采纳率口径**：`final_score` 与 `ai_score` 差 < 0.001 视为采纳，分母为已复核题项数；
- **导出汇总表**：`GET /api/statistics/exam/:examId/export.xlsx` 响应内容类型仍是 `application/json`，前端拿 JSON 自行转存**带 BOM 的 CSV**。载荷含 `questions` 数组（`[{part,q_no,per_score}]`，按 order_no 排序），`rows` 每行含 `scores` 数组（与 questions 下标对齐，多卡按题累加、优先 `final_score` 缺则 `ai_score`，保留一位小数，无分为 null）。CSV 列为 学号/姓名/状态/每题(第X部分第Y题)/总分/发布时间，第二行输出满分参考行。行集来自 `exam_attempt INNER JOIN students`，**未绑定学生的答卷不出现在导出中**。

### 6.8 工作台（`scr-dash`）

已从硬编码原型数据改为实时数据库数据，唯一数据源 `GET /api/statistics/dashboard`（按 `req.schoolId` 过滤、排除 draft 考试）：

- `kpi`：`pending_review`（非草稿考试中 status ∈ {complete, reviewing} 的 attempt 数）、`low_confidence`（`sheets.low_confidence=1` 数）、`progress`（最靠前的进行中且有答卷考试的 reviewed/total）、`week`（近 7 天 `reviewed_at` 批改份数与上周差值）、`adoption`（全校 AI 采纳率）；
- `exams`：每场附 attempt / reviewed / pending / unbound / part / question / low_count 子查询计数，进行中排前；
- `todos`：低置信度、未绑定学生答卷、待发布考试三类；
- 前端 `dashLoad()` 在进入工作台时触发，`data-dash` 按钮委托跳转（去复核 → 设 `rvExamId` 后 `go('grade')`；查看/去发布 → 设 `scoreExamId` 后 `go('score')`；去扫描 → 预置 `#scExam`）。

### 6.9 后台管理（`admin-ui.html`）

非 admin 访问由前端渲染 403 门禁。四个屏：

- **运营仪表盘**：6 项 KPI（教师数 / 考试数 / 答题卡数 / 近 30 天 AI 识别数 / 任务队列 / 审计告警）+ 14 天趋势 + Top-10 教师，数据源 `GET /api/admin/overview`；
- **学校管理**（仅平台管理员）：建校 / 编辑 / 停用、为某校创建校级管理员；
- **教师与账号**：按学校/关键词/角色/状态筛选，建号、编辑、重置口令、启用停用、吊销会话；
- **审计日志**：按实体/操作人/日期筛选，可展开 before/after 差异，22:00–06:00 的 `score.*` 改动打红点，支持 CSV 导出。页脚标注"只读监督模式"。

### 6.10 首启引导（`/setup`）

空库部署后打开 `/setup` 即可创建首个学校与平台管理员，**不需要碰任何环境变量**。表单：学校代码（正则校验）、学校名称、管理员工号、姓名、口令（≥8 位，含随机强口令生成器）、确认口令、可选 `SETUP_TOKEN`。闸门判定为"库内是否已存在平台管理员"，完成后入口永久关闭（重复提交 403「系统已完成初始化」）；写入走 `adapter.transaction`，落 `setup.bootstrap` 审计；并发两请求只有一个 201。教师端登录页加载时探测 `GET /api/setup/status`，未初始化则 `location.replace('/setup')`。

---

## 七、安全与隐私边界

| 风险 | 措施 |
|---|---|
| 隐私出网 | 答题卡**原图不出内网**（`data/uploads`），仅脱敏后的答题区切图与评分细则上云 |
| API Key 泄露 | 教师 LLM Key 以 **AES-256-GCM** 加密落 `llm_settings`，主密钥仅来自环境变量，界面掩码回显 |
| 凭据 | scrypt + 16 字节随机盐；种子逻辑不覆盖已有凭据；弱口令已轮换；前端明文演示账号与预填口令已全部删除 |
| 越权 | 按 ID 读写接口全部显式比对 `school_id`，子记录归属一并校验；管理员权限服务端守卫 + 数据库实时复核 |
| 路径遍历 | `image-store.safeResolve` 拒绝 `..` / 绝对路径 / 空字节 / 盘符，resolve 后校验仍在 `data/` 内 |
| 密钥前置 | `JWT_SECRET` 与 `LLM_ENCRYPTION_KEY` 缺失时服务 fail-fast 拒绝启动 |
| 首启抢注 | 公网部署设 `SETUP_TOKEN`，引导提交必须携带同一令牌（定时比较） |
| 前端供应链 | 无 CDN，SheetJS 与 OpenCV.js 全部本地化，可完全离线内网运行 |
| 改分留痕 | 采纳、改分、发布、配置变更全部写 `audit_logs`，记录 before/after、操作人、时间 |

---

## 八、使用说明书

### 8.1 部署者：首次安装

**环境要求**：Node.js ≥ 20（镜像基线 Node 24），无需其他工具链。

**本地启动**

```bash
npm ci                                   # 1. 安装依赖（只有 express + pg）
cp .env.example .env                     # 2. 准备环境变量
# 生成两个必填密钥：
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
npm start                                # 3. SQLite 模式，默认 3000 端口
```

Windows 下建议直接跑 `start-local.ps1`：它把 `.env` 键值注入进程环境、用 `Start-Process` 分离拉起 `server.js`，stdout 落 `server.out`、stderr 落 `server.log`。**常驻服务必须走这条分离进程路线**——挂在工作会话后台任务里的 node 进程会随任务时限到期被自动终止。标准重启：`netstat` 查 3000 端口 LISTENING 的 PID → `taskkill /F` → 以 `ExecutionPolicy Bypass` 重跑脚本 → `curl http://localhost:3000` 验证 200。

首次启动后打开 `http://localhost:3000/setup`，按引导创建首个学校和平台管理员账号。

**Docker 部署**

```bash
docker build -t ysnp .
docker run -d --name ysnp -p 3000:3000 --env-file .env -v ysnp-data:/app/data ysnp
```

- `.env` 不进镜像，运行时用 `--env-file` 注入；
- 数据（SQLite 库 + 上传图片）全在 `/app/data` 卷；备份时 WAL 模式的 `-wal` / `-shm` 必须一并带走；
- 改用宿主机目录挂载时，目录属主须为 uid 1000（容器内 node 用户）；
- 容器内置 `HEALTHCHECK`（30s 间隔探测 `/healthz`）。

**m1 云主机现状**：部署目录 `/data/workspace/YSNP`，`docker-compose.yml` 只存在于该目录（本地仓库没有）。编排含 `ysnp`（镜像 `ysnp:latest`、容器 `ysnp-app`、3000:3000、restart always、bind 卷 `./data:/app/data`、`env_file` 注入密钥）与 `opencv-scanner`（1224:5001）。⚠️ `OPENCV_SCANNER_URL` 与 `opencv-scanner` 服务是历史遗留——当前代码库不读取该变量，预处理全部在浏览器端 + vendored OpenCV.js 完成。

**更新部署标准流程**：备份 `data` → 本地打 tar（**必须排除** `.env`、`node_modules`、`.git`、`data`、日志、`.scratch`）→ scp 上传解包覆盖（不删主机侧独有文件，不覆盖远端 `docker-compose.yml` 与 `.env`）→ `docker compose build ysnp && docker compose up -d ysnp` → 容器内 `/healthz` 与公网映射域名双验证。

### 8.2 环境变量速查

| 变量 | 必填 | 说明 |
|---|---|---|
| `JWT_SECRET` | ✅ | JWT 签名密钥（32 字节 hex）。缺失服务拒绝启动 |
| `LLM_ENCRYPTION_KEY` | ✅ | 教师 LLM API Key 的 AES-256-GCM 加密主密钥。可直接给 64 字符 hex 避免 scrypt 开销 |
| `DB_DRIVER` | | `sqlite`（默认）或 `postgresql` |
| `PG_HOST/PG_PORT/PG_USER/PG_PASSWORD/PG_DATABASE` | PG 模式必填 | PostgreSQL 连接参数 |
| `SEED_ADMIN_PASSWORD` | | 无人值守种子模式：自动建 DEMO 演示校与 ADMIN001/T001；留空则不落任何演示数据，只打印指向 `/setup` 的告警后正常启动 |
| `SETUP_TOKEN` | | 公网可达部署建议设置，防首启抢注管理员 |
| `PORT` | | 默认 3000 |
| `UPLOAD_DIR` | | 默认 `data/uploads`（容器内 `/app/data/uploads`） |
| `AI_CALL_TIMEOUT_MS` | | 模型调用超时，默认 180000 |

健康检查：`GET /healthz`（含驱动标识与 DB 读探测）、`GET /readyz`、`GET /api/version`。

### 8.3 平台管理员：初始化与治理

1. 打开 `/setup` 完成首启引导（学校代码、名称、管理员工号、姓名、强口令）；完成后该入口永久关闭；
2. 访问 `/admin` → **学校管理**：为其他学校建校、指定校级管理员（学校只能停用，不能删除）；
3. **教师与账号**：建教师号、分配角色、重置口令、停用账号、吊销会话（教师忘记密码就是走这里，前端"忘记密码"只提示联系教务管理员）；
4. **审计日志**：定期查看改分记录，尤其关注深夜（22:00–06:00）的 `score.*` 红点；需要留档时导出 CSV；
5. **运营仪表盘**：查看教师数、考试数、答题卡量、近 30 天 AI 识别量、任务队列与告警。

### 8.4 教师：一场考试的完整操作（8 步）

1. **配置判分模型**（一次性）：侧栏「个人设置」→ 填 Base URL（默认 `https://api.deepseek.com`）、Model（默认 `deepseek-flash`）、API Key → 保存 → 点「测试连接」。该测试是真实小请求，会回报延迟；失败返回 502 并带上游错误。**没配 Key 就无法识别**（接口直接 400 提示去设置里配置）。
2. **建考试场次**：侧栏「新建考试场次」→ 第一步填基本信息（名称、科目、班级、满分、日期）→ 第二步逐行录题或从 Excel/TSV 整块粘贴导入（Part / 题号 / 题型 / 答案 / 单题分 / 题干 / 评分要点），可选录入学生名单 → 系统校验 `Σ 单题分 == 满分` → 第三步确认创建并激活。
3. **定制答题卡模板**（一次性，同校共享）：「模板库 → 答题卡模板定制」→ 上传样张底图 → 拖框划出学生信息区、选择题涂卡区、主观题作答区，每框标好 Part 与题号 → 保存。
4. **扫描答题卡**：「扫描答题卡」→ 选考试场次 → 选模板 → 上传图片或开启高拍仪。高拍仪建议：选原生最高档或 300 DPI·A4 档、纸张压平、桌面与纸面颜色对比明显、连拍节奏 2–3 秒。队列方框依次走过 `图像增强 → 透视矫正 → 模板切割 → AI 识别 → 对比判分`；失败方框悬停点 ↻ 重试。
5. **教师复核**：「教师复核」→ 队列按新到旧排列，红色 `!` 是低置信需重点看 → 逐份核对客观题（学生答案 vs 标准答案）与主观题（AI 分 vs 教师分）→ 打开红线标注开关查看拼写/语法错误落在哪一行 → 需要时改分、删卡、改绑学号 → 「采纳 AI 评分」或逐题改分 → 「确认复核完成」。快捷键 `J`/`K` 切换。
6. **处理异常**：学号识别错 → 卡片头直接改学号/姓名后点「绑定」；扫错卡或重复卡 → 卡片右上 `×` 删卡；缺考 → 标记缺考。
7. **统计与发布**：「成绩统计」→ 看 KPI 与分数段分布 → 过发布前 5 项检查（份数、未完成复核、未绑定学生、缺卡、发布状态）→ 全绿后发布。发布后成绩只读；要改分必须走复评 + 重新发布（版本化保留历史）。
8. **导出汇总表**：下载得到 CSV（带 BOM，Excel 直接打开不乱码），列为 学号 / 姓名 / 状态 / 每题得分 / 总分 / 发布时间，第二行是满分参考行。注意：**未绑定学生的答卷不会出现在导出里**。

### 8.5 常见问题排查

| 现象 | 原因与处理 |
|---|---|
| 识别接口 400「请先配置 API Key」 | 个人设置里 Key 未填、解密失败、长度 < 12 或仍是 `sk-test` 占位 |
| 识别接口 500「AI 识别失败」 | 模型返回的 JSON 不合契约，已重试 1 次仍失败。检查模型是否为**视觉理解**模型（纯转录类模型不能作判分模型）、Base URL 是否可用、余额与限流 |
| 服务启动即退出 | `JWT_SECRET` 或 `LLM_ENCRYPTION_KEY` 未注入进程。bash 里用 node 内联脚本 require 项目模块前必须先解析 `.env` 注入 `process.env`（项目未引入 dotenv） |
| 登录 401 | 沿用旧库时库内口令与 `.env` 的 `SEED_ADMIN_PASSWORD` 不一致。删 `data/ysnp.db` 三件套（含 `-shm`/`-wal`，建议改名备份）重启重建，或直连库按相同 scrypt 参数重算 `credentials`（后端读同一库文件，无需重启） |
| 摄像头打不开 / 分辨率不满足 | `getUserMedia` 要求 HTTPS 或 localhost；档位必须是设备真实存在的模式（E1690 最高档 3264×2448 只在拍照模式可用） |
| 切图区域整体偏移 | 模板边缘配准被拒（`score < 0.22`）或方向归一误判。用 `ysnp-tuner.html` 对着实拍图调 `regMinScore` / `orientMinScore` / `orientMinGain`，满意后回写 CONFIG |
| 把答题框当成了纸面 | 面积比护栏已拦（< 0.55 拒绝拉正）；若仍误检，检查 `minQuadAreaRatio` 与实拍纸张占画面比例 |
| 红线标注行位置整体错一行 | 墨迹行带多余带剔除逻辑；确认转录行数与模型返回一致，检查是否命中底部空白印刷横线 |
| 中文导入乱码 | SheetJS 以字节数组解析 UTF-8 文本表格会静默乱码，需按文本读入 |
| 页面行为像旧版本 | 预处理模块用版本号参数防缓存（VERSION `20261227f`），强制刷新或确认脚本引用带最新版本号 |

### 8.6 运维：备份与日志

- **备份**：`data/` 整个目录（`ysnp.db` + `-wal` + `-shm` + `uploads/`）。WAL 文件必须一起带走，否则丢最近写入；
- **日志**：本地 `server.out`（stdout）/ `server.log`（stderr），均已 gitignore；容器走 `docker logs ysnp-app`；
- **诊断脚本**（`tools/`，不进镜像）：
  - `jpeg-decode.js` — 零依赖 Node 基线 JPEG 解码器（8-bit，4:4:4/4:2:2/4:2:0，不支持渐进式），用于在服务端喂浏览器侧预处理；
  - `repair-scans.js` — 在 Node VM 里跑项目自己的 `image-preprocess.js`（JPEG 解码 → Canvas 桩 → `prepare()` → PNG 输出），离线验证去边/纠斜/透视/增强/二值化，从不修改输入；
  - `run-preprocess.js` — 最小 harness，对 raw RGB 跑预处理；
  - `scan-diagnose.js` — 只读扫描图诊断：文件头/扩展名/尺寸/EXIF、黑边带宽（从 JPEG DC 推）、纸缘回归求倾斜、Otsu 二值化可行性，输出 Markdown/JSON 报告（`docs/高拍仪扫描诊断报告.md`）；
  - `test-ocr-local.js` — 探测本机 OpenAI 兼容 OCR 端点（`127.0.0.1:8118/v1`，PaddleOCR-VL）；
  - `try-deepseek-doc-parsing.js` — DeepSeek Files API 文档解析实验（`POST /files` → `chat/completions` 引用 `file_id`）。
  - 注意：离线 harness 需在含 `node_modules` 的目录内运行；本机 git-bash 的 `/tmp` 与 Node 解析目录不一致，且命令间 cwd 会重置。

---

## 九、已知边界、风险与待办

1. **多卡归并链路后端已实现但前端从未调用**（最大功能缺口）。实际跑的是"一卡一人"：扫描页对每张卡单独调 `POST /api/scans/sessions/:id/sheets`，每张卡都用 `MAX(attempt_no)+1` 新建一条 `exam_attempt`，各自写 `card_count=1` 各自绑学生。因此一名学生交两张卡（客观卡 + 作文纸）会生成两份答卷、分数各算各的，而复核列表与统计发布都按 `exam_attempt` 聚合，该生被拆成两半。为多卡设计的 `POST /sessions/:id/recognize`（按"遇到第一张卡开新 attempt"的扫描顺序切分预览）与 `POST /sessions/:id/confirm-split` 两个端点前端零调用；扫描页的 groupId / role（主卡副卡）/ groupTag 只用于队列方框显示，从不落库；「进入教师复核」按钮只做页面跳转。
2. **模板层无页级结构**：一条模板 = 一页，只有单底图 + 扁平 `regions`，没有页序号/页集合/"每套几张卡"。"这张卡是套内第几张"目前只能靠扫描位置猜（未接线的归并端点用 `idx % expectedCardNos.length` 取模）。可用锚点是 `sheets.template_id`。
3. **死字段与死表**：`exams.card_mode`、`exams.card_count` 与整张 `exam_card_plan` 表在 `exams.js` 中从不写入，永远停留在默认 `single` / `1` / 空。
4. **没有本地像素级 OMR**：客观题同样把切图交给外部模型识别涂黑字母，涂卡区还按"可见字母补集"反推。预处理已产出二值图，但该掩码目前只用于客观题切图与复核展示，**未用于气泡填充率判定**——要改本地涂卡读取需新写读取器，不是复用既有能力。
5. **识别与采集焊死**：扫描页把预处理、切片、存卡、立即识别判分串成一条阻塞式逐卡流程，没有独立识别阶段、识别状态字段或重试队列，外部网关变慢或失败会直接卡住扫描队列，也无法表达"识别之后、判分汇总之前"的归并环节。
6. **导出仍是 JSON 转 CSV**：`export.xlsx` 名不副实，响应内容类型是 `application/json`，xlsx 二进制导出为待办。
7. **A3 双页拆分只在调试面板生效**，正式队列会剥掉 `split` / `aspect` 参数。
8. **无手动四角校正 UI**：自动检测失败时用户无法手工点四角兜底。
9. **PostgreSQL 路径按约定核对过，未做生产规模实机压测**；首启引导、迁移 004–006 的 PG 方言已补齐但未实机验证。
10. **前端为单文件原型架构**（`ysnp-ui.html` 4965 行），适合内网轻部署，不适合大流量公网场景。
11. **涂卡识别依赖扫描质量**：倾斜/污损严重的答题卡落入低置信队列等人工复核。
12. **调参台参数未回写**：`ysnp-tuner.html` 里调好的参数存 localStorage（`ysnp_tune2`），尚未回写 `image-preprocess.js` 的 CONFIG。
13. **模型侧不确定性**：DeepSeek flash 图像理解在批量任务里坐标框不可信（已由"行号 + 墨迹行带"方案规避）；判分网关令牌的模型列表不可枚举；纯转录类模型不能作判分模型。
14. **科目清单仅前端定义**，后端无白名单校验。
15. **运维增强未做**：30 天图像清理定时任务、出网审计（payload 哈希 / 模型名 / token 数）、限流重试（并发上限、指数退避）、SQLite → PG 迁移脚本演练、双驱动测试套件、Docker Compose 入库、移动端只读页。

---

## 十、文档与资料索引

**仓库内**

- `README.md` — 对外说明（功能、纯 AI 生成声明、8 张界面预览、部署指南）
- `docs/backend-architecture.md` — 后台架构设计 v2（服务职责、表结构、API 概览、状态机、部署容量）
- `docs/grading-operation-manual.md` — 教师实操手册（2026-12-12 版，描述**目标流程**并区分原型演示 vs 真实实现；其中"选择题本地 OpenCV OMR"与"认卡归人已落地"两处与当前实现不符，以本文档 §六 为准）
- `docs/multi-card-design.md` — 多卡答题卡设计 v3（4.3 切卷算法是归并端点的实现依据）
- `docs/wizard-flow-design.md` — 建卷向导流程设计 v9.1
- `docs/高拍仪扫描诊断报告.md` — 真机采集诊断（由 `tools/scan-diagnose.js` 生成）
- `docs/CET4-题目录入示例.tsv`、`docs/YSNP_题目录入模板.xlsx` — 题目录入模板
- `docs/screenshots/` — 8 张真实运行截图（学生信息已马赛克脱敏）
- `MIGRATION-TO-QODER.md` — 迁移期实施记录、决策表、验证清单
- `donate/README.md` — 支持作者章节的素材说明

**本机（gitignore，不入库）**

- `.qoder/repowiki/zh/` — Qoder 自动生成的仓库 Wiki
- `.scratch/` — 离线实验工作区（`opencv-doc-today.md`、`weknora-preprocess-doc.md`、whiten-test harness 等）
- `data/` — SQLite 库与上传图片
- m1 主机 `/data/workspace/YSNP/` — `docker-compose.yml`、`.env`、`opencv-scanner/`、`data.bak-*`、`memory/MEMORY.md`、`sync_to_m1.py`

---

## 十一、待办路线图（按优先级）

排序依据：**会不会算错成绩 → 会不会卡死真实场景 → 成本与性能 → 工程质量**。

### P0 — 会产生错误成绩或整场卡死

#### P0-1 多卡归并（最严重：成绩直接算错）

现状：`src/routes/scans.js:124` 每张卡都 `COALESCE(MAX(attempt_no),0)+1` 新建 `exam_attempt`；前端只调单卡识别（`ysnp-ui.html:4232`），session 级 `recognize`（scans.js:476）与 `confirm-split`（scans.js:640）零调用；扫描页的 `groupId`/主副卡角色只用于方框显示，从不落库。

三步走，可分批上线：

- **Step A 最小可用**：前端把已有的 `group_id` / `card_no` / `role` 随 `POST /sessions/:id/sheets` 一起提交；后端改为"同一 `(exam_id, group_id)` 已有 attempt 就复用其 `attempt_id`，只挂新 sheet 并 `card_count+1`"，不再 `MAX+1`；同时把 `exams.card_mode` / `card_count` 真正写进去（激活死字段）。不需要新表、不需要新 UI。
- **Step B 接通既有设计**：整摞扫完调 session 级 `recognize` 拿归并预览（遇第一张卡开新 attempt、缺卡标 `incomplete`），前端出预览表让教师核对/改绑/标缺考，确认后 `confirm-split` 事务落库；发布闸门已有 5 项检查，加"存在 incomplete 即拦"。
- **Step C 根治猜卡型**：模板加页级结构（`templates` 增 `page_no`，或 `regions` 内加 `page` 字段），"这张卡是套内第几张"由 `template_id + page_no` 确定，取代 `idx % expectedCardNos.length` 取模猜测。

验收：一名学生交 2 张卡 → 复核列表只 1 行、总分 = 两卡之和；缺卡时该生 `incomplete` 且发布被拦。

#### P0-2 识别与采集解耦（网关抖动会卡死整摞扫描）

现状：前端把预处理 → 切片 → 存卡 → 识别判分串成阻塞式逐卡流程（`scProcess`，ysnp-ui.html:4266）。而 `jobs` 表结构完备（`type/ref_id/payload/status/attempts/idempotency_key UNIQUE/error/finished_at`）却从未被写入，只有 `admin.js:301` 做过一次 COUNT。

做法（不新造架构，激活既有队列）：

1. 采集只落库 + 入队：`sheets` 端点成功后写 `jobs(type='recognize', ref_id=sheet_id, idempotency_key='recognize:'+sheet_id)`；`sheets` 增 `recognition_status`（queued/running/done/failed）与 `recognition_error`；
2. 后端 worker 循环用 `claimJobs` 抢占（天然幂等、支持多实例），并发上限 2，指数退避重试 3 次（`attempts` 列已有），终态失败写 `error`；
3. 前端方框按 `recognition_status` 渲染；已有的 ↻ 按钮语义改为"重排队"（job 重置 queued），而不是整条流程重跑。

验收：断网或故意配错 Key 扫 10 张卡，采集全部入库、识别全部落 failed 且一键重排队；恢复后自动补跑且不重复扣费。

#### P0-3 模型调用限流与退避

现状：`callChat`（`src/services/ai-vision.js:114`）只在 JSON 解析失败时重试 1 次，对 429 / 5xx / 超时**不重试**，也无并发控制；超时 180 s。

做法：进程内节流器——并发上限 2 + 令牌桶按可配 RPM（默认 60，环境变量 `LLM_RPM`）；对 429 / 5xx / 网络错误指数退避（1s→2s→4s + jitter，最多 3 次）并遵守 `Retry-After`；最终失败原因写 `jobs.error` 与审计。

验收：50 张卡场次在 RPM=60 下零 429；把 RPM 人为调到 5 时链路变慢但全部成功。

### P1 — 真实场景阻断，但有 workaround

#### P1-4 本地 OMR（省掉一半以上模型调用，且成绩可复现）

现状：客观题也走模型；二值图已产出但只用于切图与展示，未做气泡填充率判定。关键缺口是 `questions` 表只有 `q_type/channel/answer`，**没有选项数与气泡几何**，模板 `regions` 也只有 `{type,part,qno,x,y,w,h}`。

免改模板的推导式方案：

1. 在 choice 区二值掩码上做水平投影切出题目行带——`rvInkBands` 的行带算法（含扁带剔除规则）已真机验证，思路可直接复用；
2. 列数由题目推得：选项数 = 该题 `answer` 字母范围，或建卷时新增 `questions.option_count`（默认 4/5）；列定位用等宽切分，或拿印刷字母 A/B/C/D 做锚点；
3. 每格算黑色像素填充率，组内自适应阈值（Otsu / 与最大值比例）判定；最高分需显著高于次高才判涂黑，否则标低置信进人工队列；
4. 本地判定成立后客观题**不再调模型**，仅低置信格回退模型或人工；
5. 落地位置建议在后端 worker（`tools/repair-scans.js` 已证明能在 Node VM 里跑完整预处理链），比前端更可复现、可批量。

验收：真机已采集卡做回归，与教师确认答案一致率 ≥ 99%，不一致的全部落低置信；客观题模型调用数降为 0。

#### P1-5 手动四角校正兜底

现状：取景叠加层 `pointer-events:none`（ysnp-ui.html:651），自动检测拒判（面积比 < 0.55）时教师只能重拍。但 `prepare` 已支持 `opts.quad + quadSize`（image-preprocess.js:2830）与 `quadRefine`（IoU ≥ 0.8 才重检测）——通路已存在，只缺 UI。

做法：队列方框加"手动校正"入口 → 弹层显示原图 + 4 个可拖拽角点（初值填自动检测结果）→ 确认后带 `{quad, quadSize}` 重跑该卡。约 150 行前端，零后端改动。

#### P1-6 A3 双页拆分接入正式队列

现状：`splitSpreadPages`（image-preprocess.js:2243）已实现，但 `tuneQueueOpts()` 会剥掉 `split`/`aspect`（ysnp-ui.html:4829），只有调试面板能用。

做法：单套归并模式下把 `split`/`aspect` 透传进正式队列，拆出的两页各自走清纸 + 配准 + 切图并归入同一 attempt（依赖 P0-1）；再加一步教师确认（拆分线可拖动），因为中缝暗带 / 空白 gap 的启发式在装订紧的卡上会偏。

#### P1-7 导出真 xlsx（性价比最高）

现状：`src/routes/statistics.js:302` 返回 JSON，前端转 CSV；而 SheetJS 已在 vendor 且前端已加载（`loadXLSX`，ysnp-ui.html:3858）。

做法：**不动后端**（守住"运行时依赖只有 express + pg"这条原则），前端用 `XLSX.utils.aoa_to_sheet` 把现有 JSON 载荷拼成工作表（满分参考行、每题列、总分、发布时间、冻结首行、列宽），`XLSX.writeFile` 直接下载。约 60 行。

#### P1-8 调参台参数回写 CONFIG

现状：调好的参数只存 localStorage（`ysnp_tune2`，ysnp-ui.html:4810），换机器/换浏览器就丢标定成果。

做法：调参台加"导出配置"生成 CONFIG 补丁字面量；`image-preprocess.js` 让 CONFIG 支持显式覆盖（默认值不变），并在 `VERSION` 上打标。最低成本方案是导出 JSON 人工粘回 CONFIG。

### P2 — 工程质量与运维

| 优先 | 事项 | 做法要点 |
|---|---|---|
| 9 | 出网审计 + 30 天清理 | "原图不出内网"是对外承诺但审计未落地：`callChat` 每次外部调用写 `audit_logs`（模型名、切图数、payload sha256、token 用量、耗时、状态），后台审计页已能展示；清理任务复用 `jobs` 表跑 daily 类型，按 `published_at + 30d` 删图与记录，保留成绩与批注文本 |
| 10 | PG 实机验证 + 双驱动测试套件 | 004–006 迁移与首启引导在真实 PG 上跑全流程；同一套用例跑两种驱动（adapter 接口已一致，成本主要在造数据） |
| 11 | Docker Compose 入库 | 编排文件只存在于 m1 主机 → 部署不可复现。纳入仓库（去密钥、用 `env_file`），并顺手决定 `opencv-scanner` 服务去留（代码不读 `OPENCV_SCANNER_URL`，建议删） |
| 12 | 死字段清理 | `exams.card_mode` / `card_count` 与 `exam_card_plan` 表：要么按 P0-1 真正启用，要么删掉——留着会让人误以为多卡已实现 |
| 13 | 科目白名单后端校验 + 前端拆分 | 4965 行单文件按屏拆成 ES module，仍保持零构建，沿用现有版本号防缓存策略 |
| 14 | 移动端只读页 | 教师查分场景 |
