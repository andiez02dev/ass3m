export class Element {
  children = []
  attrs = {}
  dataset = {}
  handlers = {}
  constructor(tag) { this.tag = tag }
  append(...children) {
    for (const child of children) {
      if (child instanceof Element) child.parentElement = this
      this.children.push(child)
    }
  }
  prepend(...children) { this.children.unshift(...children) }
  replaceChildren(...children) {
    this.children = []
    this.append(...children)
  }
  contains(child) { return descendants(this).includes(child) }
  closest(selector) {
    if (selector === '[hidden]' && this.hidden) return this
    return this.parentElement?.closest(selector) ?? null
  }
  querySelectorAll(selector) {
    return descendants(this).slice(1).filter(node => {
      if (selector === '[data-focus-key]') return node.dataset.focusKey != null
      if (selector === '[aria-selected="true"]') return node.attrs['aria-selected'] === 'true'
      if (selector === '[role="tab"][aria-selected="true"]') return node.attrs.role === 'tab' && node.attrs['aria-selected'] === 'true'
      if (selector.startsWith('[data-focus-key="')) return node.dataset.focusKey === selector.slice(17, -2)
      return node.tag === selector
    })
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
  scrollIntoView() { this.scrolled = true }
  click() {
    if (this.disabled) return
    this.focus()
    this.handlers.click?.()
    if (this.tag === 'summary') this.parentElement.open = !this.parentElement.open
  }
  set textContent(text) { this.replaceChildren(text) }
  get textContent() { return this.children.map(child => child instanceof Element ? child.textContent : String(child)).join('') }
  setAttribute(key, value) { this.attrs[key] = String(value) }
  getAttribute(key) { return this.attrs[key] ?? null }
  removeAttribute(key) { delete this.attrs[key] }
  addEventListener(type, handler) { this.handlers[type] = handler }
  focus() { document.activeElement = this }
  press() { return this.handlers.click() }
}

export const descendants = node => [node, ...node.children.filter(child => child instanceof Element).flatMap(descendants)]
export const byClass = (node, name) => descendants(node).filter(child => child.className?.split(' ').includes(name))
