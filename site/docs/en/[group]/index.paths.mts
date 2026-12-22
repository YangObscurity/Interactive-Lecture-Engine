/** English group routes share their implementation with the other built-in languages. */
import { localeGroupPages } from '../../.vitepress/i18n/group-pages.mts'
export { groupPageParams } from '../../.vitepress/i18n/group-pages.mts'

export default localeGroupPages('en', import.meta.url)
