# 《大学高阶英语 4》PC + 移动端动态背词 PWA

纯前端、零后端依赖的响应式背词应用（支持电脑浏览器 + 手机 PWA 安装），内置：
- **先词义 → 后解锁拼写** 分组闭环（默认黑体 + 细体开启拼写，斜体仅识词，设置页可随时开关）
- **连续熟悉度模型（$S \in [0, 100]$）**：根据客观失误、提示和连对次数连续计算分值 $S$ 并指数映射复习天数；考前纯复习期自动拉回 $S < 85$ 词按 $S$ 从低到高消灭
- **动态考前规划**：自由修改目标考试日期与考前纯复习天数，每天自动重算建议量，支持忙日顺延与「再来一组」超量推进
- **美式标准发音 + 双语例句 + 自定义加词/分组 + 私有 GitHub Gist 无感双向云同步**

在线体验：https://richard1037.github.io/la4-vocab/

---

## 新手指引：如何部署成自己的背词网站并更换词库？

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

## 电脑 ↔ 手机无感云同步配置

1. 打开 GitHub **Settings → Developer settings → Personal access tokens → Tokens (classic)** → 生成一个**仅勾选 `gist` 权限**的 Token。
2. 在电脑网页 **「设置」** 粘贴 Token → 点 **「保存并立即同步」** → 点 **「生成手机配对码」**。
3. 在手机网页 **「设置」** 点 **「粘贴配对码绑定」**，之后两端打开自动拉取合并、学完自动上传。

---

## `data/vocab.json` 字段规范（供自定义词库参考）

```json
[
  {
    "id": "w_0001",
    "word": "draw on",
    "group": "bold",
    "unit": "Unit 1",
    "cet6": false,
    "phonetic": "",
    "pos": "",
    "zh": "利用",
    "audio": "audio/la4_cf805ab448d5.mp3",
    "example_en": "Experienced doctors often <b>draw on</b> years of clinical practice.",
    "example_zh": "经验丰富的医生常利用多年的临床经验。"
  }
]
```
