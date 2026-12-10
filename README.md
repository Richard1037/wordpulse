# 《大学高阶英语 4》PC + 移动端动态背词应用

纯前端 PWA 应用，内置 Text A 全书 **812 词 + 812 条双语例句 + 811 个美式发音 MP3**，支持：
- **先词义 → 后解锁拼写** 分组闭环（默认黑体 + 细体开启拼写，斜体仅识词，可随时自定义）
- **连续熟悉度模型（$S \in [0, 100]$）**：根据失误、提示和连对次数连续映射复习间隔，告别死板曲线
- **动态考前规划**：自由修改考试日期与考前纯复习天数，每天自动重算建议量，支持超量学习与忙日顺延
- **自定义单词与分组**：支持单条添加或批量粘贴导入，自定义分组优先级与拼写开关
- **PC ↔ 手机无感云同步**：基于私有 GitHub Gist，打开自动拉取合并、学完自动上传

---

## 一、3 步部署到 GitHub Pages（免费，PC & 手机随时访问）

1. 在 GitHub 新建一个仓库（例如 `la4-vocab`），可以是 **Public**（免费账户也支持 Pages）。
2. 把本目录 `D:\Note\English\vocab-app\` 里的**全部文件**推送到仓库根目录（包含 `index.html`、`app.js`、`styles.css`、`data/`、`audio/` 等）。
3. 打开仓库 **Settings → Pages → Build and deployment**：
   - Source 选择 **Deploy from a branch**
   - Branch 选择 **main** / **`/ (root)`** → 点击 **Save**。
   - 等待约 1 分钟，即可通过 `https://<你的用户名>.github.io/<仓库名>/` 访问。
   - **手机安装**：用手机浏览器打开该网址，选择「添加到主屏幕」，即可像原生 App 一样全屏使用！

---

## 二、2 分钟配置 PC ↔ 手机无感云同步

1. 打开 GitHub **Settings → Developer settings → Personal access tokens → Tokens (classic)** → **Generate new token (classic)**。
2. 备注填 `la4-vocab-sync`，Expiration 选 `No expiration`（或 1 年），权限**只勾选 `gist`** 这一项即可，生成并复制 Token。
3. 在电脑端打开背词网页的 **「设置」** → 粘贴 Token → 点击 **「保存并立即同步」**，然后点 **「生成手机配对码」**。
4. 在手机端打开网页的 **「设置」** → 点 **「粘贴配对码一键绑定」**。之后两端打开自动同步，学完自动上传！
