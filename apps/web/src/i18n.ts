// i18n 国际化（计划书：先中文，预留英文 en）。
// 极简实现：消息字典 + t() 函数；语言存 localStorage。

export type Lang = 'zh' | 'en'

const STORAGE_KEY = 'akg-lang'

const MESSAGES: Record<Lang, Record<string, string>> = {
  zh: {
    'app.title': 'AtomKGraph',
    'sidebar.collapse': '折叠侧栏',
    'sidebar.expand': '展开侧栏',
    'view.tree': '树视图',
    'view.graph': '图谱视图',
    'view.questions': '题库',
    'view.dashboard': '仪表盘',
    'view.review': '复习',
    'view.tags': '标签',
    'view.path': '路径',
    'view.drafts': '创作',
    'view.write': '创作',
    'view.discover': '发现',
    'view.settings': '设置',
    'new.placeholderTop': '新建顶级知识点',
    'new.placeholderChild': '在「{title}」下新建',
    'new.placeholderOrphan': '记一条待归位的知识（不必选父节点）',
    'new.button': '新建',
    'new.asChild': '挂在选中节点下',
    'new.asOrphan': '存为未归档',
    'orphan.title': '未归档',
    'orphan.hint': '渐进式建树：先记下，归属稍后再定',
    'orphan.empty': '没有未归档的知识点',
    'orphan.count': '{n} 条未归档',
    'tree.empty': '暂无知识点。到「创作」页写下第一篇，发布后即可挂载。',
    'deselect': '取消选中（回到顶级）',
    'import.toggle': '导入 / 对话构建',
    'import.collapse': '收起导入面板',
    'detail.selectHint': '从左侧选择一个知识点查看详情',
    'detail.edit': '编辑',
    'common.loading': '加载中…',
    'common.save': '保存',
    'common.cancel': '取消',
    'common.delete': '删除',
    'review.title': '待复习',
    'review.none': '暂无到期复习内容 🎉',
  },
  en: {
    'app.title': 'AtomKGraph',
    'sidebar.collapse': 'Collapse',
    'sidebar.expand': 'Expand',
    'view.tree': 'Tree',
    'view.graph': 'Graph',
    'view.questions': 'Questions',
    'view.dashboard': 'Dashboard',
    'view.review': 'Review',
    'view.tags': 'Tags',
    'view.path': 'Path',
    'view.drafts': 'Write',
    'view.write': 'Write',
    'view.discover': 'Discover',
    'view.settings': 'Settings',
    'new.placeholderTop': 'New top-level knowledge',
    'new.placeholderChild': 'New under "{title}"',
    'new.placeholderOrphan': 'Jot down knowledge (no parent needed)',
    'new.button': 'New',
    'new.asChild': 'Under selected',
    'new.asOrphan': 'Save unfiled',
    'orphan.title': 'Unfiled',
    'orphan.hint': 'Grow the tree gradually: jot it down, place it later',
    'orphan.empty': 'No unfiled knowledge',
    'orphan.count': '{n} unfiled',
    'tree.empty': 'No knowledge yet. Write your first piece on the Write page, then publish to attach it.',
    'deselect': 'Deselect (back to top)',
    'import.toggle': 'Import / Dialog build',
    'import.collapse': 'Collapse import panel',
    'detail.selectHint': 'Select a knowledge node on the left',
    'detail.edit': 'Edit',
    'common.loading': 'Loading…',
    'common.save': 'Save',
    'common.cancel': 'Cancel',
    'common.delete': 'Delete',
    'review.title': 'Due review',
    'review.none': 'Nothing due 🎉',
  },
}

export function getLang(): Lang {
  try {
    const v = localStorage.getItem(STORAGE_KEY)
    if (v === 'zh' || v === 'en') return v
  } catch {
    /* ignore */
  }
  return 'zh'
}

export function setLang(lang: Lang): void {
  try {
    localStorage.setItem(STORAGE_KEY, lang)
  } catch {
    /* ignore */
  }
  document.documentElement.setAttribute('lang', lang === 'zh' ? 'zh-CN' : 'en')
}

/** 翻译函数：按当前语言取消息，支持 {key} 占位替换。 */
export function translate(lang: Lang, key: string, params?: Record<string, string>): string {
  let msg = MESSAGES[lang][key] ?? key
  if (params) {
    for (const [k, v] of Object.entries(params)) msg = msg.replace(`{${k}}`, v)
  }
  return msg
}
