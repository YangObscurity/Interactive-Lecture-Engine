# 站点 UI 文案覆盖 / Site UI overrides

此目录是自有内容的一部分，不需要修改引擎字典。没有 JSON 文件时使用完整的内置中英文界面。

Create `en.json` or `zh-CN.json` here to override selected UI messages for this site. Omitted keys keep the engine defaults. Only enabled built-in languages are loaded. Restart the dev server or rebuild after editing.

```json
{
  "nav.home": "Course overview",
  "group.cta.continue": "Resume {title}"
}
```

Use existing keys from the engine's `i18n/zh-CN.ts` or `i18n/dashboard.zh-CN.ts`, plain non-empty strings, and the same interpolation placeholders. Invalid keys, malformed JSON, HTML tags and symbolic links are rejected. Arbitrary additional locale filenames do not enable new languages.

这些文件只由本地构建加载，不会自动上传给上游或翻译服务；其文案会进入您部署的网站，读者可以读取，因而不要放密钥或未发布笔记。站名等品牌文案放在上一级的 `site-texts.json`；课程组文案放在 `groups.ts` 的 `i18n` 字段；完整讲义译文放在 `lectures/en/` 或 `lectures/zh/`。

The selected messages become part of this site's generated pages and browser assets. Keep secrets and unpublished notes elsewhere. See the engine's `docs-dev/I18N.md` for the complete content layout and contribution workflow.
