# WordPulse · 自适应 PC + 移动端开源动态背词 PWA

**WordPulse** 是一款**纯前端、零后端依赖、可免费部署在 GitHub Pages** 的响应式背单词应用（支持电脑浏览器 + 手机 PWA 主屏幕安装）。代码本身**不绑定或硬编码任何默认教材**，通过可插拔的 `data/vocab.json` 词库包机制与多词库管理，你可以同时管理四六级、考研、雅思、托福或任意课程词表，每个词库各自拥有独立的考试日期与背诵计划。

- 在线演示：https://richard1037.github.io/wordpulse/
- 📱 **Android 安装包直接下载**：https://github.com/Richard1037/wordpulse/releases/latest
- 🍎 **iOS（iPhone / iPad）安装**：Safari 打开上方网址 → 点底部「分享 ⎋」→「添加到主屏幕」，即可全屏使用（支持离线与苹果图标适配）
- 制作 Agent：**Google Antigravity**

---

## ✨ 核心优点

1. **多词库独立规划（一应用管所有考试）**
   - 代码与词库彻底解耦；支持新建/切换/重命名多个词库，**每个词库独立设置自己的目标考试日期、考前纯复习天数、超量加练词数与分组**。
   - 每天按当前词库剩余未学词数实时重算今日建议量：忙时未学完自动顺延均摊，空闲时可随时超量推进。

2. **先词义 → 后解锁拼写（防瞬时记忆）**
   - 当天目标词作为一个整体先统一过词义，全部「认识」后再统一解锁拼写测试（且支持逐词断点续背与跨端云同步，中途随时退出也不会重头再来）。
   - 每个分组可独立开关「是否开启拼写」；内置智能宽容匹配（忽略 `sb.`/`sth.` 句点、展开 `/` 与 `(...)` 变体）及手动「✓ 算我拼对」纠错。

3. **连续熟悉度模型（`S ∈ [0, 100]`，告别死板曲线）**
   - 根据失误次数、提示使用和连对次数实时计算连续熟悉度分值 `S`，通过平滑指数函数直接映射复习天数；支持一键「⚡ 极熟斩词（`S = 100`）」。
   - 进入考前纯复习期后，`S ≥ 85` 的极熟词自然放行，所有 `S < 85` 的词自动按 `S` 从低到高拉回集中消灭。

4. **零服务器成本，PC ↔ 手机无感云同步**
   - 基于私有 GitHub Gist 实现「打开自动拉取合并、学完自动上传」，支持生成手机配对码 5 秒绑定，按词条时间戳智能合并，双端交替背诵绝不覆盖。

5. **零延迟美音预加载 + 双语例句 + 自由加词**
   - 内存 `Blob URL` 自动预加载后续词条 MP3（0ms 秒播），支持单条加词与批量粘贴导入。

---

## 🤖 制作说明

本项目由 **Google Antigravity** 协助完成整体架构设计、连续熟悉度与多词库动态规划引擎编写、PWA 响应式前端开发、离线音频预加载管线构建，以及 GitHub 自动化部署与云同步对接。

---

## 🚀 新手指引：部署成自己的背词网站并导入词库

### 方式一：交给你的个人 AI Agent 全自动部署（推荐，零代码）

如果你正在使用 **Antigravity / Cursor / Claude Code / Codex** 等个人 AI 助手，直接复制下方提示词发给它：

#### 提示词 1：一键部署上线 + 配好手机同步
```text
请帮我把 GitHub 仓库 https://github.com/Richard1037/wordpulse 部署成我自己的 GitHub Pages 背词网站：
1. 检查我电脑是否安装并登录了 GitHub CLI (gh)，如果没有请帮我安装并引导我完成一次浏览器授权（带 gist 权限）。
2. Fork 仓库 Richard1037/wordpulse 到我的 GitHub 账号下（或克隆后新建我自己的公开仓库并推送）。
3. 通过 GitHub API 自动为我的仓库开启 GitHub Pages（main 分支根目录 /），并把最终可访问的 https://<我的用户名>.github.io/wordpulse/ 网址发给我。
4. 顺便把带 gist 权限的 Token 复制到我的剪贴板，方便我在网页「设置」里粘贴绑定电脑与手机双向云同步。
```

#### 提示词 2：替换成你自己的 PDF / CSV / 词表并补齐美音与例句
```text
请帮我把刚才克隆到本地的 wordpulse 仓库里的 data/vocab.json 替换成我自己的单词表（文件路径：<填你的 PDF / CSV / TXT 路径>）：
1. 读取我的词表并生成新的 data/vocab.json（{ deck: {...}, groups: [...], words: [...] } 格式），每条单词包含：id, deckId, word, group, unit, cet6, phonetic, pos, zh, audio, example_en, example_zh。
2. 为每个新词条生成简短好记的双语例句（目标词用 <b>...</b> 高亮），并批量下载美式标准发音 MP3 放到 audio/ 目录（对应填好 audio 字段路径）。
3. 升级 sw.js 中的 CACHE_NAME 版本号，校验 data/vocab.json 与 audio/*.mp3 100% 匹配且 app.js 语法无误后，自动 commit 并 git push 到我的 GitHub 仓库触发 Pages 更新。
```

### 方式二：3 步纯手动部署（无 AI Agent 时）
1. **Fork 仓库**：打开 https://github.com/Richard1037/wordpulse ，点右上角 **Fork** 到你自己的 GitHub 账号。
2. **开启 GitHub Pages**：进入你 Fork 后的仓库 → **Settings → Pages** → Source 选 **Deploy from a branch** → Branch 选 **main** / **`/ (root)`** → **Save**。
3. **打开使用**：约 1 分钟后访问 `https://<你的用户名>.github.io/wordpulse/`（手机浏览器菜单选「添加到主屏幕」即可当 App 用）。

---

## 📦 `data/vocab.json` 词库包格式规范

```json
{
  "deck": {
    "id": "my_deck",
    "name": "我的词库名称",
    "examDate": "2026-12-29",
    "reviewBufferDays": 3,
    "batchSize": 10
  },
  "groups": [
    { "id": "core", "name": "核心词汇", "spelling": true, "inPlan": true, "deckId": "my_deck", "builtin": true }
  ],
  "words": [
    {
      "id": "w_0001",
      "deckId": "my_deck",
      "word": "resilient",
      "group": "core",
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
}
```
