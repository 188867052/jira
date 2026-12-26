# AP-249 调研：Release 发布能否改为增量更新

> 需求：每次 release 实际变更很小，但每次都要上传约 50MB 的发布包，能否只传变化的部分？
> 调研方式：基于仓库现有发布脚本（`deploy/deploy.sh`、自动化发布脚本）与线上真实 release 产物（`release-ap248.tar.gz`，2026-12-26 15:03 发布）做体积与差异量化，并评估候选方案。

## 1. 结论摘要

**可以，而且收益很大。** 当前发布包 99% 以上的体积是「基本不变的后端自包含单文件运行时」，真正每次变化的只有前端静态资源与极少量应用文件：

| 指标 | 实测值 |
| --- | --- |
| 当前单次发布包（tar.gz） | **51,927,504 字节（约 49.5 MiB）** |
| 包内原始文件数 / 解压后大小 | 109 个 / 60,695,023 字节（agent-pilot 单文件 58,104,500 字节占 95.7%） |
| 仅后端单文件 `agent-pilot` 压缩后 | 约 50.7 MB（占整包 97.7%） |
| 仅前端 `wwwroot` 压缩后 | 约 1.19 MB（占整包 2.3%；其中 `assets` 约 0.63 MB） |
| 单次纯前端发布实际变化（如 AP-247 → AP-246、AP-246 → AP-248） | 34 个新增/替换的哈希化 chunk + 1 个变更的 `index.html`，**原始 1.91 MB，gzip 仅约 0.625 MB（占整包 1.2%）** |
| 后端源码未变时 `agent-pilot` 单文件 sha256 | 三次构建完全一致（`6d579823…60528`，.NET 确定性构建）→ 后端文件可 0 字节传输 |
| 单文件内 .NET 运行时占比 | 约 41.6 MB（58.1 MB 自包含单文件 vs 16.5 MB 框架依赖单文件） |

即：**纯前端改动按文件级增量只需传约 0.6 MB（降低约 98.8%，约 83 倍）；后端改动时通常也只需传 `agent-pilot` 单文件中的变化部分（改发布形态后约 1–2 MB）或整包 `agent-pilot`（当前形态约 50.7 MB，可配合二进制差分）。**

推荐落地顺序：

1. **P0（推荐立即做，成本低、风险小）**：保留现有自包含发布与 symlink 原子切换，把发布拆成「内容清单 + 仅传变更文件」的文件级增量同步（按 sha256 比对，旧 release 文件用硬链接复用）。
2. **P1（可选，进一步压低后端改动成本）**：把发布形态从「自包含单文件」改为「自包含多文件」或「框架依赖 + 服务器预装 ASP.NET Core Runtime 10」；前者后端变更只需传 `agent-pilot.dll`（约 0.78 MB）+ 变更依赖/前端，后者整包从 49.5 MiB 降到约 7.5 MiB。
3. **P2（可选兜底）**：对必须整包替换的二进制加 `zstd --patch-from` / bsdiff 二进制补丁，仅在前述方案仍不够时评估。

---

## 2. 现状拆解（实测）

### 2.1 当前发布包形态

- `backend/api/api.csproj` 设置了 `PublishSingleFile=true` + `EnableCompressionInSingleFile=true` + `-r linux-x64 --self-contained true`；
- 产物：`agent-pilot`（58.1 MB，内含 .NET 10 运行时 + 全部 NuGet 依赖 + 应用代码，已压缩）、`wwwroot/`（2.6 MB，Vite 构建产物，JS/CSS 文件名带内容哈希）、`Migrations/` SQL、`appsettings.json` 等；
- 发布流程：本地 `tar -czf` 整包（约 52 MB）→ `scp` 到服务器 `/tmp` → 远端解压到 `/opt/agent-pilot/releases/<REL>` → 切换 `current` 软链 → `systemctl restart agent-pilot` → `/api/health` 校验；
- 实测整轮发布耗时约 1.5–2.6 分钟（含本地打包、上传约 52 MB、远端解压、重启与健康检查）。

### 2.2 相邻两次发布的真实差异

对比相邻两次线上发布的完整 publish 目录（逐文件 sha256）：

| 发布对 | 新增文件 | 变更文件 | 删除文件 | 变化文件原始大小 | 变化文件 gzip |
| --- | --- | --- | --- | --- | --- |
| AP-247 → AP-246（纯前端） | 34（哈希 chunk） | 1（`index.html`） | 34（旧哈希 chunk） | 1,909,322 B | **625,240 B** |
| AP-246 → AP-248（纯前端） | 34（哈希 chunk） | 1（`index.html`） | 34 | 1,910,147 B | **624,831 B** |

- 两个区间内 `agent-pilot` 单文件 sha256 完全相同（`6d5798236b5f…a460528`），说明后端未改动时确定性构建产物逐字节一致，**文件级增量可完全跳过 50.7 MB 的后端单文件**；
- 静态资源使用内容哈希命名，构建后几乎所有路由 chunk 的引用路径都会变化，所以「变化的文件数」不多（约 35 个）但会把 `wwwroot/assets` 几乎整体替换；即使如此压缩后也只有约 0.63 MB，整包仅 1.2%。

### 2.3 体积构成

| 组成 | 原始 | gzip（tar.gz） | 备注 |
| --- | --- | --- | --- |
| `agent-pilot` 自包含单文件 | 58.1 MB | 50.7 MB | 其中 .NET 运行时约占 41.6 MB（约 72%）；其余为 EF Core、SqlClient、Redis、Swashbuckle 等依赖与应用 |
| `wwwroot/` | 2.6 MB | 1.19 MB | `assets` 1.9 MB（gz 0.63 MB）、`readme` 0.62 MB |
| 其它（Migrations、appsettings、pdb 等） | < 0.1 MB | 可忽略 | 少量 SQL / 配置 |
| **合计** | **60.7 MB** | **51.9 MB** | 109 个文件 |

### 2.4 改变发布形态后的体积（实测同版本源码）

| 发布形态 | 原始大小 | 文件数 | gzip | 说明 |
| --- | --- | --- | --- | --- |
| 自包含单文件 + 压缩（现状） | 60.7 MB | 109 | 51.9 MB | 每次整包 52 MB |
| 自包含多文件（`PublishSingleFile=false`） | 124 MB | 463 | 55.4 MB | 全量包体积相近，但运行时 DLL/SO 在发布间不变，增量只需传 `agent-pilot.dll`（0.78 MB）等变化文件 |
| 框架依赖多文件（`--self-contained false`） | 19 MB | 135 | 7.5 MB | 需服务器预装 ASP.NET Core Runtime 10 |
| 框架依赖单文件 | 16.5 MB | — | 7.5 MB | 需服务器预装运行时；单文件仍会整体变化 |

---

## 3. 候选方案对比

| 方案 | 单次传输量（前端改动） | 单次传输量（后端小改） | 实现成本 | 主要风险 | 评价 |
| --- | --- | --- | --- | --- | --- |
| A. 维持现状：每次传整包 | 52 MB | 52 MB | 0 | 无 | 简单但 99% 流量浪费 |
| B. 拆分产物 + 文件级增量（sha256 清单，只传变化文件，旧文件硬链接复用） | **约 0.6–0.7 MB** | 当前形态 ~50.7 MB（单文件变）；若配合 C 则 1–2 MB | 低（改发布脚本，约 1–2 小时） | 清单/删除处理错误、权限/软链细节 | **推荐 P0**：不动运行时、不动服务器环境，前端类发布收益 98%+，天然保留原子切换与回滚 |
| C. 改发布形态为自包含多文件或框架依赖 | 约 0.6–0.7 MB | **约 1–2 MB**（多文件）/ < 1 MB（FDD，但需装运行时） | 中（改 csproj/部署脚本，验证启动与发布目录） | 多文件 463 个文件解压/权限；FDD 需服务器安装并维护 ASP.NET Core Runtime 10 | 推荐 P1：与 B 叠加后任意类型发布都在 1–2 MB 内；自包含多文件无需新装运行时，更稳妥 |
| D. 二进制差分补丁（`zstd --patch-from` / bsdiff / xdelta3） | 约 0.6 MB（只 patch wwwroot 无意义，直接文件级即可） | 理论约 1–3 MB（压缩流偏移会影响压缩率，需实测） | 中高（需在服务器/本地准备工具、管理基线版本、patch 失败回退） | 跨多个版本需链式基线或固定基线；压缩后的单文件对二进制 diff 不友好；补丁应用失败/损坏风险 | 仅作 P2 兜底；不建议作为首选 |
| E. 容器镜像/分层复用（OCI layer） | 约 0.6 MB（上层静态资源层） | 约 1–2 MB（应用层） | 高（需要 Docker/容器运行时，当前是 systemd + 裸机目录） | 引入整套容器基础设施 | 仅从增量角度不值得，若未来整体容器化可顺带获得 |

补充说明：

- **静态资源哈希命名**让「每次前端发布约 34 个 chunk 全换名」。若想让增量更小，可将 `vite build` 的 chunk 哈希改为基于模块内容（Vite 默认已基于内容，但入口引用链变化会传导哈希），或把第三方大依赖（`xlsx` 862 KB、富文本编辑器 420 KB）拆成长缓存 vendor chunk；当前即使不优化也只有 0.63 MB，优先级低。
- **发布目录中 `appsettings.json`、`Migrations/*.sql` 也随包覆盖**：增量同步应保持与现状一致的全量语义（按清单校验/覆盖），避免线上配置漂移；`Migrations/*.sql` 有 SHA-256 校验与一次性执行机制，不能漏传。
- **完整性与原子性**：现有 `/opt/agent-pilot/releases/<REL>` + `current` 软链切换 + `systemctl restart` + `/api/health` 已具备原子切换与人工回滚能力，增量方案应完全沿用这套发布单元，只改变「新 release 目录如何被填充」。

---

## 4. 推荐方案（P0）设计要点

**核心思路：把「一个整包」改为「内容清单 + 缺失文件」，服务器按清单组装新 release 目录。**

1. 本地构建完成后，对新 release 目录生成清单 `manifest.json`：`{ path, size, sha256, mode }`（排除运行时临时文件；`appsettings.json`、`Migrations/`、`wwwroot/` 全部纳入）。
2. 用 `current` 指向的线上 release 目录清单做差集：得到 `added/changed`（需要上传的文件）和 `removed`。
3. 只打包 `added/changed` 文件上传（实测纯前端发布 gzip 约 0.63 MB；若后端未变，`agent-pilot` 因确定性构建 sha256 相同不会进入上传清单）。
4. 远端创建 `releases/<REL>/`：未变更文件优先从上一 release **硬链接**（`cp -al` / `ln`）复用（不占额外磁盘、保留历史版本可回滚），再解压上传的差异文件覆盖，按清单删除多余文件（或按白名单重建），校验每个文件 sha256 与清单一致。
5. 后续沿用现有流程：`chown agent-pilot` → 切换 `current` 软链 → `systemctl restart` → `/api/health` 校验 → 失败回滚到上一软链。
6. 兜底策略：`--full` 参数或清单缺失/校验失败时自动退回现有整包上传；保留最近 N 个 release 的硬链接快照即可回滚。

落地后预期：日常前端类发布 52 MB → 约 0.63 MB；典型「后端小改 + 前端构建」发布（配合 P1 自包含多文件）→ 约 1–2 MB；发布耗时中占比最大的上传与打包环节显著缩短。

## 5. 如果进一步做（P1 / P2）

- **P1 自包含多文件**：`PublishSingleFile=false` 后，运行时/第三方库文件（463 个文件中绝大多数）在各版本间逐字节不变，可被硬链接复用；只有 `agent-pilot.dll`（约 0.78 MB）、`SharedKit.dll`、`appsettings.json`、`Migrations/`、`wwwroot/` 会进入增量清单，且**不需要服务器安装新运行时**，建议优先于 FDD。
- **P1 框架依赖**：需要服务器安装并能持续升级 `aspnetcore-runtime-10.0`，整包可从 49.5 MiB 降到约 7.5 MiB；可与增量叠加（首次全量 7.5 MiB，之后约 0.6–1 MB）。若团队愿意维护服务器运行时，这是「包体积」最直接的改善。
- **P2 二进制补丁**：仅当必须维持自包含单文件且后端改动也要求极小流量时，再评估 `zstd --patch-from=<old> <new>`（或 bsdiff），把补丁应用到上一版本的 `agent-pilot` 后做 sha256 校验；需管理基线版本与失败回退整包。

## 6. 复现数据的方法

```bash
# 当前发布包体积与内容
ls -l release-*.tar.gz
tar -tzvf release-ap248.tar.gz | sort -k3 -nr | head

# 相邻发布目录差异（逐文件 sha256，统计新增/变更文件原始大小与 gzip）
python - <<'PY'
import os, hashlib, gzip
# 对比两个 publish 目录同名文件 sha256，汇总 added/changed/removed 及 gzip 后大小
PY

# 发布形态对比
dotnet publish backend/api/api.csproj -c Release -r linux-x64 --self-contained true -p:PublishSingleFile=false -p:EnableCompressionInSingleFile=false -o out-sc-multi
dotnet publish backend/api/api.csproj -c Release -r linux-x64 --self-contained false -p:PublishSingleFile=false -p:EnableCompressionInSingleFile=false -o out-fdd
```


---

## 7. 落地实现（P0，AP-249）

已按第 4 节 P0 方案完成发布流程改造：**保留自包含单文件发布、symlink 原子切换、`/api/health` 健康检查与历史 release 回滚机制不变**，只把「新 release 目录如何被填充」从「每次上传并解压 52 MB 整包」改为「内容清单 + 只传变化文件 + 远端硬链接装配 + 逐文件校验」。

### 7.1 新增与改动文件

| 文件 | 作用 |
| --- | --- |
| `deploy/release_manifest.py` | 纯标准库 Python 3 工具：`manifest` 为发布目录生成 `release-manifest.json`（逐文件 `path/size/sha256/mode`）与 `SHA256SUMS`；`diff` 对比线上清单输出新增/变更/删除与需上传字节数；`verify` 按清单校验目录（缺失、篡改、多余文件）。 |
| `deploy/stage-release.sh` | 远端 staging 组装脚本：`full` 解压整包；`incremental` 先解压差异包，再从未变更的基线 release **硬链接**复用其余文件，按 `SHA256SUMS` 清理旧文件并逐文件 `sha256sum -c` 校验。增量失败统一以退出码 **42** 退出，供上层回退整包。 |
| `deploy/install-server.sh` | 参数扩展为 `install-server.sh <archive> <release_id> <port> [full\|incremental] [base_release_id]`（缺省 `full`，向后兼容）；staging 组装委托给 `stage-release.sh`，失败时清理 staging 并原样透传退出码（42 → 回退整包）。 |
| `deploy/deploy.sh` | 默认走增量：publish 后生成清单 → 通过 SSH 读取 `current` release 的清单 → `diff` → 只打包变化文件上传 → 远端以 `incremental <base_id>` 安装；增量失败（rc=42）**自动回退整包重传**。`--full` / `DEPLOY_FULL=1` 强制整包；`DEPLOY_INCREMENTAL_MAX_BYTES`（默认 32 MiB）超过阈值直接整包。 |
| `deploy/deploy.ps1` | 与 `deploy.sh` 等价的 PowerShell 实现：`-Full` 强制整包，机器上有 Python 3 时走同样的清单/差集/增量上传与 42 回退；没有 Python 时自动整包上传（不新增硬依赖）。 |
| `deploy/tests/test_release_manifest.py` | 清单生成、差集统计、校验（缺失/篡改/多余文件）、非法清单/路径穿越等 7 个单元测试。 |
| `deploy/tests/test_incremental_stage.sh` | 组装场景测试：全量 → 增量（硬链接复用、变更覆盖、删除旧文件、逐文件校验、基线不被改写）→ 6 种失败回退（无基线清单/基线目录不存在/差异包被篡改/差异包缺清单 → rc=42，损坏整包与未知模式 → rc=1）。 |
| `deploy/tests/run.sh` | 本地一键测试入口（不需要服务器与 root）。 |

### 7.2 增量发布流程

1. `npm run build` + `dotnet publish` 到本地 `artifacts/linux-x64-<REL>`；
2. `python3 deploy/release_manifest.py manifest --dir <publish>` 生成 `release-manifest.json` 与 `SHA256SUMS`（这两个文件本身不进清单，避免自引用）；
3. 通过 SSH 读取 `/opt/agent-pilot/current/release-manifest.json` 与当前 release 名，`diff` 得到 `added/changed/removed` 与 `changedBytes`；
4. 只把 `added + changed` 文件与新的 `release-manifest.json`、`SHA256SUMS` 打成 tar.gz 上传（`tar -czf ... -C publish -T changed.txt release-manifest.json SHA256SUMS`）；
5. 远端 `install-server.sh ... incremental <base_id>` → `stage-release.sh`：解压差异包 → 其余文件从基线 release **硬链接**（`ln`）→ 删除不在新 `SHA256SUMS` 中的旧哈希资源 → `sha256sum --quiet -c` 逐文件校验 + 文件数核对 → 原有 `chmod/chown` → `mv` 到 `releases/<REL>` → 切换 `current.next`/`current` → 重启 → `/api/health`；
6. 旧 release 文件在硬链接下共享 inode，后续发布只会新建文件/链接，不会改写旧文件内容，因此历史版本仍可回滚；`KEEP_RELEASES` 清理旧目录只减少链接计数，不影响当前版本。

### 7.3 回退与边界

- **强制整包**：`deploy/deploy.sh --full`、`DEPLOY_FULL=1`、`deploy.ps1 -Full`；
- **自动回退**：线上 release 还没有清单（首次升级或旧流程发布）、拉取/解析基线清单失败、差异变化体积超过 `DEPLOY_INCREMENTAL_MAX_BYTES`（默认 32 MiB，后端 `agent-pilot` 单文件变更约 50 MB 会直接走整包）时，客户端直接使用整包；远端增量前置条件不满足或校验失败（rc=42）时，客户端自动重新打整包并重跑一次全量安装；
- **安全校验**：`release-manifest.json` 校验 schema/路径（拒绝绝对路径、`..`、重复项、调换的 sha256）；`stage-release.sh` 增量模式下逐文件 SHA-256 校验、核对文件总数（清单行数 + 2）、校验 `agent-pilot` 与 `wwwroot/index.html` 存在；失败不会动 `current`；
- **未改变的行为**：服务端口、systemd 单元、env 同步、SSO 配置、迁移执行、健康检查、旧 release 保留策略均与改造前一致。

### 7.4 验证结果

本地测试（`bash deploy/tests/run.sh`）：

- Python 单测 7/7 通过；场景测试 12 项断言全部通过（含 6 种失败回退均返回预期退出码）。

真实产物干跑（用线上相邻两次纯前端发布目录 `AP-247` → `AP-248`，不上传不部署）：

| 指标 | 结果 |
| --- | --- |
| 清单：旧 / 新文件数 | 99 / 99（`agent-pilot` 单文件 sha256 相同） |
| 差集 | 新增 34（哈希资源）+ 变更 1（`index.html`）+ 删除 34 + 未变 64 |
| 变化文件原始字节 | 1,910,147 B |
| 整包 `tar.gz`（AP-247） | 51,933,800 B |
| 增量 `tar.gz`（只含变化文件 + 清单/校验和） | **632,346 B（约 0.60 MiB，为整包的 1.22%，约 82 倍差距）** |
| 远端式增量组装结果 | 与真实 AP-248 发布目录 `diff -r` 逐字节一致 |
| `agent-pilot` 复用方式 | 硬链接复用（与基线同 inode，0 字节传输） |
| 基线 release（AP-247） | 增量组装后仍通过自身清单校验，未被污染 |

复现命令：

```bash
# 1) 单元测试 + 场景测试
bash deploy/tests/run.sh

# 2) 真实产物干跑（示例：分别指向旧的 publish 目录与新的 publish 目录）
python3 deploy/release_manifest.py manifest --dir /path/to/old
python3 deploy/release_manifest.py manifest --dir /path/to/new
python3 deploy/release_manifest.py diff --base /path/to/old/release-manifest.json \
  --new /path/to/new/release-manifest.json --out-list /tmp/changed.txt
tar -czf /tmp/delta.tar.gz -C /path/to/new -T /tmp/changed.txt release-manifest.json SHA256SUMS
bash deploy/stage-release.sh full /path/to/full-old.tar.gz /tmp/rel/old
bash deploy/stage-release.sh incremental /tmp/delta.tar.gz /tmp/rel/new /tmp/rel/old
python3 deploy/release_manifest.py verify /tmp/rel/new --manifest /tmp/rel/new/release-manifest.json
```

### 7.5 使用方式

```bash
# 默认增量发布（首次上线或基线无清单时自动整包，后端大改超过阈值时自动整包）
bash deploy/deploy.sh

# 强制整包（等同于改造前的发布行为）
bash deploy/deploy.sh --full

# PowerShell（Windows）
./deploy/deploy.ps1            # 有 Python 3 时自动增量
./deploy/deploy.ps1 -Full      # 强制整包
```

后续 P1（自包含多文件 / 框架依赖）与本方案叠加后，后端改动也可压到约 1–2 MB；P0 落地后清单格式与 `stage-release.sh` 无需改动即可直接受益。

---

## 8. P1 落地：发布形态改为「自包含多文件」

**背景**：P0 上线后纯前端改动已能走文件级增量（约 0.6 MB），但发布产物仍是「自包含单文件」——整个 .NET 运行时、依赖与应用打进一个 `agent-pilot`（约 58.2 MB）。后端任意一行 C# 改动都会让这个单文件整体变化，变化量约 60 MB 超过 `DEPLOY_INCREMENTAL_MAX_BYTES`（32 MiB），`deploy.sh` 只能整包上传约 49.6 MB。AP-254（Release 日志新增「网站不可用时间」列）就是首个含后端改动的发布：Release 日志 `20261226T130949Z` 包大小 49.6 MB，管理员反馈「为什么又变成 49.6 MB 了」。

**改动**（`backend/api/api.csproj` Release 配置）：

- 去掉 `PublishSingleFile` / `EnableCompressionInSingleFile` / `IncludeNativeLibrariesForSelfExtract`，改为自包含多文件发布（`dotnet publish -c Release -r linux-x64 --self-contained true`）；
- 保留 `DebugType=none`、`DebugSymbols=false`（不产出 .pdb）与 `SatelliteResourceLanguages=en`（仅英文卫星程序集）；
- 发布脚本（`deploy/deploy.sh`、`deploy/deploy.ps1`、`deploy/stage-release.sh`、`deploy/install-server.sh`）与清单格式**无需任何改动**：清单/差集/硬链接复用/逐文件校验/原子软链切换/rc=42 回退全部按文件粒度工作。

**实测（同版本源码）**：

| 指标 | 自包含单文件（改前） | 自包含多文件（改后） |
| --- | --- | --- |
| 发布目录文件数 | 102 | 467 |
| 解压后大小 | 60.8 MB | 129.1 MB |
| 整包 tar.gz | 52,049,397 B（49.6 MB） | 55,501,413 B（53.0 MB） |
| 后端小改（新增一个常量）变化的文件 | `agent-pilot` 58,224,488 B（整包 49.6 MB） | 仅 `agent-pilot.dll` 820,224 B |
| 对应增量归档 | —（整包 49.6 MB） | 328,615 B（约 321 KB，约为整包的 0.6%） |
| 前端改动 | 约 0.6 MB（不变） | 约 0.6 MB |

**结论**：多文件形态下，运行时 DLL/SO 在相邻发布间逐字节不变（sha256 相同 → 硬链接复用、0 字节传输），后端改动只需传变化的 `agent-pilot.dll` 等应用文件（约 0.3 MB 量级），前端改动仍是约 0.6 MB；代价是发布目录由 102 个文件 / 60.8 MB 变为 467 个文件 / 129.1 MB、首次整包 55.5 MB（与单文件 52.0 MB 基本持平）。从单文件切换到多文件的那一次发布所有文件都会变化，仍是整包上传，此后所有类型改动均走增量。
