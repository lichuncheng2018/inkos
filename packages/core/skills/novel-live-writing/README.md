# novel-live-writing（小说活人感写作总装）

> 本仓库即 `novel-humanize` 的升级版。
> 原 novel-humanize 融合了 anti-zhuque + ultra-remove-ai + wechat-ai-detox；
> 本次升级进一步整合 `huoren-write` 与 `human-writing`，做成**写小说默认调用**的活人感总装。

让 AI 写的中文小说 / 网文通过朱雀真人率检测，同时有活人温度、不 OOC、有节奏。
不是「洗掉 AI 痕迹」，而是从写作底层注入人味，并辅以分层自检纪律。

## 三源融合

| 源 | 角色 |
|---|---|
| **novel-humanize** | 朱雀真人率去味主力（破折号清零、对话「」、L1–L4 自检） |
| **huoren-write** | 表达层打磨，保剧情事实与人物声口、AI 痕迹库、质检脚本 |
| **human-writing** | 通用活人感创作基调（材料先行、不写翻案腔） |

## 核心特性

- 对话强制「」（半角双引号清零），破折号清零
- **标点节奏**：连贯句少用句号，适当用 ！？：且自然不突兀
- 一句一句细改、骨架打散、保剧情不 OOC
- 长短错落，可玩梗 / 电影桥段化

## 安装

把整个目录作为 Agent Skills 提供给支持 Skill 的 agent，或让 agent 读取 `SKILL.md` 后按规则处理文本：

```
帮我安装这个 skill：https://github.com/qi531416/novel-humanize
```

## 深度规则

- `references/` 含 novel-humanize 原深度规则：`diagnosis.md`、`techniques.md`、`checklist.md`、`banned-words.md`、`roles.md`（已随本仓库分发）。
- huoren-write 与 human-writing 的细则请前往其开源仓库查阅（避免重复分发与版权问题）：
  - huoren-write：https://github.com/laoguo2025/huoren-write
  - human-writing：https://github.com/KKKKhazix/human-writing

## 许可

本仓库 novel-humanize 部分沿用原仓库许可；huoren-write 与 human-writing 为各自作者的开源项目，请遵循其各自许可。
