import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import { memo, useMemo, type AnchorHTMLAttributes } from 'react'

type CitationHandler = (destination: string, title?: string) => void

// Stable plugin lists and URL filters let ReactMarkdown and memo skip unchanged previews.
const remarkPlugins = [remarkGfm, remarkMath]
const rehypePlugins = [rehypeKatex]
const keepCitationURL = (url: string): string => /^readpaper:\/\//i.test(url) ? url : defaultUrlTransform(url)

function linkComponent(onCitation?: CitationHandler) {
  return function Link({ href, title, children, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement>): JSX.Element {
    const citation = Boolean(href && /^readpaper:/i.test(href))
    return (
      <a
        {...rest}
        href={href}
        title={citation ? undefined : title}
        className={citation ? 'citation-link' : undefined}
        onClick={(event) => {
          event.preventDefault()
          if (href && citation) onCitation?.(href, title)
          else if (href && /^https?:/i.test(href)) void window.freddie.shell.openExternal(href)
        }}
      >
        {children}
      </a>
    )
  }
}

/** Markdown with GFM and math, as note previews render it. With `onCitation`, `readpaper://`
 * citation links are kept and open the cited passage. */
export const NoteMarkdown = memo(function NoteMarkdown({ markdown, className, onCitation }: { markdown: string; className?: string; onCitation?: CitationHandler }): JSX.Element {
  const components = useMemo(() => ({ a: linkComponent(onCitation) }), [onCitation])
  return (
    <div className={`markdown ${className ?? ''}`}>
      <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components}
        urlTransform={onCitation ? keepCitationURL : defaultUrlTransform}>
        {markdown}
      </ReactMarkdown>
    </div>
  )
})
