# 安全研究模式

[English](DEFENSIVE-LAB.md) | [简体中文](DEFENSIVE-LAB.zh-CN.md)

在本机项目对话里输入 `/lab` 并按空格。选择按钮只会填好草稿。发送后在本机核对一次性申请，拒绝或取消会终止本次检查。这个入口不会创建定时任务、自动重试或复用授权。原有对话的持续值守设置保持不变。

## 单次离线 MCP 检查

- `/lab mcp sample` 使用内置的合成清单。可以先用它检查 Docker 和交互流程。
- `/lab mcp inventory @0/lab-inventory.json` 检查第一个项目文件夹中指定的脱敏清单。多文件夹项目可以改用相应的编号和子目录，如 `@1/reviews/lab-inventory.json`。
- 这两条命令由本机直接调度，不调用对话模型。授权只覆盖这一份输入、镜像和检查程序。命令及汇总会保留在本机对话中，文件内容不会写入回复。请勿把敏感信息写在命令或路径中。
- 原有的自然语言 `/lab` 仍可请求容器自检、合成样例和指定的 package.json、tsconfig.json 检查。解释这些常规请求时会使用会话模型。请勿在请求中粘贴秘密。

### 示例文件

保存为 UTF-8 严格 JSON，最多 128 KiB，不使用链接。用编号代替实际名称和地址。不得包含账号、密钥、原始证据或自由文本。

```json
{
  "assets": [{ "id": "A1", "ownerAssigned": true, "inScope": true, "reviewed": false }],
  "findings": [
    { "id": "F1", "asset": "A1", "severity": "medium", "state": "fixed", "verified": false }
  ],
  "evidence": [{ "finding": "F1", "redacted": true, "integrityChecked": true }],
  "credentials": [{ "asset": "A1", "storage": "vault", "rotated": true }]
}
```

资产编号为 A1 至 A999999，发现编号为 F1 至 F999999。每类编号唯一，引用必须存在。四个数组都需填写，除资产外可以为空。

| 字段                 | 接受的值或上限              |
| -------------------- | --------------------------- |
| assets               | 1 至 500 条                 |
| findings 和 evidence | 各最多 1000 条              |
| credentials          | 最多 500 条，仅声明存储状态 |
| severity             | low、medium、high、critical |
| state                | open、fixed、accepted       |
| storage              | vault、plaintext、unknown   |

统计只反映清单声明。比如 verified 表示填表人声明已经复验。系统不会访问资产、校验真实口令或自动签署验收结论。

## 研究工作区

在本机项目对话里输入 `/lab `，点「研究工作区」，从操作列表中选择表单。选项只会填入草稿。一次只发送一条，核对申请后在本机确认。工作区指令由本地程序直接处理，无须消耗对话模型额度。指令和结果会显示在对话中，请仅使用匿名编号和不含敏感信息的路径。

第一次可以先核对环境，再从空清单开始。下面每一行都要单独发送。

```text
/lab workspace status
/lab workspace create W1
/lab workspace asset W1 A1 yes yes no service
/lab workspace finding W1 F1 A1 medium open no config
/lab workspace report W1
/lab workspace export W1 md
```

如果已经准备了示例清单，可直接执行 `/lab workspace import W2 @0/lab-inventory.json`。同一工作区再次导入会把整个清单作为新版本，保留旧版本。不会自动导入旧工具的数据。资产、发现及状态来自使用者的登记。整改分数用于排序，不能代替验收。

### 权限和保存

在「设置 → MCP → 研究工作区授权上限」选择停用、仅查看、查看和修改、查看修改及导出。默认开放三类操作，每次仍由本人确认。不能通过自动审批、记住授权、定时任务、手机、子代理或普通 MCP 进入。停用工作区不影响单次 MCP 样例、其他连接和正常值守。

- 工作区按当前项目和对话共同划分。不同对话中的 W1 互不共享。版本保存在本机 Amadeus 数据库的独立表中，与主库一起备份。归档保留数据，物理删除对话或项目记录时清除对应版本。它不是独立加密存储，请勿填入秘密。
- 每个项目对话最多 32 个工作区，总计 1024 版、32 MiB。每个工作区最多 256 版、12 MiB，单版最多 128 KiB。每次修改追加版本，归档和恢复也占用版本。建议达到上限前先导出 JSON。
- 申请绑定操作、输入和版本。输入在审批期间变化、容器自检未通过、回执与匿名清单不一致或清理失败时，不提交新版本。工作区没有常驻服务，不调用旧程序。空清单与环境检查只运行隔离自检，含资产的清单还会调用内置离线 MCP 统计并与本地结果对照。
- 只有在原本机对话中明确点击才能下载，5 分钟内一次有效。工作区版本变化或服务重启后失效。下载时再次校验当前权限。文件包含匿名明细，下载后由用户管理。需要重新导入时把导出的 JSON 放到项目内，文件名改为 `lab-inventory.json`。Markdown 和 CSV 用于查阅。

### 操作速查

下表省略前缀 `/lab workspace `。编号分别使用 W1 至 W9999、A1 至 A999999、F1 至 F999999，状态标记为 yes 或 no。

| 操作示例                                                    | 用途                                                                           |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `status`、`list`、`show W1`                                 | 核对隔离环境与权限、列出当前对话的工作区、查看概览                             |
| `create W1`、`import W1 @0/lab-inventory.json`              | 新建空工作区或整版导入                                                         |
| `asset W1 A1 yes yes no service`                            | 新增或更新资产。依次登记有负责人、在范围内、已复核和可选类别                   |
| `finding W1 F1 A1 high open no config`                      | 登记发现编号、关联资产、严重性、状态、复验标记和可选类别                       |
| `update W1 F1 fixed yes`                                    | 更新发现状态与复验标记                                                         |
| `attest W1 F1 yes no`                                       | 追加证据是否已脱敏、是否已校验完整性的声明，不接收原始证据                     |
| `credential W1 A1 vault yes`                                | 登记或更新存储方式、轮换状态。若导入时同一资产有多条记录，须整版更新以避免歧义 |
| `link W1 A1 A2 depends-on`、`graph W1`                      | 添加关系并查看关系表和图                                                       |
| `assets W1`、`findings W1`、`evidence W1`、`credentials W1` | 分页查询，每页 20 条。包括 graph 在内均可指定编号和页码，如 `findings W1 F1 1` |
| `score W1`、`report W1`、`export W1 md`                     | 查看整改优先级、摘要和首页明细、导出全量结果。格式可选 md、csv、json           |
| `timeline W1`、`compare W1 1 3`、`rollback W1 1`            | 查看历史、比较两个版本、从较早版本新建当前版                                   |
| `archive W1`、`restore W1`                                  | 归档或恢复。归档后可查看时间线，恢复后再操作                                   |

资产可选 kind 为 service、library、device、application、other。发现可选 category 为 config、dependency、identity、data、process、other。清单还可包含最多 500 条 links，例如 `[{"from":"A1","to":"A2","kind":"related"}]`。两端资产必须存在且互异，related 为无向关系，depends-on 与 contains 有方向。重复关系会被拒绝。

## 安全边界

宿主先检查清单格式和引用关系，去掉所有编号。临时容器只接收布尔标记和固定程序。它用非 root 身份执行，关闭外网，撤销额外能力，使用只读根文件系统和临时工作区，不挂载项目目录或 DSH 数据库。容器内通过标准输入输出执行一次固定 MCP 检查。容器检查未通过时不启动检查子进程。

需要本机 Docker 和预先安装的 `node:24-bookworm-slim`。系统不自动拉取镜像，不会退回宿主运行。检查依赖本机受信任的 Docker 引擎、镜像和应用文件。容器自检结果不能保证任何第三方程序都能安全执行。

历史 labOnly 连接及保留的旧研究服务会隔离保留。普通工具、资源、提示、授权登录和后台恢复均不连接这些服务。已有的第三方脚本不参与离线服务的实现。此限制适用于 Amadeus 的 MCP 接入通道，不会修改操作系统对独立应用的权限。不要把未经审查的程序当普通宿主 MCP 重新导入。
