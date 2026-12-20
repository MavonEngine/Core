/** A listener for one event. Its parameter type is what the listener expects the event to carry: nothing checks it */
export type EventCallback<T = unknown> = (event: T) => void

// A mixin's base class must take `...args: any[]` (TS2545), so the classes it mixes into keep their constructors
// eslint-disable-next-line ts/no-explicit-any
export function EventEmitterMixin<TBase extends new (...args: any[]) => object>(Base: TBase) {
  return class extends Base {
    callbacks: { [key: string]: EventCallback[] } = {}

    on<T = unknown>(event: string, callback: EventCallback<T>) {
      const cb = callback as EventCallback
      if (!this.callbacks[event]) {
        this.callbacks[event] = [cb]
      }
      else {
        this.callbacks[event].push(cb)
      }
    }

    off<T = unknown>(event: string, callback: EventCallback<T>) {
      if (this.callbacks[event]) {
        this.callbacks[event] = this.callbacks[event].filter(cb => cb !== callback)
      }
    }

    trigger(name: string, event?: unknown) {
      if (this.callbacks[name]) {
        this.callbacks[name].forEach((callback) => {
          callback(event)
        })
      }
    }
  }
}

export default class EventEmitter extends EventEmitterMixin(class {}) {}
