# 内容、翻译与引擎贡献的文件边界

引擎升级和贡献提交只包含通用代码、公开模板与演示内容。站点自己的讲义、翻译、文案和资源放在内容包中。没有内容包时使用内置演示；演示也提供英文正文。

这里保护的是误提交上游、误打包和未经选择的 CI 产物上传。被用户选择部署到自己站点的页面、界面文案和公开资源，会按该站点的访问配置交付给读者。可公开访问的静态资源不能同时当作秘密保存。

## 目录与归属

| 位置 | 内容 | 是否进入引擎贡献 |
| --- | --- | --- |
| `site/docs/.vitepress/`、`site/scripts/`、`server/src/` | 通用引擎代码 | 是 |
| `site/docs/.vitepress/i18n/` | 引擎自带的 UI 字典、语言规则与加载器 | 是；新增通用文字同时维护中英文 |
| `templates/demo-content/` | 公开的完整双语演示 | 是 |
| `templates/content/` | 新内容包模板 | 是 |
| 仓库外的独立内容目录 | 用户讲义、译文、元数据与资源 | 否；推荐位置 |
| `user-content/` | `npm run init` 默认创建的本地内容包 | 否；Git 默认忽略 |
| `content/` | 兼容原有部署的内容包 | 引擎仓库拒绝；既有私有内容仓库保留原有跟踪状态 |
| `site/i18n/`、`site/site-texts.json` 等兼容配置 | 旧的 in-place 配置与 UI 覆盖 | 否 |
| `site/docs/<group>/`、`site/docs/{en,zh}/<group>/` | 同步生成的讲义镜像 | 否 |
| `site/docs/public/` | 生成资源，仅四个引擎图标是源码 | 否；图标为精确例外 |
| `site/.lecture-build/`、`site/.e2e-demo/`、构建 `dist/` | 清单、测试副本和构建结果 | 否 |

新建文件时先确定归属。用户图片放进内容包的 `figures/`；图表放进 `charts/`。`public/` 中按同步规则支持的通用 JSON 会成为网站的公开资源，不适合放凭据或没有对应访问规则的受限材料。直接修改镜像会在下一次同步时被替换，也不属于可维护的定制入口。

## 内容包与语言扩展

同一个内容包包含 `groups.ts`、`site.config.ts`、`lectures/`、`lectures-i18n.json`、`site-texts.json`、`charts/`、`figures/` 和其他可选配置。英文译文与原文共享稳定的课程、讲义标识；按语言目录放置译文，不复制引擎组件。

用户的 UI 定制放在内容包的 `i18n/zh-CN.json` 和 `i18n/en.json` 中。只写需要覆盖的已知键；未覆盖的键继续使用引擎词典。覆盖文件接受字符串值，校验键名与插值参数，不执行脚本。切换或移除内容包时，旧包的覆盖不会成为核心字典的一部分。

当前支持的站点语言是简体中文与英文。增加第三种语言属于通用引擎贡献，需要一起扩展语言声明、字典、路由与验证；仅增加一个任意文件名不会自动注册新语言。为已支持语言替换正文、元数据或 UI 文案不需要修改引擎源码。

解析顺序为显式 `CONTENT_DIR`、兼容变量 `LECTURE_CONTENT_DIR`、`user-content/`、原有 `content/`、内置演示。显式空值与未配置的写入语义由服务端规则区分；Dashboard 写入必须配置可写内容根，不能因为读路径发现了一个目录就默认获得写权限。CI 使用绝对路径固定到 `templates/demo-content`，不会依赖本机的默认目录。

在 `site/` 中可以这样接入仓库外的内容包：

```bash
CONTENT_DIR=/path/to/my-content npm run dev
CONTENT_DIR=/path/to/my-content npm run build
```

请给前端构建和后端配置同一个明确的内容根。环境变量、私有文案与资源没有必要复制到通用源码目录。缺少译文时按已有语言回退规则呈现；不要把“英文元数据存在”当作“英文正文已存在”。

## 维护与提交

公开引擎和安全导出的引擎仓库带有 `scripts/privacy/ENGINE_REPO` 标记。从这条路径部署的新用户，`user-content/` 默认被忽略；在 `site/` 正常执行 `npm ci` 会通过 `prepare` 安装两道本地 Git 检查：

- `pre-commit` 检查暂存区的实际字节，未暂存的干净文件不能遮住已经暂存的私有内容。
- `pre-push` 检查即将传输的提交，包括在较早提交中添加、随后又删除的文件；只检查最新目录不能发现这种历史残留。

已有用户 hook 会保留并先执行。推送输入会完整交给两道 hook，避免原 hook 消耗输入后使隐私检查失效。检查不按远端名称或地址放行：选择 `origin`、`upstream` 或其他 remote，都检查相同的待推送提交。安装器不会静默覆盖符号链接 hook；使用集中管理的 hook 时应显式接入检查命令。没有 Git 元数据的解压目录不会自动安装引擎 hook；初始化 Git 后再执行安装器。

**兼容既有私有教学仓库：**没有引擎标记的旧私仓会跳过自动 hook 安装，也保留其已经跟踪的 `content/`。这类仓库正常执行 `git add -A`、commit 和 push，仍可能把讲义传到所选择的远端；本次改动没有为这条维护路径增加事前拦截，也不会静默停用旧教学流水线。不要给旧私仓添加公共引擎 remote 后直接推送其分支或历史。向引擎贡献时，必须先安全导出，再从公开引擎建立独立的贡献仓库。

如果安装时使用了 `--ignore-scripts`，需要在引擎仓库中手动执行：

```bash
node scripts/privacy/install-hook.mjs
node scripts/privacy/scan.mjs --staged
node scripts/privacy/scan.mjs --tracked
```

`.gitignore` 只影响尚未被跟踪的文件。给旧部署增加忽略规则，不会从 Git 历史中删除已经存在的用户讲义。本次工具不会自动取消跟踪、改写历史或删除用户原件。迁移时先复制到独立内容根并核对，再由仓库所有者决定私有仓库的历史与备份策略。

本地 hook 可以被有意跳过；服务端 CI 能拒绝不合格变更，但它发生在上传之后。将内容根放在仓库外，并使用下面的安全导出入口，是更稳固的日常边界。不要把“CI 绿色”解释为所有文件从未传输过。

## 安全导出引擎

贡献代码先提交到本地 Git，再指定需要审阅的提交。导出入口读取不可变的 Git 文件对象，而不是当前工作树；私有内容、未提交的修改、构建目录和 Git 历史不会被整树复制。

```bash
node scripts/privacy/export-engine.mjs --revision HEAD --out ../engine-review --dry-run
node scripts/privacy/export-engine.mjs --revision HEAD --out ../engine-review
```

输出位置必须是源码仓库之外的新目录，父目录应已存在。`--dry-run` 只校验；正式导出先完成白名单与隐私检查，再写入新目录。它不会覆盖已有目标、发布仓库、推送提交或部署站点。

公开根文档来自 `docs/engine-root/`，通用 Agent 说明来自 `docs/authoring/AGENTS.engine.md`，忽略规则来自 `scripts/privacy/engine.gitignore`。私有仓库的同名根文档不会被当作公开文档的默认回退。生成的 `engine-export.json` 只列出已导出的公开路径、大小与摘要，便于在新目录中复核。

已有公开引擎 fork 时，可按下面的顺序准备贡献。先把 URL 换成自己的**引擎 fork**；新目录只从该 fork 继承公开历史，再复制刚导出的文件。不要从旧私有教学仓库 clone、fetch 或添加 remote 来保留其历史。

```bash
ENGINE_FORK_URL=https://github.com/YOUR_ACCOUNT/Interactive-Lecture-Engine.git
git clone "$ENGINE_FORK_URL" ../engine-contribution
cd ../engine-contribution
git switch -c fix/engine-change
node -e "require('node:fs').cpSync('../engine-review', '.', { recursive: true })"
npm --prefix site ci
git add -A
node scripts/privacy/scan.mjs --staged
git diff --cached --stat
```

核对暂存差异只含本次通用改动，并用 `git remote -v` 确认目标后，再 commit 与 push。复制的是通过白名单验证的文件，不复制旧私仓的 `.git`；公开 fork 自己的 Git 历史保持不变。若只想部署新站点，可直接使用导出目录；把独立内容包放到仓库外或默认忽略的 `user-content/`，无需把私人内容加入贡献分支。

白名单 `scripts/privacy/engine-paths.txt` 只允许明确的系统页面与图标；用户翻译镜像、任意 `public/` 资源和本地配置不能被上级 `site/` 规则重新放行。自定义的仓库内内容根也会从环境变量及本地 dotenv 配置中识别并排除。目录与文件符号链接不会被跟随复制。

新增公开文档或系统资源时，把确实属于引擎的路径加入白名单，并保留一次含合成私有文件的反向测试。不要用广泛目录例外绕过私有路径限制。

## CI 的读取、构建与上传

`v2-ci` 默认 PR、push 和手动运行只构建演示。CI 临时工作区还会清理旧的讲义镜像、用户 JSON 和预生成 PDF/图片，避免 VitePress 把上一次遗留的 `public/` 文件带进演示产物。这只发生在明确选择演示的临时 CI checkout，不会清理用户内容原件。

| 开关 | 作用 | 默认 |
| --- | --- | --- |
| 手动 `build_owner_content` | 验证仓库中原有 `content/` | 关闭 |
| 仓库变量 `V2_CI_OWNER_CONTENT=true` | 仅对 push 启用原有内容验证；不会自动授权 PR 读取内容构建 | 关闭 |
| 手动 `upload_dist` | 将本次构建结果作为 GitHub Actions artifact 保留七天 | 关闭 |
| 手动 `upload_debug_artifacts` | 失败时上传浏览器报告、截图与 trace，保留七天 | 关闭 |

开启内容验证不等于开启产物上传；两个选择相互独立。测试 job 没有依赖这些可选 artifact 的下载步骤，因此默认关闭上传不会取消验证。

这些开关只控制 `v2-ci`。`privacy` 的源码扫描与 `legacy-content` 的合成单测没有独立的 artifact 上传步骤；概念审计、PR-Agent 等 AI 工作流必须分别检查其启用条件、模型接收方、报告留存和评论发布，不能从 `v2-ci` 的关闭状态推断它们也已关闭。

私有仓库运行 CI 时，配置的 runner 仍会取得该仓库的 checkout；这属于仓库 CI 本身的访问范围。这里关闭的是默认选入网站构建及额外 artifact 留存，不会清除以前已经上传的产物。聊天、文件上传、模型工具和外部集成具有各自的分享设置，不能用 Git 忽略规则替代它们。

## For contributors

Keep engine code and bundled bilingual examples in Git. Store site-specific lectures, translations, UI overrides, and assets in an external content root or the ignored `user-content/` directory. Core dictionaries are public engine source; per-site overrides belong in `<content-root>/i18n/{zh-CN,en}.json`.

Normal engine installation enables staged-byte and outgoing-history checks for every selected Git remote. Existing private teaching repositories without the engine marker keep their original Git behavior; tracked owner content can still be pushed. Use the snapshot exporter above and a separate clone of the public engine fork for contributions. The exporter never copies the working tree or Git history. The `v2-ci` workflow selects the bundled demo and keeps build/debug artifacts local to the runner unless the operator explicitly enables upload; AI audit workflows have separate controls. Content intentionally published to a website is delivered to that website's readers according to its access configuration.
