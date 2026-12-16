# 本地接口

## 启动

先在桌面端打开文献库并建立项目。外部工具使用上次打开的库，主窗口可以关闭。终端需要处于可显示本机授权窗口的 Mac 登录会话。

```sh
"./build/RefShelf.app/Contents/MacOS/RefShelf" --cli
```

同一个进程每行输入一个 JSON 对象，每行返回一条结果。将示例项目名替换为已有项目，ID 从授权返回里取。

```jsonl
{"op":"authorize","project":"综述","permissions":["metadata","evidence"]}
{"op":"search","query":"adaptation","limit":10}
{"op":"evidence","id":"返回的文献 ID","query":"fixed effects"}
{"op":"read","id":"返回的文献 ID","page":2}
{"op":"end"}
```

接入 MCP 时，客户端的 stdio 启动命令使用应用包内 `Contents/MacOS/RefShelf` 的绝对路径，参数为 `["--mcp"]`。调用工具 `paper` 时，`arguments` 使用上面的 JSON 格式。进程退出后授权失效。

## 授权范围

一次任务限定到一个项目。可在 `authorize` 中加 `ids` 数组，只授权其中几篇。弹窗显示父进程、项目、文献和权限，默认拒绝。确认时冻结文献范围，新加入的论文不会自动授权。有效期十分钟，菜单栏的书本图标可撤销。修改范围需要重新申请。论文内容不能批准操作。

| 权限 | 操作与参数 |
|---|---|
| `metadata` | `search` 支持 query、author、year、tag、limit、cursor。`get` 使用 id，`cite` 使用 ids |
| `evidence` | `evidence` 按 id、query 返回原文片段与页码，`read` 按 id、page 取页。单次查证最多补索引两页，incomplete 表示仍有缺页 |
| `fulltext` | `fulltext` 按 id 返回已识别的 Markdown、页内文本块和缺页表 |
| `bib` | `export` 或 `cite` 按 ids 返回 BibTeX |
| `year` | `plan` 与 `apply` 接受 operationID 和 items。每项须有 id、version、year 和 source。`audit` 和 `undo` 接受 operationID |

`year` 只补空缺年份。使用同一个操作编号重试相同请求可取回原结果。发生后续编辑时撤销会报告冲突。批量导入、合并和外部翻译均未开放。

Agent 可以把已获准读取的内容交给模型。接口的授权不限制该客户端通过其他文件权限直接读盘。敏感文献请保存在隔离的库中。

## 定位与存储

页码从 1 开始。坐标采用旋转裁剪后的页面，从左上角起按页宽和页高归一化，依次为 `[x,y,width,height]`。命中链接使用 `refshelf://open/<id>/<sha256>/<page>?x,y,w,h`。应用校验库内 ID、摘要和页码，附件实际字节在打开时校验。

桌面消息类型见 [native.ts](../web/native.ts)，原生分发见 [App.swift](App.swift)。SQLite 数据库为 `library.sqlite`，PDF 存入 `files/<UUID>.pdf`。请通过界面或授权接口更改文献。
