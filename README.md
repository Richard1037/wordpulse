# 动态背词 PWA · 自适应 PC + 移动端开源背单词软件

一款**纯前端、零后端依赖、可免费部署在 GitHub Pages** 的响应式背单词应用（支持电脑浏览器 + 手机 PWA 主屏幕安装）。你可以将它用于四六级、考研、雅思、托福、专业英语或任意自建词表（当前仓库默认内置了一套 812 词的大学高阶英语示例词库，可随时一键替换为你自己的词表）。

- 在线演示：https://richard1037.github.io/la4-vocab/
- 制作 Agent：**Google Antigravity**

---

## ✨ 核心优点（为什么做它？）

1. **先词义 → 后解锁拼写（分组闭环）**
   - 不同于传统软件的机械四选一或盲目全拼，每组词（默认 10 词）必须先过词义关，全部「认识」后立即自动解锁本组拼写测试，并支持逐字母红绿纠错。
   - 每个分组可独立开关「是否开启拼写」（例如核心词必拼、超纲生僻词仅识义），考前时间全部花在刀刃上。

2. **连续熟悉度模型（`S ∈ [0, 100]`，告别死板记忆曲线）**
   - 不采用粗暴的人工分档或固定间隔，而是根据你背每个词的客观表现（词义遗忘/模糊次数、拼写错误次数、是否使用提示、连对次数）实时计算连续熟悉度分值 `S`。
   - 由平滑指数函数直接把 `S` 映射为下次复习天数：越顺手的词自动拉长间隔（少打扰），越卡壳的词自动缩短间隔并排在复习队列最前面；支持一键「⚡ 极熟斩词（`S = 100`）」。
   - 进入考前纯复习期后，`S ≥ 85` 的极熟词自然放行，所有 `S < 85` 的薄弱与中等词自动按 `S` 从低到高拉回集中消灭。

3. **动态考前规划（忙日顺延，闲日超量，零焦虑）**
   - 在设置页自由指定**目标考试日期**与**考前纯复习天数**，系统每天按剩余未学词数实时重算今日建议目标。
   - 某天忙碌没学完，差额自动均摊到后续天数；某天有空想多背，随时点「再来一组」无限超量推进，后续每日负担自动减轻。

4. **零服务器成本，PC ↔ 手机无感云同步**
   - 全静态托管在 GitHub Pages，手机浏览器打开即可「添加到主屏幕」作为离线友好的 PWA 使用。
   - 只需绑定一次仅含 `gist` 权限的 GitHub Token，即可通过私有 GitHub Gist 实现「**打开自动拉取合并、学完自动上传**」；支持生成手机配对码 5 秒绑定，按词条时间戳智能合并，双端交替背诵绝不覆盖。

5. **标准发音 + 双语例句 + 自由加词与分组**
   - 内置离线美音 MP3 + 在线/系统美音自动兜底与双语例句高亮。
   - 支持单条加词、批量粘贴导入（`单词 | 释义` 或 CSV/Tab），支持自由新建分组、调整背诵优先级与规划纳入状态。

---

## 🤖 制作说明

本项目由 **Google Antigravity** 协助完成整体架构设计、连续熟悉度与动态规划引擎编写、PWA 响应式前端开发、离线音频与双语例句管线构建，以及 GitHub 自动化部署与云同步对接。

---

## 🚀 新手指引：如何部署成自己的背词网站并更换词库？

### 方式一：交给你的个人 AI Agent 全自动部署（推荐，零代码）

如果你正在使用 **Antigravity / Cursor / Claude Code / Codex** 等个人 AI 助手，**直接复制下面两段提示词发给它**，它会帮你自动完成建库、上线、配置同步与替换词库：

#### 提示词 1：一键部署上线 + 配好手机同步
```text
请帮我把 GitHub 仓库 https://github.com/Richard1037/la4-vocab 部署成我自己的 GitHub Pages 背词网站：
1. 检查我电脑是否安装并登录了 GitHub CLI (gh)，如果没有请帮我安装并引导我完成一次浏览器授权（带 gist 权限）。
2. Fork 仓库 Richard1037/la4-vocab 到我的 GitHub 账号下（或克隆后新建我自己的公开仓库并推送）。
3. 通过 GitHub API 自动为我的仓库开启 GitHub Pages（main 分支根目录 /），并把最终可访问的 https://<我的用户名>.github.io/la4-vocab/ 网址发给我。
4. 顺便把带 gist 权限的 Token 复制到我的剪贴板，方便我在网页「设置」里粘贴绑定电脑与手机双向云同步。
```

#### 提示词 2：替换成你自己的 PDF / CSV / 词表并补齐美音与例句
```text
请帮我把刚才克隆到本地的 la4-vocab 仓库里的词库，替换成我自己的单词表（文件路径：<填你的 PDF / CSV / TXT 路径>）：
1. 读取我的词表并生成新的 data/vocab.json，每条必须包含字段：id, word, group, unit, cet6, phonetic, pos, zh, audio, example_en, example_zh。
2. 为每个新词条生成简短好记的双语例句（目标词用 <b>...</b> 高亮），并批量下载美式标准发音 MP3 放到 audio/ 目录（对应填好 audio 字段路径）。
3. 如果我的分组名称与默认的 bold/regular/italic 不同，请同步更新 app.js 里的 DEFAULT_GROUPS（含各分组默认是否开启 spelling 与 inPlan）。
4. 升级 sw.js 中的 CACHE_NAME 版本号，校验 data/vocab.json 与 audio/*.mp3 100% 匹配且 app.js 语法无误后，自动 commit 并 git push 到我的 GitHub 仓库触发 Pages 更新。
```

---

### 方式二：3 步纯手动部署（无 AI Agent 时）

1. **Fork 仓库**：打开 https://github.com/Richard1037/la4-vocab ，点击右上角 **Fork** 到你自己的 GitHub 账号。
2. **开启 GitHub Pages**：进入你 Fork 后的仓库 → **Settings → Pages** → Source 选 **Deploy from a branch** → Branch 选 **main** / **`/ (root)`** → 点击 **Save**。
3. **打开使用**：等待约 1 分钟，访问 `https://<你的用户名>.github.io/la4-vocab/` 即可（手机浏览器菜单选「添加到主屏幕」即可当 App 用）。

---

## ☁️ 电脑 ↔ 手机无感云同步配置

1. 打开 GitHub **Settings → Developer settings → Personal access tokens → Tokens (classic)** → 生成一个**仅勾选 `gist` 权限**的 Token。
2. 在电脑网页 **「设置」** 粘贴 Token → 点 **「保存并立即同步」** → 点 **「生成手机配对码」**。
3. 在手机网页 **「设置」** 点 **「粘贴配对码绑定」**，之后两端打开自动拉取合并、学完自动上传。

---

## 📦 `data/vocab.json` 字段规范（供自定义词库参考）

```json
[
  {
    "id": "w_0001",
    "word": "resilient",
    "group": "bold",
    "unit": "Unit 1",
    "cet6": true,
    "phonetic": "/rɪˈzɪliənt/",
    "pos": "a.",
    "zh": "有韧性的；能迅速恢复的",
    "audio": "audio/resilient.mp3",
    "example_en": "Children are often remarkably <b>resilient</b>.",
    "example_zh": "孩子们的适应与恢复力往往非常强。"
  }
]
```
