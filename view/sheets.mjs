
import { stateLabels } from '../bench/measure.mjs';
import { button, element } from './dom.mjs';
import { drawMap } from './draw.mjs';

function stationNode(station) {
  return element('li', {}, [
    element('strong', { text: station.name }),
    element('div', { text: station.depth.toFixed(2) + ' m' }),
    element('div', { text: station.note }),
  ]);
}

function sheetBody(page) {
  const description = [
    element('p', { text: page.notes.summary, dataset: { paragraph: 0 } }),
    ...page.notes.paragraphs.map((text, index) => element('p', {
      text,
      dataset: { paragraph: index + 1 },
    })),
  ];
  const canvas = element('canvas', {
    role: 'img',
    'aria-label': page.entry.title + '测绘栅格',
  });
  drawMap(canvas, page);
  const figure = element('figure', {}, [
    canvas,
    element('figcaption', {
      text: '测绘栅格 ' + page.width + ' × ' + page.height + ' · 标称比例 ' + page.notes.scale,
    }),
  ]);
  const list = element('ul', { className: 'station-list' }, page.notes.stations.map(stationNode));
  return element('div', { className: 'sheet-details' }, [
    ...description,
    figure,
    element('p', { text: page.notes.waterLevel }),
    list,
  ]);
}

function createSheet(entry) {
  const actions = element('div', { className: 'sheet-actions' });
  const heading = element('div', {}, [
    element('h3', { text: entry.label + ' · ' + entry.title }),
    element('p', { text: '卷内第 ' + entry.ordinal + ' 张 · ' + entry.sector, className: 'small' }),
  ]);
  const body = element('div');
  const root = element('article', {
    className: 'sheet',
    dataset: { sheet: entry.id, ordinal: entry.ordinal },
  }, [element('header', {}, [heading, actions]), body]);
  return { root, actions, body, state: undefined, page: null, error: '' };
}

function showSheet(slot, entry, record, mode) {
  slot.root.dataset.mode = mode;
  if (slot.state === record.state && slot.page === record.page && slot.error === record.error) {
    return;
  }
  slot.root.dataset.state = record.state;
  slot.state = record.state;
  slot.page = record.page;
  slot.error = record.error;
  const actions = [button('复制定位', 'link', entry.id)];
  if (record.page) {
    actions.push(button('正文交接', 'notes', entry.id), button('下载图件', 'image', entry.id));
    slot.body.replaceChildren(sheetBody(record.page));
  } else {
    const reason = record.error ? ' · ' + record.error : '';
    slot.body.replaceChildren(element('p', {
      className: 'sheet-status',
      text: stateLabels[record.state] + reason,
    }));
    if (record.state === 'error') actions.push(button('重读该页', 'retry', entry.id));
  }
  slot.actions.replaceChildren(...actions);
}

export class SheetsPane {
  constructor(root, desk) {
    this.root = root;
    this.desk = desk;
    this.slots = new Map();
    this.session = null;
    this.windowKey = 0;
    this.restoring = false;
    this.restoreRetry = 0;
    this.restoreAttempts = 0;
    this.visibilityQueued = false;
    this.onVisibility = this.onVisibility.bind(this);
    this.root.addEventListener('scroll', this.onVisibility, { passive: true });
    window.addEventListener('scroll', this.onVisibility, { passive: true, capture: true });
    window.addEventListener('resize', this.onVisibility, { passive: true });
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(this.onVisibility);
    }
  }

  onVisibility() {
    this.capturePosition();
    if (this.visibilityQueued) return;
    this.visibilityQueued = true;
    requestAnimationFrame(() => {
      this.visibilityQueued = false;
      this.refreshVisibility();
    });
  }

  refreshVisibility() {
    if (!this.desk?.store) return false;
    const rootTop = this.root.getBoundingClientRect().top;
    const rootBottom = rootTop + this.root.clientHeight;
    let coldVisible = false;
    for (const slot of this.slots.values()) {
      const bounds = slot.root.getBoundingClientRect();
      if (bounds.bottom > rootTop && bounds.top < rootBottom) {
        if (this.desk.store.state(slot.root.dataset.sheet).state === 'cold') {
          coldVisible = true;
          this.requestEntry(slot);
        }
      }
    }
    return coldVisible;
  }

  // A cold slot's placeholder keeps its real position unknown until neighbour
  // content loads and reflows. Re-check until every visible slot has been asked for.
  settleVisibility(attempt = 0) {
    if (this.settleToken !== this.session) return;
    const pending = this.refreshVisibility();
    if (pending && attempt < 600) {
      requestAnimationFrame(() => this.settleVisibility(attempt + 1));
    }
  }

  requestEntry(slot) {
    const store = this.desk?.store;
    const entry = store && this.desk.volume.directory.get(slot.root.dataset.sheet);
    if (entry && store.state(entry.id).state === 'cold') {
      store.open(entry, '阅读窗');
    }
  }

  watch(slot) {
    this.resizeObserver?.observe(slot.root);
  }

  contentTop() {
    const styles = getComputedStyle(this.root);
    return this.root.getBoundingClientRect().top
      + this.root.clientTop
      + parseFloat(styles.paddingTop);
  }

  activePosition() {
    const top = this.contentTop();
    let active = null;
    for (const slot of this.slots.values()) {
      const bounds = slot.root.getBoundingClientRect();
      if (bounds.bottom > top) {
        active = { slot, bounds };
        break;
      }
    }
    if (!active) return null;
    return {
      ordinal: Number(active.slot.root.dataset.ordinal),
      offset: Math.max(0, Math.round(top - active.bounds.top)),
    };
  }

  capturePosition() {
    if (this.restoring) return;
    const position = this.activePosition();
    if (position) this.desk.rememberPosition(position);
  }

  applyRestore(desk) {
    const target = desk.pendingRestore;
    if (!target) return;
    const entry = desk.volume.directory.at(target.ordinal);
    const slot = entry ? this.slots.get(entry.id) : null;
    if (!slot) {
      if (!desk.window.entries().some((item) => item.ordinal === target.ordinal)) {
        desk.pendingRestore = null;
      }
      return;
    }
    const record = desk.store.state(slot.root.dataset.sheet);
    if (record.state !== 'ready' && record.state !== 'error') {
      this.requestEntry(slot);
      if (!this.restoreRetry) {
        this.restoreAttempts = 0;
        this.restoreRetry = requestAnimationFrame(() => this.retryRestore(desk));
      }
      return;
    }
    this.restoreRetry = 0;
    const bounds = slot.root.getBoundingClientRect();
    const maximum = Math.max(0, this.root.scrollHeight - this.root.clientHeight);
    const next = Math.min(
      maximum,
      Math.max(0, this.root.scrollTop + bounds.top - this.contentTop() + target.offset),
    );
    this.restoring = true;
    this.root.scrollTop = next;
    desk.pendingRestore = null;
    requestAnimationFrame(() => {
      this.restoring = false;
      this.capturePosition();
    });
  }

  retryRestore(desk) {
    this.restoreRetry = 0;
    if (!desk.pendingRestore) return;
    this.restoreAttempts += 1;
    if (this.restoreAttempts > 600) {
      desk.pendingRestore = null;
      return;
    }
    this.applyRestore(desk);
  }

  sync(desk) {
    if (!desk.window) return;
    const entries = desk.window.entries();
    if (this.session !== desk.store || this.windowKey !== desk.lifecycle) {
      const prior = this.session === desk.store ? this.slots : new Map();
      this.resizeObserver?.disconnect();
      if (this.restoreRetry) {
        cancelAnimationFrame(this.restoreRetry);
        this.restoreRetry = 0;
      }
      this.session = desk.store;
      this.windowKey = desk.lifecycle;
      this.slots = new Map(entries.map((entry) => [entry.id, prior.get(entry.id) ?? createSheet(entry)]));
      this.root.replaceChildren(...[...this.slots.values()].map((slot) => slot.root));
      this.root.scrollTop = 0;
      for (const slot of this.slots.values()) {
        this.watch(slot);
      }
      this.settleToken = this.session;
      this.onVisibility();
      requestAnimationFrame(() => this.settleVisibility(0));
    }
    for (const entry of entries) {
      showSheet(this.slots.get(entry.id), entry, desk.store.state(entry.id), desk.window.mode);
    }
    this.applyRestore(desk);
  }

  canvas(id) {
    return this.slots.get(id)?.root.querySelector('canvas');
  }
}
