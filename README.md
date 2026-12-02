# 辅助器具服务站

供基层服务站办理器具适配与借用。受理人员登记申请，评估人员录入尺寸和承载需求，库管检查设备，工作人员可以用一笔预约同时锁定器具与试配时段。试配完成后登记交接回单。归还后的器具需通过检查才能再次预约。已发出停用通知的器具在退回后留在维修区，主管解除通知后还需由库管复检。

## 运行

需要 Node.js 22 或更高版本。构建环境用锁文件安装依赖，执行 `npm run build` 后以 `npm start` 启动服务。服务默认只监听 `127.0.0.1:8080`。

- `STATION_STAFF_FILE` 指向部署者提供的 JSON 数组。每项有 `id`、`station`、`role` 和 `token`；同站编号唯一，令牌由部署者安全生成和保管。角色为 `intake`、`assessor`、`stock`、`dispatch`、`supervisor`。
- `STATION_JOURNAL` 指向站点数据文件，默认 `var/station.json`。将文件放在服务账户独占的本地磁盘上。一个数据文件由一个进程持有，运维时应使用一致的文件路径。
- 除 `GET /health` 外，各路径要求 `Authorization: Bearer …`。令牌绑定站点和角色，业务记录按站点隔离。

## 操作

所有写入使用 `POST /commands/<操作名>` 和 JSON 请求体。每个请求携带客户端生成的 `requestId`。同一工作人员以相同编号重试同一请求时收到原回执。带版本号的操作必须使用当前记录版本，冲突时重新读取业务记录。时间统一使用含毫秒的 UTC ISO 格式。创建申请和器具时的内部编号与实际交接回单编号可以分别管理。

| 业务 | 操作 | 主要字段 |
| --- | --- | --- |
| 受理申请 | `openCase` | `id`、`applicant`（`reference`、`contactChannel`、`district`）、`requestedKind`、`priority`、`targetAt` |
| 记录评估 | `assess` | `caseId`、`caseVersion`、`profile`（`kind`、`minWidthMm`、`maxWidthMm`、`loadKg`、`requiredFeatures`）、`evidence` |
| 登记与检查 | `registerAsset`、`inspect` | 登记时提供 `id`、`serial`、`kind`、`widthMm`、`loadKg`、`features`。检查时提供 `assetId`、`assetVersion`、`passed`、`note`。 |
| 开放时段 | `addSlot` | `id`、`specialist`、`kinds`、`startsAt`、`endsAt` |
| 办理预约 | `reserve` | 申请、器具和时段的编号及版本，即 `caseId`、`caseVersion`、`assetId`、`assetVersion`、`slotId`、`slotVersion`。 |
| 试配和交接 | `fit`、`handover` | 试配记录结果 `satisfactory` 和依据 `evidence`；交接记录 `serial`、`dueAt` 和 `receipt`。两者均携带申请编号和版本。 |
| 归还和清点 | `acceptReturn`、`clearReturn` | 归还核对 `serial`，登记 `receipt` 和 `condition`。清点填写 `passed` 和 `note`。 |
| 停用和解除 | `withdrawAsset`、`clearWithdrawal` | `assetId`、`assetVersion`、`notice`、`reason` |
| 修改、转介和释放 | `correctCase`、`redirect`、`release`、`expire`、`cancelFitting` | 携带申请编号和版本。修改填新截止时间、优先级、联系渠道和原因。转介填接收站与原因。取消与释放记录原因。 |
| 纸质交接补登 | `submitPaperSlip`（别名 `registerPaperHandover`、`backfillPaperHandover`、`submitPaperHandover` 等） | 工作人员（`dispatch`/`supervisor`）填 `id`、`paperReceipt`（纸单编号，也接受 `receipt`）、`occurredAt`（实际发生时间，也接受 `at`）、`serial`（或 `assetId`），可选 `caseId`、`dueAt`、`note`、`evidence`、`docKind`（`handover`/`return`，默认 `handover`）。提交后纸单为 `pending`，并自动给出 `issues`（`before_fitting`、`return_before_handover`、`handover_after_return`、`custody_overlap`）与可核对的申请/试配/保管段 `matches`。 |
| 主管核对纸单 | `confirmPaperSlip`（别名 `verifyPaperSlip`、`confirmPaperHandover`、`reviewPaperSlip` 等）、`rejectPaperSlip` | 仅 `supervisor`。填 `paperId`（或 `paperReceipt`）、`paperVersion`、`reason`；`decision` 为 `confirm`（默认）或 `reject`。确认时可带 `occurredAt`/`dueAt` 写入主管核实后的时间。系统按器具、申请与试配历史重新校验顺序与保管重叠；不通过返回 `before_fitting`/`ordering_conflict`/`custody_overlap` 且纸单维持 `pending`，现行借条与器具安排不变。 |
| 公布月报 | `publishMonthlyReport`（别名 `publishMonthly`、`publishReport` 等） | 仅 `supervisor`。填 `month`（`YYYY-MM`）或对齐整月的 `from`/`until`，可选 `id`、`note`。同一站同一月只能发布一次；发布时把当时的完整办理报表作为不可变 `report` 冻结为发布原件，并记录 journal 序列。 |

纸单编号在同站内唯一：已确认或待核对的纸单不能再用线上 `handover`/`acceptReturn` 重复录入；同一纸单编号若已对应某条线上交接/归还回单，再次提交会被识别为对该事件时间的**更正**，由主管确认后改写那条记录的实际时间。已确认纸单有三种效果，查询中以 `effect` 区分：`live-loan`（补登完成了仍在 `fitting` 的当前申请，案件转为 `on-loan`、器具转为 `on-loan`，`/custody` 借条与 `/exceptions` 催还/逾期按实际时间和 `dueAt` 重算）、`time-correction`（更正已有案件交接/归还时间，只升案件版本，不动器具状态；已再借出的器具仍归新单）、`historical`（纯历史纸单事实，只入纸单台账与月报差异，不改动当前案件/器具）。

每次确认生成一条不可变的确认记录 `PaperConfirmation`（含 `fact` 前后时间与 `monthDeltas`）和若干 `ReportDifference`；时间更正跨月底时，旧月的减项与新月的增项共用同一个 `confirmationId`。差异按实际交接/归还月份归属；已发布原件永不被后续确认改写。

器具类别为 `walker`、`wheelchair`、`bathing-chair`，优先级为 `routine` 和 `urgent`。本服务保存工作人员提交的适配参数，具体参数由站点人员确定。

## 查询与检查

`/desk` 按角色给出待办，`/cases/<id>` 查看申请，`/cases/<id>/plans` 查看适配候选，`/schedule/preview` 用当前库存与时段生成排班预览。预览不占用资源，预约通过写入命令确认。`/stock` 和 `/stock/capacity` 查看器具状态及数量，`/calendar?from=…&until=…` 查看时段，`/exceptions` 查看逾期与待检查记录。`/custody` 按回单追踪交接和归还，`/custody/receipts/<id>` 按编号查询（也能查到已登记的纸单）。主管可回查申请或器具记录，以及 `/reports/activity?from=…&until=…` 的办理变化。报表区间左闭右开，当前待办按当前已提交数据计算。

纸质补登与月报更正的查询：`GET /paper-slips`（别名 `/paper-handovers`）列出纸单，支持 `status`、`docKind`、`month`、`receipt` 过滤；`GET /paper-slips/<id>` 返回纸单、核对候选 `matches`、确认记录与差异；`GET /paper-receipts/<编号>` 按纸单编号查询。`GET /reports/monthly` 列出已发布月报，`GET /reports/monthly/<id>` 返回冻结的发布原件 `publication.report`（同体还有 `original`、经确认差异 `differences` 与按当前数据重算的 `current`）。`GET /reports/differences`（别名 `/reports/corrections`）按 `month`、`publicationId`、`confirmationId`、`paperReceipt` 查询经确认差异；`GET /confirmations/<id>` 返回一条确认记录及其跨月增减，`GET /confirmations` 列出确认记录。所有新记录都在同一期刊日志中，服务关停重开后可按原编号核对。

执行 `npm test` 检查业务边界及冲突处理。完成构建后，`npm run accept` 使用临时站点数据走一遍 HTTP 流程，核对预约、停用、退回、纸质补登与月报差异，以及关停重开后的回执和可回查结果。
