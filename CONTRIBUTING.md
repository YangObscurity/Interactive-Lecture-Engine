# 参与贡献

**语言**：中文（英文读者可以直接用英文提 issue 和 PR）

## 开始之前

- 改动较大时先开 issue 说明想法，免得白做。
- 不要提交任何讲义内容、真实课程材料、个人信息、主机名或密钥。引擎仓库只收引擎代码、模板、示例内容和文档。

## 本地环境

```bash
cd site
npm ci
node ../scripts/privacy/install-hook.mjs   # pre-commit / pre-push 隐私检查
npm run dev
```

后端改动另需：

```bash
cd server
npm ci
npm test
```

## 提交前

在 `site/` 里：

```bash
npm run check        # 类型检查、lint、主题契约、单元测试、内容检查
npm run build        # 示例站点能构建
npm run test:e2e     # 动了界面或交互时跑
```

在 `server/` 里动了后端就跑 `npm test`。PR 说明里贴实际跑过的命令和结果。

## 约定

- 提交信息用 `feat:`、`fix:`、`docs:`、`refactor:`、`test:`、`chore:` 开头，说清楚改了什么、为什么。
- 界面文字放进 i18n 字典（中英文都要），不要写死在组件里；`npm run lint` 会检查。
- 颜色只用主题契约变量（`--lec-*`），不写颜色值；`npm run check:theme` 会检查。
- 截图基准只用示例内容生成；改动影响截图时用 `npx playwright test --update-snapshots` 更新，并在 PR 里说明。
- 新功能顺手补 `docs-dev/` 里对应的说明。

## 用户文件与上游贡献

用户自己的讲义、译文、图片和 UI 覆盖放在仓库外的内容根或被忽略的 `user-content/`，不要修改演示模板或核心字典来保存个人内容。完整目录约定与迁移说明见 [内容隔离](./docs-dev/CONTENT_ISOLATION.md)。

正常 `npm ci` 会在带引擎标记的 Git 仓库安装 `pre-commit` 和 `pre-push` 检查；上面的手动命令也会安装两者。暂存区检查读取 Git 字节，推送检查包括较早提交中添加、随后删除的内容。不要以 `git add -f` 或跳过 hook 代替归属判断。

从内容开发仓库提取通用引擎时，使用 `node scripts/privacy/export-engine.mjs --revision HEAD --out ../engine-review`。它只导出已提交的白名单源码和公开模板，输出新目录供审阅。再把导出的文件复制到公开引擎 fork 的独立 clone 中；不要直接推送旧私仓的分支或历史。`v2-ci` 的原有内容构建与产物上传均需单独显式开启，AI 审计工作流有各自的启用规则。

## 许可

提交的代码按本仓库的 [MIT 许可](./LICENSE) 发布。
