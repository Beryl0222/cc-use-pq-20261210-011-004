# 答复审阅回放

值班员可以用这套工具读回已记录的答复，看清每条题项的文字、当时引用的材料和审阅意见。工具可离线核对审阅包。题项本身是否成立，由审阅人员判断。

## 本地使用

使用 Node.js 22 和锁定的开发依赖。运行 `npm run build` 后可以使用以下命令，`npm test` 运行测试，`npm run acceptance` 使用合成材料完成一次离线审阅和回放。

```sh
node dist/src/cli.js --help
node dist/src/cli.js encode examples/intake.jsonl intake.rvw
node dist/src/cli.js inspect intake.rvw examples/sources.json
node dist/src/cli.js locate intake.rvw examples/sources.json --revision 1 --clause 1
node dist/src/cli.js issue intake.rvw examples/sources.json intake.packet.json
node dist/src/cli.js verify intake.rvw examples/sources.json intake.packet.json --chunk 7
node dist/src/cli.js encode examples/correction-intake.jsonl correction.rvw
node dist/src/cli.js recheck correction.rvw examples/sources.json
node dist/src/cli.js issue correction.rvw examples/sources.json correction.packet.json
```

## 采集记录

每帧依次写入四个 ASCII 标识字节 RVW1、四字节大端无符号载荷长度、四字节大端 IEEE CRC-32，以及 UTF-8 JSON 载荷。单帧载荷上限为 16 KiB，整个采集件上限为 8 MiB。重复 JSON 字段与未知事件字段均会得到明确报错。原件及答复位置都用左闭右开的字节区间表示。

首条 `open` 事件声明案件、选择材料的参考日和必答主题。主题可要求规则材料、个案材料或待补问题。用 `begin` 开始草稿，`append` 连续追加片段，`seal` 封存。中止时用 `abandon` 留下原因。用 `close` 结束案件。逻辑事件号从 1 起，同一事件原样重传仅处理一次，原始重传帧也计入采集件摘要。

材料员在交班后发来的正式更正用 `source-correction` 事件按逻辑顺序接进同一采集件。它携带更正单号 `correction`、材料员标识 `clerk`、更正说明 `reason`，以及目标 `target:{source,edition}`；被更正的是**仍照旧使用的同一版号**，不是新增版次。更正内容给完整记录 `record`（字段与材料包内每份材料相同），或只给补丁 `patch`（可含 `title`、`effective`、`expires`、`body` 中任意非空子集，`expires:null` 表示取消截止日）。目标版次必须存在于基础材料包；同一标识各版的种类与适用案件不得借更正改变，更正后的有效期仍不得与其他版次交叠，否则按 `correction-target`、`source-identity` 或 `source-overlap` 在该帧偏移处报错。更正行与其他帧一样可被读块切开、可被相同内容重发（按事件指纹去重，只生效一次），也可在某个草稿的引用标记尚未跨片段接收完整时到达；帧层分块与草稿解析都不依赖更正的位置。为兼容日常采集里的不同写法，事件类型 `correction`、`source_correction`、`correct-source` 等别名以及 `correctionId`、`materialClerk`、`record` 等常见字段名会被规范化为同一事件。

答复以题项为行。每行由主题标识、竖线、答复中的文字与可选引用组成，换行符结束该题项。形如 `{intake@1:0..6}` 的标记引用材料第 1 版的第 0 至第 5 字节。用反斜杠转义原样显示的花括号或反斜杠。读块可以切在任意字节。单个答复片段须含完整的 Unicode 字符，一个题项、引用和转义可跨多个片段。

材料包格式为 `review-sources/1`。每份材料填写标识、版号、标题、种类、适用案件、起始日、可选截止日和正文。截止日当天已失效。同一标识的各版须保留种类及适用范围，有效期不得交叠。引用必须指向确切版次，并完整覆盖所选 UTF-8 字符。缺少所指版本或适用范围不符时，报告会注明原因。目录里的来源包始终是**基础材料**，保持不变；对同一版号的更正只存在于采集记录的 `source-correction` 事件中，按事件顺序叠加到基础包上。因此不要用替换来源包文件的方式“应用”更正——那样会让旧包失去可重放的材料基线。

## 审阅和交接

`review` 指定草稿版号、题项号、题项摘要、审阅人、接受或退回，以及备注。审阅接受要求材料已核对，且审阅人须与起草者不同。最新决定参与当前签发，原决定继续可查。签发包要求所有必答主题都出现，每个题项都有效且被接受。省略版号时处理最新草稿。

更正按业务时间一路回放：草稿在 `seal` 时只用该事件之前已经收到的更正核对，封存稿里每条引用的证据（引文、字节区间、记录摘要、有效期）就此冻结，所以更正前后的核对结果都留在记录里；更正之后才封存的草稿则按新材料核对。`inspect` 的 `corrections` 列出全部更正及其前后记录，每个草稿还带 `recheck` 分析；`locate` 在单题项上给出同样的逐项结论。`recheck CAPTURE.rvw SOURCES.json [--revision N]`（`corrections` 是其别名）输出更正台账、待复审工作清单 `worklist` 和每个题项的状态：`unaffected`（更正没有触及该题项实际引用的字节段或适用条件，原接受继续有效）、`recheck-needed`（影响片段内容、片段可用性、有效期或案件范围的更正晚于当前接受决定）、`rechecked`（影响性更正之后已有更新的审阅决定）、`awaiting-review`（尚无决定）。每条引用都列出原来引用的段 `original.quote`、按更正后材料重解的 `current.quote`、每次更正的 `impacts` 与原因码（`fragment-changed`、`fragment-unavailable`、`validity-changed`、`case-scope-changed`），并给出 `followUp`：`reReviewer` 是该题项当前登记的审阅人，`materialClerks` 与 `correctionIds` 是实际影响该题项的材料员和更正单号，值班员据此知道该找谁复核。只有“当前为接受且状态 `recheck-needed`”的题项会让 `issue` 以 `packet-blocked`（原因 `recheck-required`、`recheckClauses` 为题项号）拒绝签发；审阅人在更正后追加新的 `review` 决定后即可签发。

签发包在原有字段外携带本次前缀内的 `corrections` 台账和每个题项的 `recheck` 结论，包摘要仍绑定基础来源包摘要与捕获前缀。接收更正后签发的包对应其签发前缀当时的材料；更正到达前已交出的旧包，其 `capture.bytes` 前缀不含后续更正，`verify` 只用该前缀重放，配合不变的基础来源包即可还原并核对，捕获后续追加（包括更正帧和未完成尾部）不参与旧包核对。

`inspect` 显示已核对的帧和未完成尾部。用 `locate` 回查题项及引用的帧位置，或用 `compare` 对照同一案件的两份封存稿。对照以主题和显示正文找对应，重复且无法唯一对应的文字合在一起列出。签发要求输入停在记录边界。旧包核对时只读已签发的前缀，后续追加不参与核对。包内摘要用于核对捕获与来源，人工仍须核实来源内容。输出会原子创建，路径已有文件时会保留原文件并拒绝写入。
