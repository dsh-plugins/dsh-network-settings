/** 局部方法与全局函数补丁，卸载后即使外层仍有包装也退化为直通原函数。 */
export interface PatchHandle<T = unknown> {
  dispose(): void;
  readonly active: boolean;
  readonly original: T;
}

export function patchSlot<T = unknown>(
  target: object,
  key: PropertyKey,
  wrap: (original: T) => T,
): PatchHandle<T> {
  if (target === null || !['object', 'function'].includes(typeof target)) {
    throw new TypeError('patchSlot: target must be an object');
  }
  if (typeof wrap !== 'function') {
    throw new TypeError('patchSlot: wrap must be a function');
  }
  const object = target as Record<PropertyKey, unknown>;
  const current = object[key];
  if (typeof current !== 'function') {
    throw new TypeError(`patchSlot: ${String(key)} is ${typeof current}, not a function`);
  }
  const original = current as T & Function;
  const implementation = wrap(original);
  if (typeof implementation !== 'function') {
    throw new TypeError('patchSlot: wrap must return a function');
  }
  let active = true;
  const wrapper = new Proxy(original, {
    apply(_target, self, args) {
      return Reflect.apply(active ? (implementation as Function) : original, self, args);
    },
    construct(_target, args, newTarget) {
      return Reflect.construct(active ? (implementation as Function) : original, args, newTarget);
    },
  }) as unknown as T;
  object[key] = wrapper;
  return {
    get active() {
      return active;
    },
    get original() {
      return original;
    },
    dispose() {
      if (!active) return;
      active = false;
      if (object[key] === wrapper) {
        object[key] = original;
      }
    },
  };
}

export function patchGlobal<T = unknown>(
  key: PropertyKey,
  wrap: (original: T) => T,
  scope: object = globalThis,
): PatchHandle<T> {
  return patchSlot(scope, key, wrap);
}

export function patchMethod<T extends object, K extends keyof T>(
  target: T,
  key: K,
  wrap: (original: T[K]) => T[K],
): PatchHandle<T[K]> {
  return patchSlot(target, key, wrap);
}
