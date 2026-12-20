# RefShelf 本地接口

## 连接

先在桌面端打开文献库并建好项目。外部工具使用上次打开的库，主窗口可以关闭。授权时需要在本机看到并确认弹窗。

在 macOS 上运行以下命令。

```sh
"./build/RefShelf.app/Contents/MacOS/RefShelf" --cli
```

Windows 原生版默认安装位置下，在 PowerShell 里运行以下命令。解压版将 `$root` 设为 `RefShelf.exe` 所在目录。

```powershell
$root = Join-Path $env:LOCALAPPDATA 'Programs\RefShelf Native'
& "$root\refshelf-agent.exe" --cli
```

同一进程每行输入一个 JSON 对象，每行返回一个结果。MCP 客户端通过 stdio 调用，把末尾的 `--cli` 换成 `--mcp`。Mac 上用应用包内 `Contents/MacOS/RefShelf` 的绝对路径启动。Windows 上将 `command` 设为 `refshelf-agent.exe` 的绝对路径，`args` 设为 `["--mcp"]`。工具名为 `paper`，`arguments` 使用相同的 JSON。

## 授权

`authorize` 只申请一个项目。弹窗列出父进程、文献库、目标项目、权限、文献和有效期，默认拒绝。确认时冻结 `ids`，省略时取该项目当时未在回收站的全部条目。新收录的论文不会自动加入读取范围。改动范围或权限要重新申请，拒绝后保留原有授权。输入 `end`、进程退出或十分钟到期均可结束任务。还可以从 Mac 菜单栏书本图标结束授权，或在 Windows 文献库菜单选择「结束所有本机授权」。

| 权限 | 允许的操作 |
|---|---|
| `metadata` | `search` 按 query、author、year、tag 过滤，用 limit 和 cursor 翻页。`get` 按 id 取书目。`cite` 按 ids 取引用键或格式化引文 |
| `evidence` | `sections` 取章节目录，`read` 取章节、页或段落，`evidence` 在文献或章节内查证 |
| `fulltext` | `fulltext` 按 id 取已识别的 Markdown、页内文本块和缺页表 |
| `bib` | `export` 或 `cite` 按 ids 返回 BibTeX 或 BibLaTeX |
| `year` | 补空缺年份。每项提供 id、version、year、source |
| `import` | 批量收录在本次授权中逐一列明的本地 PDF |
| `merge` | 查看差异并按已批准的方向合并文献 |

后三项各自包含对应操作的预览、执行、审计和撤销。外部翻译没有开放。客户端可把已获准读取的内容交给模型。授权只约束这个接口，客户端另有的文件系统权限仍然有效。

纯题录的 `pages` 为 0，附件摘要为空。它可以参与书目检索和引用，补入 PDF 后才能按页查证。此时 `read` 和 `fulltext` 返回 `state: unavailable` 及 `incomplete: true`，全文 Markdown 为空。网页预览、标识符查询和补附件由桌面端操作，原有 `import` 权限仍只接受逐一授权的本地 PDF。

## 跨论文查证

在「设置」开启「跨论文查证」。开关仅在带本机 Agent 的桌面版显示，默认关闭。主窗口可以关闭，沿用上面的 CLI 进程或 MCP 的 `paper` 连接。RefShelf 只查本机现有索引，不补做 OCR，无需模型密钥。外部客户端可能把获准片段发送给模型。

以下项目和检索词为合成样例。替换项目名，在本机确认范围。取得首批结果后，用实际的 `items[0].evidenceId` 展开，仅在有 `nextCursor` 时用它续页。最后结束授权。

```jsonl
{"op":"authorize","project":"AI governance","permissions":["metadata","evidence"]}
{"op":"research.search","terms":["accountability","responsibility","decision rights"],"limit":1}
{"op":"research.inspect","evidenceId":"<items[0].evidenceId>"}
{"op":"research.search","cursor":"<nextCursor>"}
{"op":"end"}
```

- 首次检索默认使用本次授权冻结的文献。可传 `ids` 缩小范围，须非空、无重复且全部获准。同时需要 `metadata` 和 `evidence`。游标只能用一次，续页只传 `op` 和 `cursor`，不能更换条件。关闭开关会使旧游标与证据编号失效，原有单篇查证和题录权限仍按原规则生效。
- `terms` 接受 1 至 8 个非空字面词或短语，每项最多 512 个 UTF-8 字节。忽略大小写并去重，任一词命中即可。支持短词，只匹配同一索引块中的连续文字。Mac 沿用索引的重音和宽度折叠，Windows 转为小写。中文问题查英文论文时请提供英文词。命中只说明出现过这些文字。
- 每篇取一个块，优先选命中不同词最多的位置，同分按文献 ID、PDF 页序和块序排列。`limit` 默认 5 篇，范围 1 至 20。`matchedTerms` 对应整个命中块，片段最多 500 个字符，缩短时 `excerptTruncated` 为真。
- 展开只接受 `evidenceId`。宿主重验授权、附件摘要、位置及校对后文字，返回完整命中块和同页前后各一块，`contextUnit` 为 `block`。页边界的 `before` 或 `after` 为空数组。用 `key` 引用，点 `url` 回到原页。页序从 1 开始，含封面。缺章节时 `section` 为空数组。未经校对的低置信文字只定位整页。

`coverage` 按本次范围在分页前统计。`complete`、`partial`、`unindexed`、`noPdf` 分别表示索引完整、部分可读、无可用索引和缺 PDF，合计为 `inScope`。`matchedPapers` 统计命中篇数。`gaps` 列出未完整检查的文献 ID、引用键和状态。`incomplete` 表示有此类缺口，`truncated` 表示还有下一页。即使已取完所有结果，也不能据此推断缺页中没有相关内容。

若附件摘要与库中记录不符，该篇标为 `unindexed`，缺口原因为 `attachment_changed`。它是否命中尚不确定。续页发现待返回的附件被替换时，也会跳过该篇并更新计数。请恢复原附件，或按新版本收录并完成索引后重查。Windows 无法确认同页章节分界时返回 `section: []`，保留原句、页序和链接。

错误沿用原封装，按消息开头处理。遇到 `research_disabled` 可打开开关，`research_unavailable` 可改用单篇 `evidence`。`authorization_required` 需确认当前库并重新授权。`invalid_cursor` 或 `stale_evidence` 需用原条件重新检索。`invalid_request` 需核对各操作允许的字段与取值。

## 按章节查证与引用

替换项目名和文献 ID。先看 `sections` 返回的标题，再用实际标题或以 ` > ` 连接的完整路径填写 `section`。

```jsonl
{"op":"authorize","project":"综述","permissions":["metadata","evidence"]}
{"op":"search","query":"adaptation","limit":10}
{"op":"sections","id":"PAPER_ID"}
{"op":"read","id":"PAPER_ID","section":"3. Results","paragraph":1}
{"op":"evidence","id":"PAPER_ID","query":"fixed effects","section":"3. Results"}
{"op":"read","id":"PAPER_ID","page":2}
{"op":"cite","ids":["PAPER_ID"],"style":"reference"}
{"op":"end"}
```

- 优先使用 PDF 目录。没有目录时从索引中的标题推断，`source` 分别为 `outline` 和 `heading`。章节路径见 `path`，证据条目中的路径见 `section`。复杂排版请核对原页。
- `read` 选 `page` 或 `section`。章节每次最多返回连续两页，下一次将 `continuation` 原样填入 `cursor`。可选的 `paragraph` 从 1 开始，按本次返回的页面范围编号。单段结果不附带全页文本。
- `sections`、`read` 和 `evidence` 每次最多补索引两页。按页读取会优先处理指定页。`missing` 列出待识别页，`unavailable` 列出读取失败或 OCR 未完成的页。此类页仍可能包含可用的文字。`incomplete` 为真时，空结果不能说明原文不存在。`state` 区分 `ready`、`unrecognized`、`unavailable` 和 `missing`。
- `evidence` 先限定章节范围，最多返回 20 处命中。`truncated` 为真表示达到查询或输出上限，和页面覆盖状态 `incomplete` 分开判断。`fulltext` 在混排页保留已有文字，以 `partial` 和 `error` 记录 OCR 失败。
- Windows 版的 CLI 和 MCP 可以独立解析题名、作者、DOI 和目录。收录成功后请用返回的新 ID 重新申请读取权限，无需打开阅读器。持有 `fulltext` 权限时，`fulltext` 会在返回前处理其余待识别页，长文或扫描件可能需要较长时间。授权中断前已完成的页可以复用。扫描页调用随包的 Tesseract 英文或简体中文数据；无法识别的页面会列入 `unavailable`。
- `cite` 的 `style` 可为 `key`、`author-year`、`reference`、`latex`、`bibtex` 或 `biblatex`。前四种使用 `metadata`，后两种使用 `bib`。省略时，有 `bib` 权限就返回 BibTeX，否则返回引用键。格式化文本在 `items[].text`，缺失的出版信息会略过。导出只包含请求中明确列出的已授权 ID。`export` 支持 `"style":"biblatex"`，默认用 BibTeX。两者均在 `bib` 字段中返回文本。选择自动导出文件、更新或解除文件关联只开放给桌面端。

## 变更与撤销

`plan` 可选，不改库。`apply` 会重新核对授权与输入。每批使用一个新的 `operationID`，相同编号和内容重试会取回首次执行结果。撤销后重试原请求也不会再写一次。更改内容请换编号。`audit` 和 `undo` 按编号查找原操作，仍需对应的项目和权限。Mac 旧补年记录缺少原项目时，重试、查账和撤销均会拒绝，需在本机核对。Windows 撤销记录在 `undo.client` 中保留执行者。版本不符的条目返回 `conflict`，重新读取版本、核对差异后再决定是否执行。

### 收录 PDF

把示例中的路径换成本机绝对路径。只需收录时可用 `ids: []`，包括空项目。每批最多 100 个普通 PDF 文件。授权后记录 SHA-256，拒绝符号链接和当前文献库内的文件。文件在授权后变化会返回 `conflict`。可在每一项中另传预期的 `hash`。

```jsonl
{"op":"authorize","project":"综述","ids":[],"permissions":["import"],"sources":["/Users/me/Papers/a.pdf","/Users/me/Papers/b.pdf"]}
{"op":"plan","kind":"import","operationID":"review-01","items":[{"source":"/Users/me/Papers/a.pdf"},{"source":"/Users/me/Papers/b.pdf"}]}
{"op":"apply","kind":"import","operationID":"review-01","items":[{"source":"/Users/me/Papers/a.pdf"},{"source":"/Users/me/Papers/b.pdf"}]}
{"op":"audit","operationID":"review-01"}
{"op":"end"}
```

预览给出 `key`、页数、摘要、`fields` 和 `fieldSources`。可收录项从 `ready` 变为 `added`，返回新 ID 和版本。重复文件只报 `duplicate`，不会给已有文献追加项目或透露其 ID。不可用的文件报 `unavailable`。撤销只把本批新增且之后未经编辑的记录移入回收站。跨任务查看或撤销需重新授权原文件路径和已收录的 ID。

### 合并

用两条文献的真实 ID 替换 A 和 B，并从 `get` 取得当前版本。授权弹窗会列出保留项 A 和合入项 B。反向操作需要另行授权。同一批中每个 ID 只能出现一次。

```jsonl
{"op":"authorize","project":"综述","ids":["A","B"],"permissions":["metadata","merge"],"merges":[{"target":"A","source":"B"}]}
{"op":"get","id":"A"}
{"op":"get","id":"B"}
{"op":"plan","kind":"merge","operationID":"pair-01","items":[{"target":"A","source":"B","targetVersion":3,"sourceVersion":2}]}
{"op":"apply","kind":"merge","operationID":"pair-01","items":[{"target":"A","source":"B","targetVersion":3,"sourceVersion":2}]}
{"op":"audit","operationID":"pair-01"}
{"op":"undo","operationID":"pair-01"}
{"op":"end"}
```

预览列出两份附件的摘要、页数、批注数、引用键和字段差异。`fill` 表示从 B 补齐 A 缺失的作者、年份或期刊，`keep` 表示保留 A 的现值。只有两条 DOI 相同且格式有效才可合并。仅题名相似、DOI 缺失或不同均返回 `candidate`，保留为独立条目。存在冲突草稿时暂停该项。

合并成功返回 `merged`。列表合为一行，详情中的「附件」可打开原件。两份 PDF、批注、原 ID 和引用键都保留。两项都在授权内时，`get` 会标明 `aliases` 或 `mergedInto`。按原 ID 仍可引用和导出旧键。撤销会检查双方版本，再解除关联、还原补写的字段并记录新版本。任何一方已修改时，保留原状。

### 补年份

`kind` 省略时默认为 `year`。只补空值，有年份的条目返回 `protected`。

```jsonl
{"op":"authorize","project":"综述","ids":["PAPER_ID"],"permissions":["year"]}
{"op":"apply","kind":"year","operationID":"year-01","items":[{"id":"PAPER_ID","version":1,"year":"2024","source":"期刊首页"}]}
{"op":"end"}
```

## 定位与存储

页序从 PDF 第一页算起，封面也计入。未确定的印刷页码留空。坐标以旋转裁剪后的左上角为原点，按页宽和页高归一化，顺序为 `[x,y,width,height]`。链接格式为 `refshelf://open/<id>/<sha256>/<page>?x,y,w,h`。未经校正的低置信命中只定位到整页。应用检查库内 ID、附件摘要及页码，打开时校验附件。

桌面消息类型见 [native.ts](../web/native.ts)，原生分发见 [App.swift](App.swift)。SQLite 数据库为 `library.sqlite`，托管 PDF 在 `files/<UUID>.pdf`。操作历史含客户端标识、批准的来源路径和变更数据，会随文献库备份。
