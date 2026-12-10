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
```

## 采集记录

每帧依次写入四个 ASCII 标识字节 RVW1、四字节大端无符号载荷长度、四字节大端 IEEE CRC-32，以及 UTF-8 JSON 载荷。单帧载荷上限为 16 KiB，整个采集件上限为 8 MiB。重复 JSON 字段与未知事件字段均会得到明确报错。原件及答复位置都用左闭右开的字节区间表示。

首条 `open` 事件声明案件、选择材料的参考日和必答主题。主题可要求规则材料、个案材料或待补问题。用 `begin` 开始草稿，`append` 连续追加片段，`seal` 封存。中止时用 `abandon` 留下原因。用 `close` 结束案件。逻辑事件号从 1 起，同一事件原样重传仅处理一次，原始重传帧也计入采集件摘要。

答复以题项为行。每行由主题标识、竖线、答复中的文字与可选引用组成，换行符结束该题项。形如 `{intake@1:0..6}` 的标记引用材料第 1 版的第 0 至第 5 字节。用反斜杠转义原样显示的花括号或反斜杠。读块可以切在任意字节。单个答复片段须含完整的 Unicode 字符，一个题项、引用和转义可跨多个片段。

材料包格式为 `review-sources/1`。每份材料填写标识、版号、标题、种类、适用案件、起始日、可选截止日和正文。截止日当天已失效。同一标识的各版须保留种类及适用范围，有效期不得交叠。引用必须指向确切版次，并完整覆盖所选 UTF-8 字符。缺少所指版本或适用范围不符时，报告会注明原因。

## 审阅和交接

`review` 指定草稿版号、题项号、题项摘要、审阅人、接受或退回，以及备注。审阅接受要求材料已核对，且审阅人须与起草者不同。最新决定参与当前签发，原决定继续可查。签发包要求所有必答主题都出现，每个题项都有效且被接受。省略版号时处理最新草稿。

`inspect` 显示已核对的帧和未完成尾部。用 `locate` 回查题项及引用的帧位置，或用 `compare` 对照同一案件的两份封存稿。对照以主题和显示正文找对应，重复且无法唯一对应的文字合在一起列出。签发要求输入停在记录边界。旧包核对时只读已签发的前缀，后续追加不参与核对。包内摘要用于核对捕获与来源，人工仍须核实来源内容。输出会原子创建，路径已有文件时会保留原文件并拒绝写入。
