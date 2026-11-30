import EventEmitter from './EventEmitter'

/**
 * The size the game renders at: the window's, or an element's it was told to follow, like the editor's viewport.
 * Triggers `resize` when it changes.
 */
export default class Sizes extends EventEmitter {
  width: number
  height: number
  pixelRatio: number

  /** The element followed instead of the window */
  private element?: HTMLElement
  private observer?: ResizeObserver

  constructor() {
    super()

    this.width = window.innerWidth
    this.height = window.innerHeight
    this.pixelRatio = Math.min(window.devicePixelRatio, 2)

    window.addEventListener('resize', () => {
      // Following an element, its observer says when it changes; the window's size would be too big
      if (!this.element)
        this.setSize(window.innerWidth, window.innerHeight)
    })
  }

  setSize(width: number, height: number) {
    this.width = width
    this.height = height
    this.pixelRatio = Math.min(window.devicePixelRatio, 2)

    this.trigger('resize')
  }

  /**
   * Render at the size of `element` instead of the window's, following it as it changes, e.g. the editor's viewport
   * between its panels. Without an element, back to the window
   */
  follow(element?: HTMLElement) {
    this.observer?.disconnect()
    this.observer = undefined
    this.element = element

    if (!element) {
      this.setSize(window.innerWidth, window.innerHeight)
      return
    }

    const fit = () => {
      if (element.clientWidth && element.clientHeight && (element.clientWidth !== this.width || element.clientHeight !== this.height))
        this.setSize(element.clientWidth, element.clientHeight)
    }
    this.observer = new ResizeObserver(fit)
    this.observer.observe(element)
    fit()
  }
}
