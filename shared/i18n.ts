import zhHans from './locales/zh-Hans.json'
import type { AppLanguage } from './types'

// Strings the native catalog does not have: platform-specific chrome and the
// cross-platform translation routes.
const extraZhHans: Record<string, string> = {
  'Profile name is only for display inside Freddie. Model name must match the real model identifier accepted by your provider.':
    '配置名称仅用于 Freddie 内部显示。模型名称必须与 Provider 接受的真实模型标识符一致。',
  'Hide Sidebar': '隐藏侧栏',
  // The answer's context menu: Chromium has no native text menu here.
  'Copy': '复制',
  'Show Sidebar': '显示侧栏',
  'Show in File Manager': '在文件管理器中显示',
  'Document Translation Model': '文档翻译模型',
  'Page Transcription and Review Model': '页面转写与校对模型',
  'Use Document Translation Model': '使用文档翻译模型',
  'Checking image input for “%@”…': '正在检测“%1$@”能否读取图像…',
  'Could not check image input for “%@”. Check the provider connection and try again. %@':
    '无法验证“%1$@”的图像输入能力。请检查服务连接后重试。%2$@',
  '“%@” could not read the test image. In Settings › Models, turn off “Accepts images” for it or mark a model that reads images, then try again.':
    '“%1$@”未能读出测试图中的数字。请在“设置 › 模型”中取消它的“支持图像输入”，或为能读取图像的模型勾选此项，然后重试。',
  'Lower concurrency if your provider reports rate limits.': '如果 Provider 提示触发速率限制，可调低并发数。',
  'API keys are encrypted with the operating system’s credential storage. Leaving the API key field blank while editing keeps the saved key.':
    'API 密钥由操作系统的凭据存储加密保存。编辑时将 API 密钥留空会保留已保存的密钥。',
  'TeX Distribution': 'TeX 发行版',
  'Page images go to the first model marked “Accepts images” in Settings > Models. Expect about a minute and 50,000 tokens per page (%d pages). Finished pages are saved, so running it again only pays for new pages. XeLaTeX (MacTeX) is required.':
    '页面图像会发送给“设置 > 模型”中第一个勾选了“支持图像输入”的模型。每页大约需要 1 分钟、5 万 token（共 %1$d 页）。已完成的页面会保存，再次运行只为新页面计费。需要安装 XeLaTeX（MacTeX）。',
  'Page images go to the first model marked “Accepts images” in Settings > Models. Expect about a minute and 50,000 tokens per page (%d pages). Finished pages are saved, so running it again only pays for new pages. XeLaTeX (TeX Live or MiKTeX) is required.':
    '页面图像会发送给“设置 > 模型”中第一个勾选了“支持图像输入”的模型。每页大约需要 1 分钟、5 万 token（共 %1$d 页）。已完成的页面会保存，再次运行只为新页面计费。需要安装 XeLaTeX（TeX Live 或 MiKTeX）。',
  'Scanned PDF translation needs XeLaTeX. Install TeX Live or MiKTeX, or choose its folder in Settings > LaTeX.':
    '翻译扫描版 PDF 需要 XeLaTeX。请安装 TeX Live 或 MiKTeX，或在“设置 > LaTeX”中选择它所在的目录。',
  'XeLaTeX is missing a package or font that scanned PDF translation needs. Install the full TeX Live, or add the package with tlmgr or the MiKTeX Console. %@':
    'XeLaTeX 缺少翻译扫描版 PDF 所需的宏包或字体。请安装完整的 TeX Live，或用 tlmgr 或 MiKTeX Console 补装宏包。%1$@',
  'Download TeX Live': '下载 TeX Live',
  'Writing Window': '写作窗口',
  File: '文件',
  Edit: '编辑',
  View: '显示',
  Window: '窗口',
  Help: '帮助',
  'Choose a digest export folder in Settings first.': '请先在设置中选择文摘导出文件夹。',
  'The selected folder does not contain latexmk.': '所选文件夹中没有 latexmk。',
  'The page range %@ goes beyond this document (%d pages).': '所选页码范围 %1$@ 超出了这篇文档的页数（共 %2$d 页）。',
  'This paper has no abstract to translate.': '这篇论文没有可翻译的摘要。',
  'Enter an API key first.': '请先输入 API 密钥。',
  'Start writing…': '开始写作…',
  'Switch Conversation': '切换对话',
  Conversations: '对话',
  'Settings…': '设置…',
  'Import Library from Freddie for macOS…': '从 Freddie for macOS 导入资料库…',
  'Import Library from Freddie for macOS?': '从 Freddie for macOS 导入资料库？',
  'Papers, notes, folders, translations, reading positions and writings are copied from the native app. Papers already in this library are skipped, and the native library is not changed. API keys are not copied.':
    '将从原生 App 复制论文、笔记、文件夹、翻译、阅读位置和写作稿。已在此资料库中的论文会被跳过，原生资料库不会被修改。API 密钥不会被复制。',
  'Import Complete': '导入完成',
  'Importing Library from Freddie': '正在从 Freddie 导入资料库',
  'Freddie for macOS library': 'Freddie for macOS 资料库',
  'Reading library data…': '正在读取资料库数据…',
  'Importing folders…': '正在导入文件夹…',
  'Copying papers…': '正在复制论文…',
  'Importing notes…': '正在导入笔记…',
  'Organizing library…': '正在整理资料库…',
  'Importing translations…': '正在导入翻译…',
  'Copying writings…': '正在复制写作稿…',
  'Unable to Import Library': '无法导入资料库',
  'Imported %lld papers, %lld notes and %lld writings.': '已导入 %1$lld 篇论文、%2$lld 条笔记和 %3$lld 篇写作稿。',
  'Connected. HTML and PDF translation now use %@.': '已连接。HTML 和 PDF 翻译现在使用 %1$@。',
  'Close Window': '关闭窗口',
  // The native string names Finder.
  'Reveal Translated LaTeX Source': '显示 LaTeX 译稿源码',
  'Reader Controls': '阅读器控制',
  'Show PDF zoom buttons': '显示 PDF 缩放按钮',
  'Adds zoom-out and zoom-in buttons to the PDF reader toolbar.': '在 PDF 阅读器工具栏中添加缩小和放大按钮。',
  'Enable PDF hand tool': '启用 PDF 手形工具',
  'Drag to pan over images and blank areas; selectable text keeps the text-selection cursor. When disabled, non-text areas use the standard arrow cursor.':
    '在图片和空白区域拖动以平移；可选文字仍使用划词光标。关闭后，非文字区域使用原来的箭头光标。',
  'Zoom Out': '缩小',
  'Zoom In': '放大',
  // The native text says Keychain; tokens here are kept with safeStorage.
  'Syncs papers, files, annotations, reading positions, and writings across your own devices. Use a separate device credential on each device; your library stays available offline. Credentials are encrypted by the operating system, and LLM API keys and device preferences are not synced. The sync server can read uploaded content.':
    '在自己的设备间同步论文、文件、批注、阅读位置和写作稿。每台设备使用独立的设备凭证，离线时仍可使用论文库。凭证由操作系统加密保存，LLM API 密钥和设备偏好不会同步。同步服务器可以读取上传的内容。'
}

const dictionaries: Record<'zh-Hans', Record<string, string>> = {
  'zh-Hans': { ...(zhHans as Record<string, string>), ...extraZhHans }
}

export type Translator = (key: string, ...args: Array<string | number>) => string

export function resolveLanguage(preference: AppLanguage | undefined, systemLocale: string): 'en' | 'zh-Hans' {
  if (preference === 'en' || preference === 'zh-Hans') return preference
  return systemLocale.toLowerCase().startsWith('zh') ? 'zh-Hans' : 'en'
}

export function createTranslator(language: 'en' | 'zh-Hans'): Translator {
  const dictionary = language === 'zh-Hans' ? dictionaries['zh-Hans'] : undefined
  return (key, ...args) => formatString(dictionary?.[key] ?? key, args)
}

/** Formats Foundation-style specifiers (`%@`, `%d`, `%lld`, `%1$@`, `%%`). */
export function formatString(format: string, args: Array<string | number>): string {
  let next = 0
  return format.replace(/%(?:(\d+)\$)?(@|lld|ld|d|f|s|%)/g, (match, position: string | undefined, specifier: string) => {
    if (specifier === '%') return '%'
    const index = position ? Number(position) - 1 : next++
    const value = args[index]
    if (value === undefined) return match
    if (specifier === 'd' || specifier === 'ld' || specifier === 'lld') return String(Math.trunc(Number(value)))
    return String(value)
  })
}
