# YSNP 阅卷助理

> **you shall not pass** —— 在教师亲自复核确认之前,AI 的分数不许直接成为成绩。

一个面向一线教师的答题卡阅卷系统:扫描采集 → AI 预评分 → 教师复核 → 统计发布,把老师从重复的涂卡判分和主观题粗筛中解放出来,同时把最终裁量权牢牢留在人手里。

## ⚠️ 关于这个项目:作者不懂编程

**本仓库没有一句代码是人手写的。**

作者是一个完全不会编程的普通人,整个项目——从后端 API、数据库迁移、图像预处理算法,到 Docker 打包和安全加固——全部由 AI 编程助手对话式协作生成(工具:Qoder)。作者负责的是提出需求、描述教学场景中的真实痛点、验收功能和挑毛病。

如果你也是一位"不懂技术的老师/家长/业务人员",希望这个项目能给你一点启发:**AI 时代,想法比语法重要。**

## 功能特性

### 核心阅卷流程

- **建卷向导**:三步完成考卷创建(基本信息 → 题目表格 → 确认激活),支持从 Excel/TSV 批量导入题目,自动校验合计分值
- **扫描采集**:支持高拍仪真机采集(300 DPI)与图片上传;连拍自动处理:画幅回补、倾斜矫正、双页拆分、模板边缘配准,消除切图残余平移
- **AI 预评分**:
  - 客观题涂卡识别:自适应阈值判定,低置信自动标记待人工复核
  - 主观题评分:视觉大模型打分并回传单词/语法错误,教师复核页在答卷切片上叠加红线错误标注
  - 学生信息识别:学号/姓名自动绑定,竖向切片自动旋转矫正
- **教师复核**:低置信优先排序的复核队列,一次复核一个操作循环;**教师确认分是唯一权威,AI 分数永远只是草稿**,无法跳过复核直接生效
- **统计发布**:成绩可复现(建卷时快照模型配置版本),发布后成绩只读并版本化;支持汇总表导出

### 多租户与治理

- **学校级隔离**:同校教师共享阅卷工作,跨校访问一律拒绝;平台管理员可跨校管理
- **首启引导**:空库部署后打开 `/setup` 即可创建首个学校与平台管理员,无需碰任何环境变量;公网部署可设 `SETUP_TOKEN` 防止他人抢注管理员
- **后台管理**:学校、教师账号治理、权限守卫、审计日志

### 隐私边界

答题卡**原图不出内网**,仅脱敏后的答题区图像与评分细则上云调用模型。教师配置的 LLM API Key 以 AES-256-GCM 加密落库。

## 界面预览

> 截图来自本机真实运行环境,学生个人信息已做马赛克脱敏处理。

| 教师登录 | 工作台 |
|---|---|
| ![登录](docs/screenshots/01-login.png) | ![工作台](docs/screenshots/02-dashboard.png) |

| 建卷三步向导 | 扫描采集 |
|---|---|
| ![建卷向导](docs/screenshots/07-wizard.png) | ![扫描答题卡](docs/screenshots/05-scan.png) |

| 教师复核队列 | 主观题 AI 评分与错误红线标注 |
|---|---|
| ![复核队列](docs/screenshots/03-review-queue.png) | ![红线标注](docs/screenshots/04-review-annotation.png) |

| 成绩统计与发布 | 后台管理(只读监督) |
|---|---|
| ![成绩统计](docs/screenshots/06-stats.png) | ![运营仪表盘](docs/screenshots/08-admin.png) |

## 技术栈

| 层 | 选型 |
|---|---|
| 后端 | Node.js + Express 5(仅 2 个运行时依赖) |
| 数据库 | SQLite(默认)/ PostgreSQL,双驱动适配层,启动时自动迁移 |
| 前端 | 原生 HTML/JS 单页原型,第三方库(SheetJS)全部本地化,零 CDN,可完全离线运行 |
| AI | 视觉大模型(默认 qwen-vl-max),模型配置教师自助维护 |

## 快速开始

### 环境要求

Node.js ≥ 20(镜像基线为 Node 24),无需其他工具链。

### 本地启动

```bash
# 1. 安装依赖
npm ci

# 2. 准备环境变量(必填两个密钥,否则服务拒绝启动)
cp .env.example .env
# JWT_SECRET 与 LLM_ENCRYPTION_KEY 建议随机生成:
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# 3. 启动
npm start        # SQLite 模式,默认端口 3000
```

Windows 下可直接运行 `start-local.ps1`,它会把 `.env` 注入进程并后台拉起服务。

首次启动后打开 `http://localhost:3000/setup`,按引导创建首个学校和平台管理员账号。

### Docker 部署

```bash
docker build -t ysnp .
docker run -d --name ysnp -p 3000:3000 \
  --env-file .env \
  -v ysnp-data:/app/data \
  ysnp
```

注意事项:

- `.env` 不进镜像,运行时用 `--env-file` 注入
- 数据(SQLite 库 + 上传图片)全在 `/app/data` 卷;备份时 WAL 模式的 `-wal`/`-shm` 需一并带走
- 若改用宿主机目录挂载(而非命名卷),目录属主须为 uid 1000(容器内 node 用户)
- 使用 PostgreSQL:`DB_DRIVER=postgresql` 并配置 `PG_*` 变量

### 环境变量一览

| 变量 | 必填 | 说明 |
|---|---|---|
| `JWT_SECRET` | ✅ | JWT 签名密钥(32 字节 hex) |
| `LLM_ENCRYPTION_KEY` | ✅ | 教师 LLM API Key 的加密主密钥 |
| `DB_DRIVER` | | `sqlite`(默认)或 `postgresql` |
| `SEED_ADMIN_PASSWORD` | | 无人值守种子模式:自动建 DEMO 演示校与 ADMIN001/T001;留空则走 `/setup` 引导 |
| `SETUP_TOKEN` | | 公网可达部署建议设置,防首启抢注 |
| `PORT` | | 默认 3000 |

健康检查:`GET /healthz`。

## 目录结构

```
├── server.js            # 后端主入口(迁移、鉴权、路由挂载)
├── src/
│   ├── db/              # 双驱动适配层 + SQLite/PG 迁移脚本
│   ├── middleware/      # JWT 鉴权
│   ├── routes/          # REST API(考卷/扫描/复核/统计/管理/首启引导)
│   └── services/        # AI 视觉调用与图像存储
├── prototype/           # 前端(用户端 / 后台 / 引导页 + 图像预处理)
│   └── vendor/          # 本地化第三方库(离线可用)
├── docs/                # 架构文档、实操手册、题目录入模板
├── tools/               # 诊断脚本(不进镜像)
└── Dockerfile           # 两阶段构建,非 root 运行
```

## 已知边界

- PostgreSQL 路径按约定核对过,未做生产规模实机压测
- 前端为单文件原型架构,适合内网轻部署,不适合大流量公网场景
- 涂卡识别依赖扫描质量,倾斜/污损严重的答题卡会落入低置信队列等待人工复核

## 支持作者

本项目完全由 AI 编程助手(Qoder)对话式生成,作者的"开发经费"就是 AI 用量。
如果你也想体验"不懂编程也能做出可用系统",欢迎通过下面的邀请链接注册 Qoder——
你和作者都能获得额外 Credits ⚡

👉 **[Qoder 好友邀请专属福利:注册并在 30 天内完成订阅,叠加注册礼 300 Credits](https://qoder.com/activities?referral_code=z96uxEjvjodJJw3OSad3bCyBSVyGyCAz)**

![Qoder 邀请](donate/qoder-invite.png)

> 与项目功能、更新频率无任何绑定;项目本身按现状开放。

## License

ISC
