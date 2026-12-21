# YSNP 阅卷助理 — 项目详细总结

> 项目代号：**YSNP（you shall not pass）**。核心原则：在教师亲自复核确认之前，AI 的分数不许直接成为成绩。
> 定位：面向一线教师的答题卡阅卷系统，覆盖「扫描采集 → AI 预评分 → 教师复核 → 统计发布」完整闭环。
> 总结日期：2026-12-20 · 代码仓库：`E:\Dev\YSNP`（main 分支）

---

## 1. 项目背景与特色

这是一个**完全由 AI 编程助手（Qoder）对话式生成**的项目，作者为不写代码的一线教育工作者。作者负责提出需求、描述教学场景痛点、验收功能；后端 API、数据库迁移、图像预处理算法、Docker 打包与安全加固全部由 AI 协作完成。

解决的真实痛点：
- 客观题涂卡判分重复劳动量大；
- 主观题（英语作文等）粗筛耗时，错误反馈难以逐份标注；
- 直接用 AI 出分不可信——因此系统把「教师确认分」设为唯一权威，AI 分永远只是草稿，无法跳过复核直接生效。

## 2. 技术栈总览

| 层 | 选型 | 说明 |
|---|---|---|
| 后端 | Node.js ≥ 20 + Express 5 | 运行时依赖仅 2 个（express、pg），无 ORM、无重型框架 |
| 数据库 | SQLite（默认）/ PostgreSQL 双驱动 | `DB_DRIVER` 环境变量切换，启动时自动执行幂等迁移 |
| 鉴权 | 自实现 JWT（scrypt 密码哈希 + refresh token） | access token 短期，支持 7 天保持登录 |
| 前端 | 原生 HTML/JS 单页原型 | 零构建、零 CDN；SheetJS 本地化到 `prototype/vendor/`，可完全离线运行 |
| 图像处理 | 纯浏览器 Canvas 2D 自研预处理链 | 无任何第三方图像库（约 1600 行） |
| AI | 视觉大模型（默认 qwen-vl-max） | 教师自助配置 Base URL / Model / API Key |
| 部署 | Docker 两阶段构建、非 root 运行 | 已实际部署到 InstaBox m1 云主机（仅经端口映射公网可达） |

代码规模：后端 `src/` 约 5000 行（21 个 JS 文件），前端原型约 7100 行 HTML/JS。

## 3. 目录结构

```
├── server.js            # 主入口：适配器初始化 → 迁移 → 种子 → 静态挂载 → 鉴权 → 路由
├── src/
│   ├── db/              # 双驱动适配层 adapter.js / sqlite-adapter / pg-adapter
│   │   └── migrations/  # sqlite 与 postgresql 各 3 版迁移（001_init / 002_admin / 003_school_mgmt）
│   ├── middleware/auth.js
│   ├── routes/          # 11 组 REST API：auth/exams/scans/attempts/sheets/
│   │                    #   statistics/settings/audit/templates/admin/setup
│   ├── services/        # ai-vision.js（多模态判分）、image-store.js（图片落盘）
│   └── utils/           # tsv-parser.js
├── prototype/           # 前端：ysnp-ui.html（用户端）、admin-ui.html（后台）、
│   │                    #   setup-ui.html（首启引导）、image-preprocess.js（预处理链）
│   └── vendor/          # 本地化第三方库（xlsx.full.min.js）
├── docs/                # 架构文档、实操手册、多卡设计、向导流程、题目录入模板、截图
├── tools/               # 诊断脚本（jpeg-decode / repair-scans / run-preprocess / scan-diagnose）
├── Dockerfile / .dockerignore / .env.example / start-local.ps1
```

## 4. 核心功能模块

### 4.1 建卷向导（三步）
1. **基本信息**：考试名称、科目、班级、满分、日期；
2. **题目表格**：v6 起「一行一题」的扁平在线表格（Part / 题号 / 题型 / 答案 / 单题分 / 题干 / 评分要点），支持整块 Ctrl+V 粘贴与 Excel/TSV 导入（浏览器端 SheetJS 解析）。校验 `Σ 单题分 == 满分` 才可激活；题型自动推导判分通道（choice→OMR、subjective→多模态）；
3. **确认激活**。考试状态机：draft → collecting → grading → reviewing → published。已激活考卷的题目修改保留主键，避免答题卡切图关联悬空。

### 4.2 扫描采集
- 支持**高拍仪真机采集**（本机实测设备 E1690，300 DPI 档）与普通图片上传；
- 连拍自动处理，无需人工逐张修图；
- 采集会话（scan_sessions）记录卡序与模板，支持同一考试分多次扫描；
- 双页 A3 扫描自动拆分为两页 A4。

### 4.3 图像预处理链（前端 Canvas 2D 自研，零依赖）
处理顺序：**透视拉正 → 倾斜矫正 → 去黑边 →（可选）模板边缘配准 → 增强 →（可选）二值化**。
- 透视：低分辨率粗检测（700px）+ 高分辨率 ROI 重检测（1600px），四角面积比 < 0.55 判定为卷内作答框而拒绝拉正（防把答题框当纸面）；
- 倾斜：投影方差法，透视失败时兜底；
- 配准：与答题卡模板做**边缘结构特征**匹配（非内容像素），消除切图残余平移；
- 增强：灰度 + CLAHE 局部对比度 + 轻锐化；
- 二值化：Sauvola 抗光照不均（Bradley 更快 / 全局 Otsu 回退），取增强前灰度防噪声污染阈值；
- 所有阈值集中在 CONFIG 对象，方便按实际照片调参。

### 4.4 AI 预评分（ai-vision.js 三级识别路径）
1. **结构化 JSON**：OpenAI / DashScope compatible-mode chat/completions，批量提交一组切图，模型按题号返回结果；
2. **OCR 转录兜底**：针对 PaddleOCR-VL 等只做转录不遵循 JSON 的模型——涂卡区按「可见字母补集」反推涂黑答案，主观题转录后再评分；
3. **确定性模拟**：无有效 Key 时保证链路可联调（⚠️ 已知风险：网关调用失败可能静默降级为模拟结果，需在响应中以 engine 标记区分，外部报错后必须复核成绩来源）。

判分要点：
- **客观题涂卡**：自适应阈值判定（参考成熟 OMR 引擎推导），低置信自动标记待人工复核；
- **主观题**：视觉大模型打分并回传单词/语法错误清单，教师复核页在答卷切片上叠加**红线错误标注**（按行号/词位置定位）；
- **学生信息识别**：学号/姓名自动绑定；竖向切片自动旋转为横向后识别。

### 4.5 教师复核
- 低置信优先排序的复核队列，一次一个操作循环；
- 复核页并排展示 AI 建议分、教师确认分与差值；「采纳 AI 评分」是显式批量写 + 审计事件，不是静默覆盖；
- 评分权威链：`score_items.ai_score`（草稿）与 `final_score`（权威）并存，判分约束 `final_score ≤ per_score` 服务端强制。

### 4.6 统计与发布
- 成绩可复现：建卷时快照模型配置版本（engine 标记）；
- 发布是事务：全部 reviewed 才允许，发布后成绩只读并版本化，修订走版本号 + 重新发布；
- 统计口径：采纳率 = final_score 等于 ai_score 的题项数 / 已复核题项数；
- 导出汇总表接口当前返回 JSON 载荷（xlsx 二进制导出为待办项）。

## 5. 数据库设计

双驱动适配层统一接口：`query / execute / transaction / insertId / claimJobs`。方言约定：主键数值自增（SQLite AUTOINCREMENT / PG `RETURNING id`）、JSON 字段适配层 stringify 后存 TEXT/JSONB、时间统一 ISO8601 字符串。迁移先于种子执行（保证权限列先存在），版本由执行器幂等登记到 `schema_migrations`。

21 张核心表（按 school_id 多租户隔离）：
- **治理**：schools（active/disabled）、teachers（role、is_platform_admin、status）、credentials（scrypt）、refresh_tokens、audit_logs；
- **考试**：exams（状态机 + card_mode）、exam_students、questions（一行一题）、students；
- **模板与采集**：templates（归一化区域 0–1、同校共享、版本化）、exam_card_plan（多卡方案）、scan_sessions；
- **答卷与判分**：exam_attempt（1 学生 × 1 场 = 1 条，成绩权威聚合层）、sheets（一份物理卡 = 一个处理单元，含 registration_conf / low_confidence）、crops、recognitions、score_items（AI 分与教师分并存）、annotations（逐句批注）；
- **运维**：jobs（幂等队列）、llm_settings（AES-256-GCM 密文）、schema_migrations。

## 6. 多租户、权限与首启引导

- **学校级隔离**：所有业务查询强制带 school_id；同校教师共享本校考试与模板；跨校访问一律拒绝；
- **平台管理员**（`is_platform_admin=1`）：仅可在后台做跨校管理（学校治理、教师账号、审计日志、运营仪表盘）；`requireAdmin` 守卫在服务端强制，非 admin 接口拒绝；
- **首启引导**：空库部署后访问 `/setup` 创建首个学校与平台管理员，无需配置环境变量；闸门由数据库状态判定（库内无平台管理员时才开放），完成后永久关闭；`/api/setup` 挂在鉴权中间件之前（此时无人可登录）；公网部署设 `SETUP_TOKEN` 防抢注；
- **种子模式**：`SEED_ADMIN_PASSWORD` 非空时自动建 DEMO 演示校与演示账号，留空则走引导。

## 7. 安全与隐私边界

| 风险 | 措施 |
|---|---|
| 隐私出网 | 答题卡**原图不出内网**，仅脱敏后的答题区图像与评分细则上云；出网记录审计 |
| API Key | 教师 LLM Key 以 AES-256-GCM 加密落库，主密钥仅环境变量，界面掩码回显 |
| 凭据 | scrypt + 随机盐；种子逻辑不覆盖已有凭据；弱口令已轮换 |
| 越权 | 按 ID 读写接口全部带 school_id 校验；管理员权限服务端守卫 |
| 密钥前置 | `JWT_SECRET` 与 `LLM_ENCRYPTION_KEY` 缺失时服务拒绝启动 |
| 前端 | 无 CDN、无演示凭据明文，可完全离线内网运行 |

## 8. 部署运维

- **环境变量**：必填 `JWT_SECRET`、`LLM_ENCRYPTION_KEY`；可选 `DB_DRIVER`（sqlite/postgresql）、`PORT`（默认 3000）、`SEED_ADMIN_PASSWORD`、`SETUP_TOKEN`、`PG_*` 系列；
- **Docker**：两阶段构建、非 root（uid 1000）运行；`.env` 不进镜像，运行时 `--env-file` 注入；数据（SQLite 库 + 上传图片）全在 `/app/data` 卷，WAL 模式的 `-wal`/`-shm` 备份需一并带走；
- **健康检查**：`GET /healthz`（含驱动标识与 DB 读写探测）、`GET /readyz`；
- **实际部署**：InstaBox m1 云主机容器化运行，公网仅经端口映射可达，已完成首启引导闸门恢复与端到端核验。

## 9. 已知边界与风险

1. PostgreSQL 路径按约定核对过，未做生产规模压测；
2. 前端为单文件原型架构，适合内网轻部署，不适合大流量公网场景；
3. 涂卡识别依赖扫描质量，倾斜/污损严重的答题卡落入低置信队列人工复核；
4. 识别接口 AI 调用失败时会静默降级为模拟识别——外部网关报错后必须复核成绩来源；
5. 判分网关的模型别名（如 `ocr`）上游路由不稳定，结果可能随调用波动；
6. 导出汇总表当前返回 JSON 而非 xlsx 二进制；
7. 多卡的「认卡型 → 切卷 → 归人」自动归组流水线为后续实现设计（详见 `docs/multi-card-design.md`），当前原型仅保留卡序采集。

## 10. 相关文档索引（仓库内）

- `docs/backend-architecture.md` — 后台架构设计（服务职责、表结构、API 概览、状态机、部署容量）
- `docs/grading-operation-manual.md` — 教师实操手册
- `docs/multi-card-design.md` — 多卡答题卡设计
- `docs/wizard-flow-design.md` — 建卷向导流程设计
- `docs/高拍仪扫描诊断报告.md` — 真机采集诊断
- `docs/screenshots/` — 8 张真实运行界面截图
- `MIGRATION-TO-QODER.md` — 从既有实现迁移到当前架构的记录
