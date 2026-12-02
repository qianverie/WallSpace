'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const geometry = require('../renderer/framing');

const source = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const monitors = [
  { active: true, index: 0, id: 'primary', x: 0, y: 0, width: 1920, height: 1080 },
  { active: true, index: 1, id: 'portrait', x: -1080, y: -420, width: 1080, height: 1920 }
];
const item = id => ({ id, title: id, fullUrl: 'original/' + id, thumbUrl: 'thumb/' + id });

// Exercise app.js and its registered listeners with deterministic DOM, IPC, image and clock substitutes.
class Surface extends EventTarget {
  constructor() {
    super();
    const classes = new Set();
    this.classList = {
      add: (...values) => values.forEach(v => classes.add(v)),
      remove: (...values) => values.forEach(v => classes.delete(v)),
      contains: v => classes.has(v),
      toggle: (v, on) => on ? classes.add(v) : classes.delete(v)
    };
    this.dataset = {};
    this.style = { setProperty(k, v) { this[k] = v; } };
    this.children = [];
    this.nodes = new Map();
    this.clientWidth = 1600;
    this.clientHeight = 900;
    this.scrollTop = 0;
    this.value = '';
    this.attributes = new Map();
    this.isConnected = true;
  }
  get childElementCount() { return this.children.length; }
  getContext() {
    return this.context ||= {
      createPattern: image => image, resetTransform() {}, clearRect() {}, fillRect() {},
      setTransform(...values) { this.transform = values; }
    };
  }
  setPointerCapture(id) { this.pointer = id; }
  hasPointerCapture(id) { return this.pointer === id; }
  releasePointerCapture() { this.pointer = null; }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight, bottom: this.clientHeight };
  }
  querySelector(s) {
    if (!this.nodes.has(s)) this.nodes.set(s, new Surface());
    return this.nodes.get(s);
  }
  querySelectorAll() { return []; }
  closest() { return null; }
  contains(el) { return this.children.includes(el); }
  setAttribute(k, v) { this.attributes.set(k, v); }
  getAttribute(k) { return this.attributes.get(k) ?? null; }
  removeAttribute(k) { this.attributes.delete(k); }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.append(node); }
  insertBefore(node) { this.append(node); }
  replaceChildren(...nodes) { this.children = nodes; }
  cloneNode() { return new Surface(); }
  before() {}
  remove() { this.isConnected = false; }
  animate() { return { cancel() {} }; }
  blur() {}
  focus() {}
  fire(type, values = {}) {
    const event = new Event(type, { cancelable: true });
    Object.assign(event, values);
    this.dispatchEvent(event);
    return event;
  }
}

function harness(overrides = {}, reduced = true) {
  const document = new Surface(), window = new Surface();
  document.documentElement = new Surface();
  document.createElement = () => new Surface();
  const $ = sel => document.querySelector(sel);
  const modeWords = ['window', 'immersive'].map(mode => {
    const word = document.createElement('span');
    word.dataset.mode = mode;
    return word;
  });
  const ratingWords = Array.from({ length: 3 }, () => new Surface());
  document.querySelectorAll = selector => ({ '.mode-word': modeWords, '.rating-word': ratingWords })[selector] || [];
  const timers = new Map(), frames = new Map(), events = new Map();
  let serial = 0;
  const schedule = map => fn => { map.set(++serial, fn); return serial; };
  const images = [];
  const media = Object.assign(new Surface(), { matches: reduced });
  let similarId = 0;
  const api = {
    beginSimilar: () => ({ generation: 0, requestId: ++similarId }),
    similarCurrent: () => true,
    bootstrap: () => new Promise(() => {}),
    readStatus: async () => ({}),
    on: (name, fn) => events.set(name, fn),
    aiCancel() {},
    ...overrides
  };
  const context = vm.createContext({
    window, document, screen: { width: 1920, height: 1080 }, devicePixelRatio: 1,
    requestAnimationFrame: schedule(frames), cancelAnimationFrame: id => frames.delete(id),
    setTimeout: schedule(timers), clearTimeout: id => timers.delete(id),
    localStorage: { getItem: () => null, setItem() {} }, matchMedia: () => media,
    getComputedStyle: () => ({}), HTMLButtonElement: class {}, CSS: { escape: s => s },
    Image: class extends Surface {
      constructor() { super(); this.naturalWidth = 1600; this.naturalHeight = 1000; images.push(this); }
      async decode() {}
    },
    ResizeObserver: class { observe() {} },
    IntersectionObserver: class { observe() {} unobserve() {} }
  });
  Object.assign(window, { wsp: api, framingGeometry: geometry, innerWidth: 1600, innerHeight: 900 });
  context.framingGeometry = geometry;
  const run = code => vm.runInContext(code, context);
  run(source('core/character-catalog.js'));
  run(source('renderer/search.js'));
  run(source('renderer/app.js'));
  run('bind(); bindWindowDrag(); bindApiEvents();');
  const state = run('S');
  state.monitors = monitors;
  // Discard only the startup layout frame.
  frames.clear();
  const open = (id, dir = 0) => {
    state.filtered = [item(id)];
    run('openDetail')(state.filtered[0], null, dir);
    return images.slice(-2);
  };
  const tick = () => {
    for (const [id, fn] of [...frames]) {
      frames.delete(id);
      fn(serial * 16);
    }
  };
  return { $, document, window, media, events, state, run, frames, timers, tick, images, open };
}

module.exports = { harness, monitors, item, source };
