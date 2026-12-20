# 一场考试多张答题卡：模板与分数计算设计

> 日期：2026-12-12（v3：原型扫描页取消单/双/三卡预设与「③ 认卡与归人」配置区；**认卡型/切答卷/归人/缺卡兜底留待后续实现**，本文相关章节保留为后续设计依据，不代表当前原型已实现）
> 日期：2026-12-12（v2：卡方案从建卷向导第 3 步移到侧栏平级菜单「扫描答题卡」；建卷精简为三步，卡模板与卡序在考后采集时选择）
> 关联：`backend-architecture.md`（总体架构）、`wizard-flow-design.md`（三步向导）
> 典型场景：大学英语四级——卡1 = 写作 + 听力（15 + 35 分），卡2 = 阅读 + 翻译（35 + 15 分）。

## 1. 问题：当前模型的两处断点

v6 的模型隐含两个假设，多卡场景都不成立：

1. **`sheets` 直接带 `student_id`，一份卡 = 一个学生的完整答卷。** 多卡时一个学生有 2 张物理卡，如果每张卡都是独立 `sheet` 且各自挂 `student_id`，系统无法区分"这是同一人的两张卡"还是"两个学生各一张卡"，统计人数会把 50 人算成 100 份。
2. **`score_items` 挂在 `sheet_id`，`exam.total = Σ final_score`。** 学生总分会被拆到两张卡上，缺一张卡时成绩少一半却无法识别；发布校验"所有 sheet 已复核"也无法保证某个学生的卡齐全。
3. **`exams.template_id` 单值。** 一场考试只能绑一个模板，而卡1（涂卡+作文）和卡2（阅读+翻译）的版式、区域完全不同。

因此需要引入**考生答卷层**，把"学生的一份完整作答"和"物理答题卡"解耦。

## 2. 核心模型：三层 + 一个方案

```
exam 考试
 ├── exam_card_plan  卡方案（一场考试几张卡、每张卡放哪些题、用哪个模板）
 │    ├── card_no=1 · 模板A · 覆盖 Part1 写作 + Part2 听力（50 分）
 │    └── card_no=2 · 模板B · 覆盖 Part3 阅读 + Part4 翻译（50 分）
 └── exam_attempt 考生答卷（1 学生 × 1 场 = 1 条）
      ├── sheets 卡1（attempt_id + card_no=1 + 模板A）
      ├── sheets 卡2（attempt_id + card_no=2 + 模板B）
      └── total_score ← 汇总，发布时冻结
```

### 2.1 新增/变更表

| 表 | 变更 | 关键字段 |
|---|---|---|
| `exam_card_plan` | **新增** | `id, exam_id, card_no, name, template_id, question_ids(json), expected_score, required, id_mode, bind_mode, missing_policy` |
| `exam_attempt` | **新增** | `id, exam_id, student_id(nullable), attempt_no, status, total_score, card_count, missing_cards(json), reviewed_at, published_at` |
| `exams` | 改 | `template_id` 保留但不再作为唯一来源；新增 `card_mode = single\|multi`、`card_count` |
| `sheets` | 改 | 新增 `attempt_id, card_no, template_id`；`student_id` 保留为冗余（从 attempt 冗余，便于查询） |
| `score_items` | 不变 | 仍挂 `sheet_id + question_id`；最终分记在卡上，答卷总分是派生值 |
| `crops` / `recognitions` | 不变 | 仍挂 `sheet_id`——切图与判分天然按卡独立进行 |

- `exam_card_plan.question_ids`：该卡承载的题目 ID 列表；`Σ expected_score == exam.full_score` 且各卡题目**互不重叠、恰好覆盖全部题目**。
- `exam_card_plan.id_mode`：`printed | barcode | template`，认卡型方式；`bind_mode`：`order | barcode | manual`，身份绑定方式；`missing_policy`：`block | mark_absent`，缺卡兜底。设计为在**扫描答题卡页**配置（见 3.1、4.3），写进采集会话并快照到 `exam_card_plan`；当前原型尚未实现，留待后续。卡行顺序即 `card_order`，`card_no` 最小者为 `first_card`（切卷触发卡）。
- `exam_attempt.status`：`incomplete → complete → reviewing → reviewed → published`；`missing_cards` 记录缺哪几张卡。
- 单卡考试也走这套模型：`card_mode=single`、`card_count=1`，只是恰好只有一张卡，避免两套代码路径。

## 3. 模板问题：一卡一模板，槽位按卡隔离

### 3.1 卡方案在「扫描答题卡」页定义（v2）

建卷向导不再配置模板与卡方案。侧栏"阅卷工作"下的平级菜单「扫描答题卡」当前按**三区**组织操作：

1. **选择考试项目**：下拉选已创建的阅卷工作，显示题目数、满分与应到人数。
2. **答题卡模板与卡序**：默认一张卡行 `C1 / 标准答题卡（全套题） / 选择模板`；点「+ 添加一张卡」增行，行内可改名、换模板、删除。卡行顺序即扫描卡序，页内实时显示"卡序 C1 → C2"。可跳「管理模板」圈选新模板后返回。**单卡 / 双卡 / 三卡预设按钮已取消**。
3. **上传或扫描**：批量上传 JPG/PNG/PDF，或高拍仪单张/连续扫描；采集队列按序显示页号、缩略图、卡型标签 C1/C2 与"已采集"状态，完成后进入阅卷复核。

> **后续实现**：认卡型（`id_mode`）、答卷归人（`bind_mode`）、缺卡兜底（`missing_policy`）、切卷算法与缺卡聚合详见 4.3；对应配置区与代码已从当前原型移除。当前采集队列**不展示答卷分组与学生身份**，界面标注"认卡与归人规则后续实现"。

- 每题分数仍由建卷第 2 步的题目表决定；模板槽位映射与 `expected_score` 自动求和属后续实现范畴，设计口径见 3.2。
- 每张卡选各自模板；模板 A 的槽位只出现在本卡题目，模板 B 同理，绑定表用 `(card_no, slot_key)` 复合键隔离。
- **印刷提示（后续实现时启用）**：扫描页需明示"卡面必须印卡型标识（卡号或条码），这是顺序扫描自动分卡的前提"，否则只能退回人工逐张拍。

### 3.2 槽位绑定按 (card_no, slot_key) 复合键

```
templates.regions[] 不变（slot_key + 归一化坐标）
exam_card_plan[card_no].bindings = {
  "P1_ESSAY":  <questionId>,   // 模板A
  "P2_SA_1_7": <questionId>    // 模板A
}
exam_card_plan[card_no=2].bindings = {
  "P3_SC_46_55": <questionId>, // 模板B
  "P4_TRANS":    <questionId>
}
```

**校验（扫描页选模板/开始识别时阻断）**：
- 每个 `question_id` 恰好出现在一张卡的 `bindings` 中，不重不漏；
- AI 开启时，该卡内所有主观题都有槽位；身份锚点、得分栏每张卡都要有（缺卡判定需要读卡号）；
- 一张卡上的 `Σ per_score == 该卡 expected_score`，全部卡的 `Σ expected_score == exam.full_score`。

**为什么槽位要按卡隔离**：模板 A、B 都可能有名为 `SLOT_NAME` 的锚点；若绑定表不区分卡，同名槽位会互相覆盖，导致卡2 的题目被配准到卡1 的模板上。复合键 `(card_no, slot_key)` 消除歧义。


## 4. 分数计算：记在卡上，汇总按答卷

### 4.1 三层计算

1. **每题分**：`score_items.final_score`，记在 `(sheet_id, question_id)`。AI 草稿与教师确认分并存，教师分为准。
2. **卡小计**：`Σ final_score where sheet_id = 该卡`，上限 `card_plan.expected_score`。
3. **答卷总分**：`exam_attempt.total_score = Σ 本 attempt 下所有 sheet 的 score_items`。这是学生成绩的唯一权威值，发布时冻结进快照。

派生关系：`exam.total / statistics` 全部从 `exam_attempt.total_score` 聚合，不再从 `sheets` 或 `score_items` 直接统计人数与成绩。

### 4.2 身份归组：把多张卡认到同一考生

移除本地 OCR 后，身份不靠读图，靠**采集时的显式标识**：

- **首选**：文件名/条码携带 `学号 + 卡号`，如 `20240101_C1.jpg`、`20240101_C2.jpg`；采集接口解析后写入 `attempt_id + card_no`。
- **备选**：高拍仪连续拍摄时，先选学生再按顺序拍卡1、卡2，前端把这些图归到同一 `attempt`。
- **兜底**：无名单模式下先生成临时 `attempt`，复核前教师手动绑定学生并合并卡；未绑定的卡不参与发布。
- 卡号识别失败（文件名无 `_C1/_C2`）→ 进入"待处理"，教师指定卡号后再入库，不猜。

### 4.3 物理采集与卡序归组（真实收卡流程）★

上面的"文件名带卡号"只在教师逐张改名/先选学生再拍时成立。**真实场景是**：学生考完把多张卡一起交给老师，老师按学生一摞一摞叠好，高拍仪连续进纸扫成一串图（`IMG_0001.jpg`…），文件名是设备生成的、不含任何卡号或学号。系统必须靠**卡面标识 + 卡方案声明的卡序**自动完成三件事：认卡型、切答卷、绑身份。

**三道识别题**

| 识别题 | 解法（按可靠性排序） | 落点 |
|---|---|---|
| ① 认卡型：这张是卡几 | a. 卡面角落印大号卡号/不同底色（本地视觉判定，最稳）；b. 角落条码/二维码（含卡号，最好含学号）；c. 版式匹配兜底：用各卡模板分别配准，得分高者为该卡型 | `sheets.card_no` |
| ② 切答卷：哪几张是一个人的 | 卡方案声明"每份答卷 = C1→C2→…"；扫描流中**每遇到一张卡1就开启新 attempt**，后续卡按方案卡序归入当前 attempt，直到下一张卡1 | `sheets.attempt_id` |
| ③ 绑身份：这份答卷是谁的 | a. 读卡面学号条码；b. 按切分顺序对名单（第1份=名单第1人，采集页可改）；c. 无名单先建临时 attempt，复核前手动绑定 | `attempt.student_id` |

**这三种解法（后续实现）设计为在「扫描答题卡」页显式配置**，字段先落到采集会话 `scan_sessions`，开始识别时快照进 `exam_card_plan`：

- `id_mode` = `printed | barcode | template`（认卡型方式）；
- `bind_mode` = `order | barcode | manual`（身份绑定方式）；
- `missing_policy` = `block | mark_absent`（缺卡兜底）；
- `card_order` 由卡行顺序隐式声明（卡号即扫描循环中的位置）。

采集会话与考试项目解耦：同一考试可分多次扫描（如补扫、分批发），每次会话保留自己的卡序与规则快照；`exam_attempt` 仍按考试项目聚合。

**为什么切卷用"遇卡1开新答卷"**：老师按学生叠卡，一摞内的顺序恒等于方案卡序（C1 在最上）。因此卡型序列天然是 `C1 C2 | C1 C2 | …`。遇到 C1 说明上一摞结束、新学生开始；这比"数满 M 张切一次"更稳健——中途夹一张广告页或漏扫也不会整体错位。

**卡面必须印卡型标识**：这是顺序扫描能自动分卡的前提，属于**印刷设计要求**，不是软件能凭空解决的。若卡面既无卡号又无条码、且两卡版式高度相似，则无法自动认卡，只能退回"先选学生再逐张拍"的人工模式。此约束要在「扫描答题卡」页的卡序配置区明确提示教师。

**扫描切分算法（服务端，伪代码）**

```
for img in scan_batch(按进纸顺序):
    card_no = identify_card_type(img, card_plan)   # 卡号/条码/版式配准
    if card_no is None: -> 待处理队列，人工指定，不猜
    if card_no == card_plan.first_card:            # 遇到卡1
        attempt = new_attempt(exam)                # 开新答卷
    attempt = current_open_attempt()               # 无则异常，进待处理
    if attempt.has_card(card_no):                  # 同一答卷重复卡号
        -> 疑似缺卡或顺序错乱，进待处理
    attach_sheet(attempt, card_no, img)            # 挂卡
# 收尾
for attempt in opened:
    missing = card_plan.cards - attempt.cards
    if missing: handle_missing(attempt, missing, missing_policy)
    bind_student(attempt, bind_mode, roster)       # 绑身份
```

**序列异常的自动发现**（不靠猜）：
- `C1 C1`：第二个 C1 前发生了缺卡（少了一张 C2）——按 `missing_policy` 处理；
- 首张不是卡1：批次开头不是完整一摞，进待处理；
- 末尾不成完整循环：最后一份缺卡，标 incomplete；
- 重复卡号：同一答卷内出现两张卡1，进待处理。

采集页需提供**切分结果人工核对**：展示切成几份、每份几张卡、分别是什么卡型，教师确认无误后再触发判分流水线；发现错位可手动调整卡归属后重跑。

### 4.3 缺卡处理

| 情况 | 处理 |
|---|---|
| 缺任意必需卡 | 该 `attempt.status=incomplete`，`missing_cards` 记录卡号，**阻断发布**，进待处理列表 |
| 确认缺考 | 教师标记缺考 → 该卡覆盖的题目 `final_score=0`（`source=absent`），写审计，状态转 complete |
| 补扫 | 上传同名卡（同 attempt + card_no）→ 覆盖该卡原图与切图、重算卡小计与答卷总分；若该卡已复核则回到 `reviewing` |
| 学生无名单且未绑定 | 临时 attempt 不参与发布统计，直到绑定 student_id |

**发布闸门**：全部 `exam_attempt` 均为 `reviewed`、所有卡的 `score_items` 均有教师确认分、无未处理的 `incomplete` → 允许 `POST /publish`，事务内冻结 `total_score` 并生成快照。发布后只读，修订走版本号 + 重新发布。


## 5. 队列、幂等与进度

- **幂等键**：从 `(sheet_id, stage)` 调整为 `(sheet_id, stage)` 不变——因为切图、OMR、模型判分本来就按单卡独立跑，多卡只是多几个 sheet 任务。答卷总分是同步派生，不进队列。
- **重扫单卡**：只重跑该 sheet 的任务链；`exam_attempt.total_score` 在卡复核后重算，不动其他卡。
- **进度接口**：`GET /api/exams/:id/progress` 返回
  - `expectedAttempts`（应到人数）、`completeAttempts`（卡齐人数）、`incompleteAttempts`（缺卡人数）、
  - `sheetCount / gradedCount / pendingReviewCount / lowConfidenceCount`（仍按卡统计）。
- **统计口径**：人数 = `exam_attempt` 数（= 学生数），不是 sheet 数；平均分/最高分/分数段均按 `attempt.total_score` 计算。


## 6. API 变更

| 方法 | 端点 | 用途 |
|---|---|---|
| `POST` | `/api/scans/sessions` | 扫描页：创建采集会话（exam_id + 卡序）；认卡/归人/缺卡规则待后续实现 |
| `GET/PUT` | `/api/scans/sessions/:id/card-plan` | 扫描页：读取/保存卡序（卡数、模板、绑定），整表覆盖 + 乐观锁 |
| `POST` | `/api/scans/sessions/:id/pages` | 扫描页：上传/追加答题卡页（本地切图前） |
| `POST` | `/api/scans/sessions/:id/recognize` | **后续实现**：认卡型 + 切卷 + 归人，返回 attempts |
| `POST` | `/api/exams/:id/attempts` | 采集：为一名学生创建答卷（或按名单预生成） |
| `POST` | `/api/exams/:id/sheets` | 采集上传：带 `attempt_id + card_no`（或由文件名解析） |
| `POST` | `/api/attempts/:id/mark-absent` | 缺考：标记某卡缺考，题目记 0 分 |
| `POST` | `/api/attempts/:id/rebind` | 身份兜底：重新绑定学生 / 合并临时 attempt |
| `GET` | `/api/exams/:id/attempts?filter=incomplete\|reviewed` | 按答卷维度列出（含每答卷的卡齐状态） |
| `GET` | `/api/attempts/:id/grading` | 答卷复核页：返回该生所有卡的分数、批注、缺卡状态 |

既有的 `/api/sheets/:id/*` 复核接口全部保留——复核操作仍是"按卡"进行，只是列表与汇总上移到 attempt 层。


## 7. 边界与取舍

- **为什么不让一个模板画所有卡**：双卡版式不同，强行塞进一个模板会导致区域错位；而且"一次圈选全场复用"的前提是同版式，卡1 与卡2 本来就不是同版式。
- **为什么总分派生而不是冗余存储后手动同步**：派生值避免卡重扫或改分后出现"总分没跟着变"的脏数据；发布时冻结快照即可满足不可变要求。
- **为什么 `student_id` 在 sheets 上冗余保留**：复核页常按卡展示学生姓名，冗余一列避免每次 JOIN attempt；写入时由服务端从 attempt 同步，不接受前端直传。
- **一卡多页（正反两面）**：按两张卡处理（`card_no=1a/1b`），各自模板；不引入"页"这一层，避免模型复杂化。
- **名单可选**：录入名单 → 预生成 N 名学生 × M 张卡的空卡占位行；未录入 → 采集时按需创建 attempt 与卡，发布前必须绑定学生且卡齐。


## 8. 对现有文档的改动摘要

- `backend-architecture.md`：`exams` 增加 `card_mode/card_count`；新增 `exam_card_plan`、`exam_attempt`；`sheets` 增加 `attempt_id/card_no/template_id`；分数约束与统计口径改为按 attempt。
- `wizard-flow-design.md`（v9）：向导精简为三步，**删除原步骤 3 卡方案**；汇总只保留"答题卡采集 / 分值归属"提示，创建后跳扫描页。
- 原型（v9.1）：`scr-wizard` 只剩三步；`scr-scan`「扫描答题卡」为三区：选考试项目 + 卡模板与卡序（默认一张卡行，可增删，**无预设**）+ 上传/高拍仪扫描 + 采集队列。已删除单/双/三卡预设、「③ 认卡与归人」配置区及相关 JS，队列去掉答卷/学生/识别状态；认卡归人后续实现。已落地。
