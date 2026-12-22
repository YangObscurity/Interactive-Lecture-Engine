/** Chinese group routes are active when English is the site's root language. */
import { localeGroupPages } from '../../.vitepress/i18n/group-pages.mts'
export { groupPageParams } from '../../.vitepress/i18n/group-pages.mts'

export default localeGroupPages('zh-CN', import.meta.url)
