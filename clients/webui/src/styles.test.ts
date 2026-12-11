import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import css from './styles.css?raw'

// vibe-topics #74: post views use the full browser height. The post lists
// and the containers around them must not become scroll boxes again; the
// window is the one scroll container.
//
// The assertions read jsdom's computed style over a page skeleton, so they
// follow the cascade: a cap added under another selector (`ul.messages`,
// `.messages-panel .messages`, a media query) fails as well, not only the
// exact rule (#50 review R1 F5).

const skeleton = `
  <div class="app">
    <div class="layout">
      <aside class="sidebar"></aside>
      <main class="content">
        <button class="new-posts">3 new posts</button>
        <div class="messages-panel">
          <ul class="messages"><li class="msg"><p class="msg-content">post body</p><div class="post-url">https://example.com/x</div><ul class="thread-replies"><li class="thread-reply"><button class="fold-toggle">[−]</button><div class="thread-reply-body"><p class="msg-content">reply body</p></div></li></ul></li></ul>
          <button class="new-posts show-more">show more</button>
        </div>
        <div class="post-page"><ul class="messages"><li class="msg"></li></ul></div>
      </main>
    </div>
    <div class="notif-popup"></div>
    <div class="topic-options"></div>
    <div class="topic-settings-popup"></div>
  </div>`

let style: HTMLStyleElement
beforeAll(() => {
  style = document.createElement('style')
  style.textContent = css
  document.head.append(style)
  document.body.innerHTML = skeleton
})
afterAll(() => {
  style.remove()
  document.body.innerHTML = ''
})

const one = (selector: string) => document.querySelector<HTMLElement>(selector)!

describe('post views fill the window (vibe-topics #74)', () => {
  it('no list or container around it has a height cap or a scrollbar of its own', () => {
    const els = [
      document.documentElement,
      document.body,
      ...document.querySelectorAll<HTMLElement>('.app, .layout, .content, .messages-panel, .post-page, .messages, .msg'),
    ]
    expect(els.length).toBeGreaterThan(8)
    for (const el of els) {
      const cs = getComputedStyle(el)
      const name = el.className || el.tagName
      expect(['', 'none'], `${name} max-height`).toContain(cs.maxHeight)
      expect(['', 'auto'], `${name} height`).toContain(cs.height)
      expect(['', 'visible'], `${name} overflow-y`).toContain(cs.overflowY)
    }
  })

  // jsdom applies no @media rule and doesn't know logical properties
  // (max-block-size), so the source is checked too: no rule, nested or
  // not, whose selector names a post container may cap or scroll it.
  it('no rule anywhere caps or scrolls a post container', () => {
    const containers = /\.(messages|messages-panel|content|layout|app|post-page|msg)\b|(^|[\s>+~,(])(body|html)\b/
    const capping = /^(max-height|height|max-block-size|block-size|overflow(-y|-block)?)\s*:/
    const flat = css.replace(/\/\*[\s\S]*?\*\//g, '')
    let rules = 0
    for (const m of flat.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = m[1].trim()
      if (!containers.test(selector) || /sidebar|popup|options|new-posts/.test(selector)) continue
      rules++
      for (const d of m[2].split(';').map((x) => x.trim()).filter(Boolean)) {
        if (/^html\b/.test(selector) && d.startsWith('scroll-padding')) continue
        expect(d, `${selector} { ${d} }`).not.toMatch(capping)
      }
    }
    expect(rules).toBeGreaterThan(5)
  })

  it('keeps the popups capped', () => {
    for (const sel of ['.notif-popup', '.topic-options', '.topic-settings-popup']) {
      expect(['', 'none'], sel).not.toContain(getComputedStyle(one(sel)).maxHeight)
    }
  })

  // R1 F2: the banner stays on screen; "show more" shares the class but
  // stays at the end of its list.
  it('pins the new-posts banner, not "show more"', () => {
    expect(getComputedStyle(one('.new-posts:not(.show-more)')).position).toBe('sticky')
    expect(getComputedStyle(one('.new-posts.show-more')).position).not.toBe('sticky')
    expect(getComputedStyle(document.documentElement).scrollPaddingTop).toBe('3.5rem')
  })

  // R1 F4: the sidebar stays reachable while the window scrolls the posts.
  it('keeps the sidebar in view', () => {
    expect(getComputedStyle(one('.sidebar')).position).toBe('sticky')
  })
})

describe('post content formatting (vibe-topics #221)', () => {
  it('keeps line breaks in post and reply bodies (pre-wrap, break anywhere)', () => {
    const bodies = [...document.querySelectorAll<HTMLElement>('.msg-content')]
    expect(bodies.length).toBeGreaterThanOrEqual(2)
    for (const el of bodies) {
      const cs = getComputedStyle(el)
      expect(cs.whiteSpace, `${el.tagName}.${el.className}`).toBe('pre-wrap')
      expect(cs.overflowWrap).toBe('anywhere')
    }
  })

  // webui#100 R2 G1: a rebase once dropped the #215/#216 rules from
  // styles.css silently. Pin them: nested-reply layout and the link-post
  // subheader must survive any future rebase.
  it('keeps the #215 thread and #216 link-post rules', () => {
    expect(getComputedStyle(one('.thread-reply')).display).toBe('block')
    expect(getComputedStyle(one('.thread-reply-body')).flexBasis).toBe('100%')
    expect(getComputedStyle(one('.fold-toggle')).color).toBe('rgb(129, 161, 193)')
    const url = getComputedStyle(one('.post-url'))
    expect(url.fontStyle).toBe('italic')
    expect(url.fontSize).toBe('0.8rem')
  })

  it('lays the post meta and actions out as rows', () => {
    const panel = document.querySelector<HTMLElement>('.messages-panel')!
    const li = panel.querySelector<HTMLElement>('li.msg')!
    // The skeleton has no .msg-meta/.msg-actions markup; assert the rules
    // exist and are flex rows by applying them to probes.
    for (const cls of ['msg-meta', 'msg-actions']) {
      const probe = document.createElement('div')
      probe.className = cls
      li.append(probe)
      expect(getComputedStyle(probe).display, cls).toBe('flex')
      probe.remove()
    }
  })
})
