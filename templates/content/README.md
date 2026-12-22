# 内容仓

这是讲义站的自有内容目录：讲义、翻译、图表、插图、概念页、图谱、站点文案和伴读提示词都放在这里。
`npm run init` 默认创建引擎根目录下的 `user-content/`；也可用 `CONTENT_DIR` 指向仓库外的目录。旧 `LECTURE_CONTENT_DIR` 仍兼容。默认目录由引擎忽略，用户可以自行把它初始化为单独的本地或私有 git 仓库；初始化命令不会自动创建远端或上传文件。

| 路径 | 内容 |
|---|---|
| `site.config.ts` | 站点配置：主题、模块、访问档、语言（不放密钥） |
| `site-texts.json` | 站点文案：站名、短名、顶栏文字、标语、首页描述（中英文）；站名必填 |
| `groups.ts` | 课程组定义 |
| `lectures/<组目录>/Lxx.md` | 讲义；`lectures/<组目录>/index.md` 是组页 |
| `lectures/en/<组目录>/Lxx.md` | 中文根语言时的英文正文；英文根语言时改用 `lectures/zh/` 放中文正文 |
| `lectures-i18n.json` | 仅目录标题的本地化元信息，不表示正文已译（可选） |
| `i18n/en.json`、`i18n/zh-CN.json` | 当前站点的局部 UI 文案覆盖（可选，见 `i18n/README.md`） |
| `charts/<组编号>-Lxx.json` | 讲义里图表占位的数据 |
| `figures/<组目录>/` + `figures.json` | 插图与登记 |
| `concepts/` | 概念页（`_drafts/` 是草稿） |
| `graph/` | 图谱：`graph.json`、`graph-bindings.json` 等 |
| `prompts/companion.json` | 伴读提示词与快捷动作 |
| `check.config.json` | `npm run check:content` 的附加规则（可选） |
| `AUTHORING.local.md` | 你自己的写作约束 |
| `.env` | 密钥（不提交） |

命令都在引擎的 `site/` 目录里跑：`npm run new:group`、`npm run new:lecture`、`npm run check:content`、`npm run doctor`。
详细做法见引擎的 `docs/authoring/` 与 `docs-dev/I18N.md`。编辑这里的真源，不要编辑同步生成的 `site/docs/` 副本；自有内容、译文和资源不要放入引擎的源码字典或通用模板。构建的页面会包含选定站点要向读者展示的内容，密钥只放服务端环境配置。
