// A single-component stand-in for React's hook runtime, so a hook can be
// rendered under node:test without react-dom. test/_hookHarness.js points
// the package's `import ... from 'react'` here. It implements what the
// package's hooks use with React's semantics where they matter to them:
// state setters bail out on Object.is-equal values and schedule one
// re-render (microtask); effects run after a render whose deps changed,
// each previous cleanup first; unmount runs every cleanup.

let current = null;

function depsChanged(prev, next) {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) if (!Object.is(prev[i], next[i])) return true;
  return false;
}

function slot(init) {
  const inst = current;
  if (!inst) throw new Error('hook called outside renderHook');
  const i = inst.index;
  inst.index += 1;
  if (!(i in inst.slots)) inst.slots[i] = init();
  return { inst, s: inst.slots[i] };
}

function scheduleRender(inst) {
  if (inst.unmounted || inst.scheduled) return;
  inst.scheduled = true;
  queueMicrotask(() => {
    inst.scheduled = false;
    if (!inst.unmounted) inst.render();
  });
}

export function useState(initial) {
  const { inst, s } = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
  if (!s.set) {
    s.set = (v) => {
      const next = typeof v === 'function' ? v(s.value) : v;
      if (Object.is(next, s.value)) return;
      s.value = next;
      scheduleRender(inst);
    };
  }
  return [s.value, s.set];
}

export function useReducer(reducer, initialArg, init) {
  const { inst, s } = slot(() => ({ value: init ? init(initialArg) : initialArg }));
  s.reducer = reducer;
  if (!s.dispatch) {
    s.dispatch = (action) => {
      const next = s.reducer(s.value, action);
      if (Object.is(next, s.value)) return;
      s.value = next;
      scheduleRender(inst);
    };
  }
  return [s.value, s.dispatch];
}

export function useRef(initial) {
  return slot(() => ({ current: initial })).s;
}

export function useMemo(factory, deps) {
  const { s } = slot(() => ({ deps: null, value: undefined, init: false }));
  if (!s.init || depsChanged(s.deps, deps)) {
    s.value = factory();
    s.deps = deps;
    s.init = true;
  }
  return s.value;
}

export function useCallback(fn, deps) {
  return useMemo(() => fn, deps);
}

export function useEffect(effect, deps) {
  const { inst, s } = slot(() => ({ deps: null, cleanup: null, ran: false }));
  if (!s.ran || deps === undefined || depsChanged(s.deps, deps)) {
    s.deps = deps;
    s.ran = true;
    inst.pendingEffects.push(() => {
      if (typeof s.cleanup === 'function') s.cleanup();
      const out = effect();
      s.cleanup = typeof out === 'function' ? out : null;
    });
    inst.effectSlots.add(s);
  }
}

export const useLayoutEffect = useEffect;

export function useSyncExternalStore(subscribe, getSnapshot) {
  const { inst, s } = slot(() => ({ unsub: null, subscribe: null }));
  if (s.subscribe !== subscribe) {
    if (s.unsub) s.unsub();
    s.subscribe = subscribe;
    s.unsub = subscribe(() => scheduleRender(inst));
    inst.cleanups.add(() => { if (s.unsub) s.unsub(); });
  }
  return getSnapshot();
}

export function createContext(defaultValue) {
  return { _currentValue: defaultValue, Provider: 'Provider' };
}

export function useContext(context) {
  return context._currentValue;
}

export function createElement(type, props, ...children) {
  return { type, props: { ...(props || {}), children } };
}

/**
 * Render `hook(props)` as the only component. Returns a handle whose
 * `result` is the latest return value.
 */
export function renderHook(hook, props) {
  const inst = {
    slots: [],
    index: 0,
    props,
    result: undefined,
    pendingEffects: [],
    effectSlots: new Set(),
    cleanups: new Set(),
    scheduled: false,
    unmounted: false,
    renders: 0,
    render() {
      current = inst;
      inst.index = 0;
      try {
        inst.result = hook(inst.props);
      } finally {
        current = null;
      }
      inst.renders += 1;
      const effects = inst.pendingEffects;
      inst.pendingEffects = [];
      for (const run of effects) run();
    },
    rerender(nextProps) {
      if (nextProps !== undefined) inst.props = nextProps;
      inst.render();
    },
    unmount() {
      if (inst.unmounted) return;
      inst.unmounted = true;
      for (const s of inst.effectSlots) {
        if (typeof s.cleanup === 'function') s.cleanup();
        s.cleanup = null;
      }
      for (const c of inst.cleanups) c();
    },
  };
  inst.render();
  return inst;
}

export default {
  useState, useReducer, useRef, useMemo, useCallback, useEffect, useLayoutEffect,
  useSyncExternalStore, createContext, useContext, createElement,
};
