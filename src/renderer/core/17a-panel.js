/* TailRef · reusable panel state/component.
   Mevcut app-level showPanel/hidePanel ile çakışmaz; yalnızca standard
   class/ARIA/state + lifecycle sağlar. Floating/docking app katmanı kalır. */
'use strict';

class TailRefPanel {
  constructor({ element, name = 'panel', storageKey = null, trigger = null } = {}) {
    this.element = element;
    this.name = name;
    this.storageKey = storageKey;
    this.trigger = trigger;
    this.element?.classList.add('tailrefPanel');
    this.element?.setAttribute('data-tailref-panel', name);
    this.syncOpen();
    this.syncCollapsed();
  }

  static attach(options) { return new TailRefPanel(options); }

  get open() { return !!this.element && !this.element.hidden; }
  get collapsed() { return !!this.element?.classList.contains('tailrefPanel--collapsed'); }

  setOpen(open, { persist = true } = {}) {
    if (!this.element) return this;
    this.element.hidden = !open;
    this.syncOpen();
    this.persist('open', open, persist);
    this.dispatch(open ? 'tailref-panel-open' : 'tailref-panel-close');
    return this;
  }

  setCollapsed(collapsed, { persist = true } = {}) {
    this.element?.classList.toggle('tailrefPanel--collapsed', !!collapsed);
    this.syncCollapsed();
    this.persist('collapsed', !!collapsed, persist);
    return this;
  }

  syncOpen() {
    const open = this.open;
    this.element?.classList.toggle('tailrefPanel--open', open);
    this.trigger?.setAttribute('aria-expanded', String(open));
    return open;
  }

  syncCollapsed() {
    const collapsed = this.collapsed;
    this.element?.setAttribute('aria-expanded', String(!collapsed));
    return collapsed;
  }

  persist(key, value, enabled) {
    if (!enabled || !this.storageKey) return;
    try { localStorage.setItem(`${this.storageKey}.${key}`, JSON.stringify(value)); } catch { /* noop */ }
  }

  restore() {
    if (!this.storageKey) return this;
    try {
      const open = localStorage.getItem(`${this.storageKey}.open`);
      const collapsed = localStorage.getItem(`${this.storageKey}.collapsed`);
      if (open != null) this.setOpen(JSON.parse(open), { persist: false });
      if (collapsed != null) this.setCollapsed(JSON.parse(collapsed), { persist: false });
    } catch { /* bozuk kayıt */ }
    return this;
  }

  focusFirst() {
    const first = this.element?.querySelector('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
    first?.focus?.();
    return first || null;
  }

  dispatch(type) {
    this.element?.dispatchEvent(new CustomEvent(type, { bubbles: true, detail: { name: this.name } }));
  }

  destroy() {
    this.trigger = null;
    this.element = null;
  }
}

window.TailRefPanel = TailRefPanel;
