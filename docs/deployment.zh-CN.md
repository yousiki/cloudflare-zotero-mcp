# 部署指南

[English](deployment.md) | **简体中文**

本文补充 [README](../README.zh-CN.md) 快速开始之外的全部细节：Origin、KV 命名空间和
AI Search 实例如何创建，哪些参数可配置，以及如何通过 GitHub Actions 部署发布版本。

## 唯一稳定的 Origin

OAuth issuer 和 RFC 8707 token audience 都由请求到达的主机名派生，因此一个 token 只对签发它的
Origin 有效——这就是为什么 `workers_dev` 和预览 URL 被关闭，也是为什么主机名是一个部署时参数
（`ZOTERO_MCP_DOMAIN`）而不是写在 `wrangler.jsonc` 里的值（wrangler 不会在其中展开环境变量）。

部署脚本同时配置域名和必需的 Worker 变量 `ZOTERO_MCP_DOMAIN`。直接部署需传入
`--var "ZOTERO_MCP_DOMAIN:$ZOTERO_MCP_DOMAIN"`，与公开主机名一致。只有本地回环地址
可省略此变量。原生 MCP 客户端可以不带 Origin，浏览器 MCP 请求与授权表单须同源。

不想拥有自己的域名？在 `wrangler.jsonc` 中设置 `"workers_dev": true`，用
`bun x wrangler deploy --var "ZOTERO_MCP_DOMAIN:zotero-mcp.<subdomain>.workers.dev"` 部署，并全程使用 `https://zotero-mcp.<subdomain>.workers.dev`
作为 Origin。两种方式只能启用其一。

## 资源自动创建

两个 KV 命名空间和 AI Search 命名空间在首次部署时创建，KV id 会被写回
`wrangler.jsonc`。如果你的账户里已有名为 `zotero-mcp-OAUTH_KV` 或 `zotero-mcp-CACHE_KV`
的命名空间，创建会以错误 10014 失败；此时把已有的 `id` 填入 `wrangler.jsonc` 即可。

**没有任何东西需要手工创建。** `zotero-mcp` AI Search 命名空间由 wrangler 在部署时创建，
由 `AI_SEARCH_INSTANCE` 命名的实例则由首次同步按 `src/core/search/aisearch.ts` 中的配置创建：
RRF 融合的混合检索、embedding 模型、重排序器、512 token 分块以及两个自定义元数据字段都声明在
代码里，而不是在控制台里点出来的。这段代码只会*创建*实例，从不更新已有实例——因为改动
`custom_metadata`、embedding 模型或分块设置会重建整个库的索引，这不是 cron 任务应该背着你做
的事。因此改动其中任何一项都意味着删除实例，让下一次同步按新配置重建。

正因为如此，旧版本 worker 创建的实例会保留旧的分块设置，而更小的 `chunk_size` 会把每个条目
拆成比查询预算更多的分块——搜索结果会莫名变少，却看不出哪里坏了。每次同步都会比较两者并报告
差异：`zotero_reindex` 把它作为 `warning` 返回，定时任务把它写进日志。看到它就删除实例，让
下一次同步重建。

## 选择文献库

`ZOTERO_LIBRARY_ID` 是可选的——服务器会向 Zotero 询问 API key 属于哪个库。只有群组库才需要
设置它（连同 `ZOTERO_LIBRARY_TYPE=group`）。注意 **Zotero 不支持群组库的 WebDAV 文件同步**，
因此文件操作只对个人库有效。

## 可选变量

在 `wrangler.jsonc` 中设置，出厂值如下：

| 变量 | 默认值 | 用途 |
|---|---|---|
| `CONTACT_EMAIL` | 未设置 | CrossRef 和 OpenAlex 的 polite-pool 访问 |
| `AI_SEARCH_INSTANCE` | `zotero-items` | AI Search 实例名 |
| `EMBEDDING_MODEL` | `@cf/baai/bge-m3` | Workers AI embedding 模型 |
| `RERANKING_MODEL` | `@cf/baai/bge-reranker-base` | Workers AI 重排序模型 |
| `SYNC_BATCH_LIMIT` | `100` | 每次语义索引同步处理的条目数 |
| `AUTH_USERNAME` | 未设置 | OAuth 登录页的可选用户名 |

## 通过 GitHub Actions 部署发布版本

发布 GitHub Release 会通过 [release 工作流](../.github/workflows/release.yml)部署对应的 tag；
推送到 `main` 不会部署任何东西。整条流水线无需人工介入即可自动追新：

| 时间（北京时间） | 发生什么 |
|---|---|
| 每天上午 | Renovate 把 minor/patch 更新合成一个 PR，大版本各开一个 PR；[CI](../.github/workflows/ci.yml) 通过后由 Renovate 自动合并。 |
| 周二 10:00 | [Auto release](../.github/workflows/auto-release.yml) 校验 `main`；若上次发布后有新提交，就升版本号（有 `feat` 提交升 minor，否则升 patch）、发布 Release 并部署。 |
| 每次部署 | 在 tag 上重新跑检查，部署 Worker，直到线上 `/health` 返回 200、`/mcp` 返回 OAuth 401 才算成功。 |

想立刻发布 `main`，在 Actions 页手动运行 **Auto release**。要回滚，在旧 tag 上手动运行 **Release**。

在
**Settings → Secrets and variables → Actions** 下添加以下仓库或 `production` 环境 secrets：

| GitHub secret | 值 |
|---|---|
| `CLOUDFLARE_ACCOUNT_ID` | 拥有该 Worker 和域名的 Cloudflare 账户 ID |
| `CLOUDFLARE_API_TOKEN` | Wrangler 使用的受限 Cloudflare API token |
| `ZOTERO_MCP_DOMAIN` | 裸主机名，例如 `zotero-mcp.example.com` |
| `ZOTERO_API_KEY` | 具有读写权限的 Zotero API key |
| `WEBDAV_URL` | Zotero 中配置的 WebDAV 根地址；会自动追加 `/zotero` |
| `WEBDAV_USERNAME` | WebDAV 用户名 |
| `WEBDAV_PASSWORD` | WebDAV 密码 |
| `AUTH_PASSWORD` | 保护 OAuth 授权页的长密码 |

用 Cloudflare 的 **Edit Cloudflare Workers** 模板创建 API token，并把账户和 zone 资源限制到
本部署。该 token 需要能编辑 Workers 脚本、在首次部署时创建两个 KV 命名空间和 AI Search
命名空间，并把 Worker 绑定到自定义域名。不需要预先创建任何搜索资源：命名空间来自部署，实例
来自首次同步。

每次部署都会先运行常规的格式、lint、类型、测试和打包检查。五个运行时 secrets 会随
Worker 作为一个版本上传，绝不会写入仓库或打印到任务日志。GitHub 的 `production` 环境是可选
的，但创建它可以添加必需审阅者或部署保护规则。

## 无界面客户端的静态 token

MCP 客户端通常会打开登录页，你输入 `AUTH_PASSWORD`，选择是否授予 `zotero:write`，然后客户端
保存 token。对于只接受静态请求头的客户端，用 `bun run scripts/get-token.ts <origin> --out .token`
签发 token，并作为 `Authorization: Bearer <token>` 发送。该脚本需要 TTY 来提示输入；在 CI 或
agent 环境中，设置 `ZOTERO_MCP_PASSWORD` 或从 stdin 管道传入密码。

读取为基础权限。需要写入时，在授权页主动勾选写权限，或给获取令牌的命令加上 `--write`
（包括重建索引）。输出文件须使用新路径。旧令牌只保留明确授权的权限，补充权限需重新连接。

## WebDAV 写入的工作方式

Zotero 的 `POST /items/<key>/file` 上传流程是 Zotero File Storage 订阅用户专用的。对 WebDAV
库，API 允许直接写入 `md5` 和 `mtime`，因此一次上传是：

1. 创建附件条目——这一步分配 key，WebDAV 文件名由它构成。
2. 向 WebDAV 上传 `{key}.zip`（文件不压缩）和 `{key}.prop`（修改时间及校验值）。
3. 更新条目的 `filename`、`md5` 和 `mtime`。

从 URL 新建或替换附件时，文件最大 95 MiB，采用流式传输。下载只走 HTTPS，首个地址若为 HTTP 会先升级再请求。
重定向和等待响应头共用 30 秒，读取正文时每次等待新数据的上限为 30 秒。
`base64Data` 连同 JSON 等整个 MCP 请求须在 4 MiB 内，解码后的文件需小于 3 MiB。

**替换和重命名。** Worker 先核对条目版本、原 ZIP 的强 ETag 和文件校验值，再打开新文件的 URL。
替换时省略 `filename` 会保留原文件名。重命名时，Worker 会再次流式读取原件并重新打包。
两种操作均支持最大 95 MiB 的单个文件。
原 ZIP 连同 Desktop 缓存最多 96 MiB，标准 ZIP 目录和结束记录需在末尾 128 KiB 内，
正文需采用 STORE 或 DEFLATE。更大或不支持的归档请用 Zotero Desktop 处理。另行读取附件时，
ZIP 大小和解压后的文件总大小均不得超过 64 MiB。

改名预览会请求 ZIP 目录。归档或解压后的文件超限时标为 `too large`，无法通过小范围读取
确认大小时标为 `size unverified`。服务端若忽略范围请求，执行操作时可能需额外完整读取一次。

同一 Worker 实例每次只处理一项上传、替换或重命名。收到繁忙提示时，请等当前传输完成再试。
若传输中断且连续 5 分钟没有进展，下一个请求即可重新使用名额。WebDAV 等待响应头或下一块
数据的时限为 60 秒。上传每有进展，等待响应的计时就会重置。

**WebDAV 要求。** 账户需要在 Zotero 目录内读取、新建、更新、移动和删除文件的权限，磁盘须能
同时容纳新旧 ZIP。服务端和代理须保留强 ETag，HEAD 能返回存储大小，支持仅新建的条件 PUT
和带 Overwrite 头的 MOVE。Worker 会先上传到同目录下的唯一临时名称，核对长度和版本，
再复核条目及原 ZIP 的 ETag，最后用 MOVE 切换。无法 MOVE 时不会改用 PUT 覆盖原件。
最终检查和 MOVE 之间仍有短暂的并发窗口，请避免同时编辑同一附件。

**中断和恢复。** MOVE、上传 `.prop` 与更新 Zotero 记录分步完成。MOVE 结果不明时，
Worker 会核对两个路径再决定是否继续。上传 `.prop` 遇到临时错误时会有限重试。若中途停止，
请按返回的附件键和已完成步骤逐项核对。确认正式 ZIP、属性文件和条目一致前，保留提示中的
`mcp-<key>-<uuid>.zip`。部分服务器先删除目标再改名，若正式文件缺失，请立即另存临时副本，
以免 Desktop 日后清理孤立文件。Worker 被终止时也可能留下未及报告的临时文件。

文件缺失、校验值缺失或不符时，先核对条目并备好正确的副本。明确确认后，在
`zotero_put_attachment` 同时传入 `replaceAttachmentKey` 和 `confirmRepair: true` 才能补传。
原 ZIP 缺失时，MOVE 禁止覆盖。只要原件存在，就必须有强 ETag。
无法读取的压缩包或含多个文件的网页快照需要手动恢复。

WebDAV PUT 上的 Cloudflare HTTP 530 是 Origin DNS。Worker `fetch` 打到橙云 Tunnel 主机名
时经常 530，尤其开了 smart placement。WebDAV 继续通过 Tunnel 对公网开放，但把 DAV 主机名
设成灰云（仅 DNS），让 Worker 直连 Tunnel origin。如果主机名必须保持橙云，把
`WEBDAV_RESOLVE_OVERRIDE` 设成 `*.cfargotunnel.com` origin。Zotero Desktop 仍用同一个公网 URL。

**上传的文件要等 Zotero Desktop 同步后才会出现。** 文件没有立刻显示不代表出了问题。
