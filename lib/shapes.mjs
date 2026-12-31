// Shapes (rectangle, ellipse, line, arrow), which pdf.js has no tool for.
//
// They are drawn as SVG on top of the pages and only handed to pdf.js while
// saving, as the vector drawing it otherwise writes for signatures. The result
// is a standard stamp annotation that every PDF app displays. Its title holds
// what's needed to edit the shape again after reopening the file.

const KEY = 'pdfjs_internal_editor_shape_'; // the worker only saves this prefix
const META = 'PDFMarkup:v1';
const TYPES = ['rect', 'ellipse', 'line', 'arrow'];
const STAMP_MODE = 13; // AnnotationEditorType.STAMP
const SVG = 'http://www.w3.org/2000/svg';
const MIN_DRAG = 4; // screen pixels
const HIT = 6;

const LABELS = {
  en: {
    button: 'Shapes',
    rect: 'Rectangle',
    ellipse: 'Ellipse',
    line: 'Line',
    arrow: 'Arrow',
    color: 'Color',
    filled: 'Filled',
    width: 'Thickness',
  },
  de: {
    button: 'Formen',
    rect: 'Rechteck',
    ellipse: 'Ellipse',
    line: 'Linie',
    arrow: 'Pfeil',
    color: 'Farbe',
    filled: 'Gefüllt',
    width: 'Stärke',
  },
};

const isClosed = (type) => type === 'rect' || type === 'ellipse';
const isFilled = (shape) => shape.filled && isClosed(shape.type);
const headLength = (width) => Math.max(10, width * 4);

// How far a shape's drawing reaches beyond its two defining points.
function padding(shape) {
  if (shape.type === 'arrow') {
    return headLength(shape.width) + shape.width / 2;
  }
  if (shape.type === 'line') {
    return shape.width / 2 + 1;
  }
  return isFilled(shape) ? 0 : shape.width / 2;
}

// The paths in PDF coordinates, in the format pdf.js' worker expects: a start
// point, then six numbers per segment (NaN-prefixed ones are straight lines).
// Screen and file are both drawn from these.
function outlines(shape) {
  const [ax, ay] = shape.a;
  const [bx, by] = shape.b;
  const start = (x, y) => [NaN, NaN, NaN, NaN, x, y];
  const poly = (...points) => [
    ...start(...points[0]),
    ...points.slice(1).flatMap(([x, y]) => [NaN, NaN, NaN, NaN, x, y]),
  ];
  switch (shape.type) {
    case 'rect':
      return [poly([ax, ay], [bx, ay], [bx, by], [ax, by], [ax, ay])];
    case 'ellipse': {
      const cx = (ax + bx) / 2;
      const cy = (ay + by) / 2;
      const rx = Math.abs(bx - ax) / 2;
      const ry = Math.abs(by - ay) / 2;
      const kx = rx * 0.5522847498;
      const ky = ry * 0.5522847498;
      return [
        [
          ...start(cx + rx, cy),
          ...[cx + rx, cy + ky, cx + kx, cy + ry, cx, cy + ry],
          ...[cx - kx, cy + ry, cx - rx, cy + ky, cx - rx, cy],
          ...[cx - rx, cy - ky, cx - kx, cy - ry, cx, cy - ry],
          ...[cx + kx, cy - ry, cx + rx, cy - ky, cx + rx, cy],
        ],
      ];
    }
    case 'line':
      return [poly(shape.a, shape.b)];
    case 'arrow': {
      const angle = Math.atan2(by - ay, bx - ax);
      const length = Math.min(headLength(shape.width), Math.hypot(bx - ax, by - ay));
      const side = (turn) => [
        bx - length * Math.cos(angle + turn),
        by - length * Math.sin(angle + turn),
      ];
      return [
        poly(shape.a, shape.b),
        poly(side(Math.PI / 6), shape.b, side(-Math.PI / 6)),
      ];
    }
  }
}

function pathData(shape) {
  return outlines(shape)
    .map((line) => {
      let d = `M${line[4]} ${line[5]}`;
      for (let i = 6; i < line.length; i += 6) {
        d += Number.isNaN(line[i])
          ? `L${line[i + 4]} ${line[i + 5]}`
          : `C${line.slice(i, i + 6).join(' ')}`;
      }
      return d;
    })
    .join('');
}

const hexToRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

// --- Stored form -------------------------------------------------------------

function toAnnotation(shape, pdfjs) {
  const { a, b } = shape;
  const pad = padding(shape);
  return {
    annotationType: pdfjs.AnnotationEditorType.SIGNATURE,
    isSignature: true,
    pageIndex: shape.pageIndex,
    areContours: isFilled(shape),
    color: hexToRgb(shape.color),
    thickness: shape.width,
    lines: outlines(shape),
    rect: [
      Math.min(a[0], b[0]) - pad,
      Math.min(a[1], b[1]) - pad,
      Math.max(a[0], b[0]) + pad,
      Math.max(a[1], b[1]) + pad,
    ],
    rotation: 0,
    user: [
      META,
      shape.type,
      shape.color,
      Number(shape.filled),
      shape.width,
      Number(a[0] > b[0]),
      Number(a[1] > b[1]),
    ].join(':'),
  };
}

// The geometry comes from the annotation's rectangle, so that moving or
// resizing the shape in another PDF app is respected.
function fromAnnotation(data) {
  const title = data.titleObj?.str;
  if (!title?.startsWith(`${META}:`)) {
    return null;
  }
  const [type, color, filled, width, flipX, flipY] = title
    .slice(META.length + 1)
    .split(':');
  if (!TYPES.includes(type) || !/^#[0-9a-f]{6}$/i.test(color) || !(width > 0)) {
    return null;
  }
  const shape = {
    type,
    color,
    filled: filled === '1',
    width: Number(width),
    pageIndex: data.pageIndex,
  };
  const pad = padding(shape);
  const [x0, y0, x1, y1] = data.rect;
  const xs = [x0 + pad, x1 - pad];
  const ys = [y0 + pad, y1 - pad];
  shape.a = [xs[Number(flipX)], ys[Number(flipY)]];
  shape.b = [xs[1 - flipX], ys[1 - flipY]];
  return shape;
}

// --- Hit testing (PDF coordinates) -------------------------------------------

function distanceToSegment([px, py], [ax, ay], [bx, by]) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

function hits(shape, point, tolerance) {
  const reach = tolerance + shape.width / 2;
  const [x, y] = point;
  const { a, b } = shape;
  if (shape.type === 'rect') {
    const x0 = Math.min(a[0], b[0]);
    const x1 = Math.max(a[0], b[0]);
    const y0 = Math.min(a[1], b[1]);
    const y1 = Math.max(a[1], b[1]);
    const within = (d) => x >= x0 - d && x <= x1 + d && y >= y0 - d && y <= y1 + d;
    return within(isFilled(shape) ? tolerance : reach) && (isFilled(shape) || !within(-reach));
  }
  if (shape.type === 'ellipse') {
    const rx = Math.abs(b[0] - a[0]) / 2;
    const ry = Math.abs(b[1] - a[1]) / 2;
    const dx = x - (a[0] + b[0]) / 2;
    const dy = y - (a[1] + b[1]) / 2;
    const within = (d) =>
      rx + d > 0 && ry + d > 0 && (dx / (rx + d)) ** 2 + (dy / (ry + d)) ** 2 <= 1;
    return within(isFilled(shape) ? tolerance : reach) && (isFilled(shape) || !within(-reach));
  }
  // The arrow head is small enough to count as part of its tip.
  return (
    distanceToSegment(point, a, b) <= reach ||
    (shape.type === 'arrow' &&
      Math.hypot(x - b[0], y - b[1]) <= headLength(shape.width) / 2 + tolerance)
  );
}

const handlesOf = ({ type, a, b }) =>
  isClosed(type) ? [a, [b[0], a[1]], b, [a[0], b[1]]] : [a, b];

// Shift: squares and circles, or lines in 45 degree steps.
function constrain(type, fixed, point) {
  const dx = point[0] - fixed[0];
  const dy = point[1] - fixed[1];
  if (isClosed(type)) {
    const size = Math.max(Math.abs(dx), Math.abs(dy));
    return [fixed[0] + Math.sign(dx || 1) * size, fixed[1] + Math.sign(dy || 1) * size];
  }
  const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  const length = Math.hypot(dx, dy);
  return [fixed[0] + length * Math.cos(angle), fixed[1] + length * Math.sin(angle)];
}

// --- Tool --------------------------------------------------------------------

export function initShapes(app, { history }) {
  const pdfjs = globalThis.pdfjsLib;
  const { pdfViewer, eventBus } = app;
  const { viewerContainer } = app.appConfig;
  const root = document.documentElement;
  const getUIManager = () => pdfViewer._layerProperties.annotationEditorUIManager;

  const shapes = new Map(); // key -> shape; replaced, never mutated
  const saved = new Map(); // key -> { id, popupRef, shape, hidden }
  const savedIds = new Set(); // annotation ids of saved shapes
  let nextKey = 1;
  let selected = null;
  let active = false;
  let dragging = false;
  const style = { type: 'rect', color: '#d32f2f', filled: false, width: 3 };

  // Keep pdf.js from turning saved shapes into (image) editors of its own.
  const { getEditableAnnotations } = pdfjs.AnnotationLayer.prototype;
  pdfjs.AnnotationLayer.prototype.getEditableAnnotations = function () {
    return [...getEditableAnnotations.call(this)].filter(
      (element) => !savedIds.has(element.data.id)
    );
  };

  // --- Drawing ---------------------------------------------------------------

  const element = (name, attributes, parent) => {
    const node = document.createElementNS(SVG, name);
    for (const [key, value] of Object.entries(attributes)) {
      node.setAttribute(key, value);
    }
    parent?.append(node);
    return node;
  };

  // Filled shapes go below what gets added to the page (they're backgrounds),
  // outlines and lines above (they're markers). Saving keeps that order.
  function renderPage(pageIndex) {
    const view = pdfViewer.getPageView(pageIndex);
    if (!view?.div) {
      return;
    }
    view.div.querySelectorAll(':scope > .shapeLayer').forEach((n) => n.remove());
    for (const id of savedIds) {
      const section = view.div.querySelector(`[data-annotation-id="${id}"]`);
      if (section) {
        section.classList.add('savedShape');
        section.classList.toggle('hiddenShape', isHidden(id));
      }
    }
    const { viewport } = view;
    const layer = (className) => {
      const svg = element('svg', {
        class: `shapeLayer ${className}`,
        viewBox: `0 0 ${viewport.width} ${viewport.height}`,
        preserveAspectRatio: 'none',
        'aria-hidden': 'true',
      });
      element('g', { transform: `matrix(${viewport.transform.join(' ')})` }, svg);
      return svg;
    };
    const below = layer('below');
    const above = layer('above');
    for (const [key, shape] of shapes) {
      // Untouched saved shapes are still drawn by pdf.js itself.
      const origin = saved.get(key);
      if (shape.pageIndex !== pageIndex || (origin && !origin.hidden)) {
        continue;
      }
      const filled = isFilled(shape);
      element(
        'path',
        {
          d: pathData(shape),
          fill: filled ? shape.color : 'none',
          stroke: filled ? 'none' : shape.color,
          'stroke-width': shape.width,
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
        },
        (filled ? below : above).firstChild
      );
    }
    const current = shapes.get(selected);
    if (current?.pageIndex === pageIndex) {
      const g = above.firstChild;
      const { a, b } = current;
      if (isClosed(current.type)) {
        element('path', { class: 'shapeOutline', d: pathData({ ...current, type: 'rect' }) }, g);
      }
      for (const [x, y] of handlesOf({ type: current.type, a, b })) {
        for (const className of ['shapeHandleRing', 'shapeHandle']) {
          element('path', { class: className, d: `M${x} ${y}h0` }, g);
        }
      }
    }
    const editorLayer = view.div.querySelector(':scope > .annotationEditorLayer');
    if (editorLayer) {
      editorLayer.before(below);
      editorLayer.after(above);
    } else {
      view.div.append(below, above);
    }
  }

  const isHidden = (id) => [...saved.values()].some((o) => o.id === id && o.hidden);

  // pdf.js leaves annotations out of a page which its storage reports as
  // modified; report the saved shapes that ours have replaced.
  function hideInStorage(storage) {
    const prototype = Object.getPrototypeOf(storage);
    const { get } = Object.getOwnPropertyDescriptor(prototype, 'modifiedIds');
    Object.defineProperty(storage, 'modifiedIds', {
      configurable: true,
      get() {
        const { ids, hash } = get.call(storage);
        const hidden = [...saved.values()].filter((o) => o.hidden).map((o) => o.id);
        return { ids: new Set([...ids, ...hidden]), hash: `${hash}:${hidden}` };
      },
    });
  }

  // Stop pdf.js from drawing a saved shape, so that only ours is visible.
  function hideSaved(origin) {
    origin.hidden = true;
    const view = pdfViewer.getPageView(origin.shape.pageIndex);
    view?.reset({
      keepAnnotationLayer: true,
      keepAnnotationEditorLayer: true,
      keepXfaLayer: true,
      keepTextLayer: true,
      keepCanvasWrapper: true,
    });
    pdfViewer.update();
  }

  function setShape(key, shape) {
    const pageIndex = (shape ?? shapes.get(key))?.pageIndex;
    const origin = saved.get(key);
    if (origin && !origin.hidden && shape !== origin.shape) {
      hideSaved(origin);
    }
    if (shape) {
      shapes.set(key, shape);
    } else {
      shapes.delete(key);
    }
    if (pageIndex !== undefined) {
      renderPage(pageIndex);
    }
  }

  // An undoable change; `before`/`after` are null for adding/deleting.
  function commit(key, before, after) {
    getUIManager().addCommands({
      cmd: () => setShape(key, after),
      undo: () => setShape(key, before),
      mustExec: true,
      shape: true,
    });
  }

  function select(key) {
    const previous = shapes.get(selected);
    selected = key;
    for (const shape of [previous, shapes.get(key)]) {
      if (shape) {
        renderPage(shape.pageIndex);
      }
    }
    syncPanel();
  }

  // --- Toolbar ---------------------------------------------------------------

  const t = LABELS[navigator.language?.startsWith('de') ? 'de' : 'en'];
  const container = document.createElement('div');
  container.id = 'editorShapes';
  container.className = 'toolbarButtonWithContainer';
  container.innerHTML = `
    <button id="editorShapesButton" class="toolbarButton" type="button" disabled
      aria-expanded="false" aria-haspopup="true" aria-controls="editorShapesParamsToolbar"
      title="${t.button}" aria-label="${t.button}"><span>${t.button}</span></button>
    <div class="editorParamsToolbar hidden doorHangerRight" id="editorShapesParamsToolbar">
      <div class="editorParamsToolbarContainer">
        <div class="shapeTypes" role="group" aria-label="${t.button}">
          ${TYPES.map(
            (type) => `<button class="toolbarButton" type="button" data-shape="${type}"
              title="${t[type]}" aria-label="${t[type]}"><span>${t[type]}</span></button>`
          ).join('')}
        </div>
        <div class="editorParamsSetter">
          <label for="editorShapeColor" class="editorParamsLabel">${t.color}</label>
          <input type="color" id="editorShapeColor" class="editorParamsColor">
        </div>
        <div class="editorParamsSetter">
          <label for="editorShapeFilled" class="editorParamsLabel">${t.filled}</label>
          <button id="editorShapeFilled" class="toggle-button" type="button"
            aria-label="${t.filled}" title="${t.filled}"></button>
        </div>
        <div class="editorParamsSetter">
          <label for="editorShapeWidth" class="editorParamsLabel">${t.width}</label>
          <input type="range" id="editorShapeWidth" class="editorParamsSlider" min="1" max="20" step="1">
        </div>
      </div>
    </div>`;
  document.getElementById('editorModeButtons').append(container);
  const button = container.querySelector('#editorShapesButton');
  const panel = container.querySelector('#editorShapesParamsToolbar');
  const typeButtons = [...container.querySelectorAll('[data-shape]')];
  const colorInput = container.querySelector('#editorShapeColor');
  const filledButton = container.querySelector('#editorShapeFilled');
  const widthInput = container.querySelector('#editorShapeWidth');

  function syncPanel() {
    // With a shape selected the panel shows (and changes) that shape.
    const shown = shapes.get(selected) ?? style;
    for (const typeButton of typeButtons) {
      const pressed = typeButton.dataset.shape === shown.type;
      typeButton.classList.toggle('toggled', pressed);
      typeButton.setAttribute('aria-pressed', pressed);
    }
    colorInput.value = shown.color;
    filledButton.setAttribute('aria-pressed', shown.filled);
    filledButton.disabled = !isClosed(shown.type);
    widthInput.value = shown.width;
    widthInput.disabled = isFilled(shown);
  }

  function changeStyle(change) {
    Object.assign(style, change);
    const before = shapes.get(selected);
    if (before && Object.entries(change).some(([k, v]) => before[k] !== v)) {
      commit(selected, before, { ...before, ...change });
    }
    syncPanel();
  }

  function setActive(value) {
    active = value;
    button.classList.toggle('toggled', value);
    button.setAttribute('aria-expanded', value);
    panel.classList.toggle('hidden', !value);
    root.classList.toggle('shapeTool', value);
    if (value) {
      syncPanel();
    }
  }

  function leaveEditorMode() {
    if (pdfViewer.annotationEditorMode > 0) {
      getUIManager()?.unselectAll();
      document.activeElement?.blur();
      eventBus.dispatch('switchannotationeditormode', { source: window, mode: 0 });
    }
  }

  button.addEventListener('click', () => {
    if (active) {
      setActive(false);
      select(null);
    } else {
      leaveEditorMode();
      setActive(true);
    }
  });
  for (const typeButton of typeButtons) {
    typeButton.addEventListener('click', () => {
      // Picking another shape means drawing a new one, not converting.
      select(null);
      style.type = typeButton.dataset.shape;
      syncPanel();
    });
  }
  colorInput.addEventListener('change', () => changeStyle({ color: colorInput.value }));
  filledButton.addEventListener('click', () =>
    changeStyle({ filled: filledButton.getAttribute('aria-pressed') !== 'true' })
  );
  widthInput.addEventListener('change', () =>
    changeStyle({ width: Number(widthInput.value) })
  );

  // --- Mouse and keyboard ----------------------------------------------------

  // Where the pointer is on a page, in PDF coordinates.
  function locate(pageIndex, { clientX, clientY }) {
    const view = pdfViewer.getPageView(pageIndex);
    const svg = view.div.querySelector(':scope > .shapeLayer');
    const box = (svg ?? view.div.querySelector('.canvasWrapper') ?? view.div).getBoundingClientRect();
    const { viewport } = view;
    const unit = viewport.width / box.width;
    const [x, y] = viewport.convertToPdfPoint(
      (clientX - box.left) * unit,
      (clientY - box.top) * unit
    );
    const [x0, y0, x1, y1] = view.pdfPage.view;
    return {
      point: [Math.max(x0, Math.min(x1, x)), Math.max(y0, Math.min(y1, y))],
      perPixel: unit / viewport.scale / pdfjs.PixelsPerInch.PDF_TO_CSS_UNITS,
    };
  }

  // What a pointer event would grab: a handle of the selection or a shape.
  function hitTest(event) {
    const page = event.target.closest?.('.page');
    const view = page && pdfViewer.getPageView(page.dataset.pageNumber - 1);
    if (!view?.pdfPage) {
      return null;
    }
    const pageIndex = view.id - 1;
    const { point, perPixel } = locate(pageIndex, event);
    const current = shapes.get(selected);
    if (current?.pageIndex === pageIndex) {
      const handle = handlesOf(current).findIndex(
        ([x, y]) => Math.hypot(x - point[0], y - point[1]) <= (HIT + 2) * perPixel
      );
      if (handle >= 0) {
        return { pageIndex, point, perPixel, key: selected, handle };
      }
    }
    // Topmost first: outlines are drawn over filled shapes, newer over older.
    const under = [...shapes]
      .filter(([, s]) => s.pageIndex === pageIndex && hits(s, point, HIT * perPixel))
      .reverse();
    const key =
      (under.find(([, s]) => !isFilled(s)) ?? under[0])?.[0] ?? null;
    // Images and text lying on top of a filled shape stay reachable.
    if (key && isFilled(shapes.get(key)) && isCovered(event, key)) {
      return { pageIndex, point, perPixel, key: null };
    }
    return { pageIndex, point, perPixel, key };
  }

  function isCovered(event, key) {
    if (event.target.closest('.annotationEditorLayer > div')) {
      return true;
    }
    const origin = saved.get(key);
    const section = event.target.closest('.annotationLayer section:not(.savedShape)');
    if (!section || !origin || origin.hidden) {
      return false;
    }
    const own = section.parentNode.querySelector(`[data-annotation-id="${origin.id}"]`);
    return !!(own?.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING);
  }

  const canGrab = () =>
    pdfViewer.annotationEditorMode === 0 ||
    root.classList.contains('automaticImageMode');

  function drag(down, hit) {
    const { pageIndex, perPixel } = hit;
    const key = hit.key ?? String(nextKey++);
    const before = shapes.get(hit.key) ?? null;
    const resizing = hit.handle !== undefined;
    // The corner or end point opposite to the dragged one stays put.
    let fixed = hit.point;
    if (resizing) {
      const corners = handlesOf(before);
      fixed = isClosed(before.type) ? corners[(hit.handle + 2) % 4] : corners[1 - hit.handle];
    }
    let after = before;
    let moved = false;
    const controller = new AbortController();
    const { signal } = controller;
    dragging = true;

    const move = (event) => {
      moved ||=
        Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) >= MIN_DRAG;
      if (!moved) {
        return;
      }
      let { point } = locate(pageIndex, event);
      if (!before || resizing) {
        const type = before?.type ?? style.type;
        if (event.shiftKey) {
          point = constrain(type, fixed, point);
        }
        const startMoves = resizing && !isClosed(type) && hit.handle === 0;
        after = {
          ...(before ?? style),
          pageIndex,
          a: startMoves ? point : fixed,
          b: startMoves ? fixed : point,
        };
      } else {
        const [x0, y0, x1, y1] = pdfViewer.getPageView(pageIndex).pdfPage.view;
        const { a, b } = before;
        const clamp = (d, min, max) => Math.max(min, Math.min(max, d));
        const dx = clamp(point[0] - fixed[0], x0 - Math.min(a[0], b[0]), x1 - Math.max(a[0], b[0]));
        const dy = clamp(point[1] - fixed[1], y0 - Math.min(a[1], b[1]), y1 - Math.max(a[1], b[1]));
        after = { ...before, a: [a[0] + dx, a[1] + dy], b: [b[0] + dx, b[1] + dy] };
      }
      selected = key;
      setShape(key, after); // preview; the undo step is recorded at the end
    };

    const end = (event) => {
      controller.abort();
      dragging = false;
      if (after === before) {
        if (!before) {
          select(null);
        }
        return;
      }
      const tooSmall =
        Math.hypot(after.b[0] - after.a[0], after.b[1] - after.a[1]) < MIN_DRAG * perPixel;
      setShape(key, before);
      if (event.type === 'pointerup' && !tooSmall) {
        commit(key, before, after);
      }
      select(shapes.has(key) ? key : null);
    };

    window.addEventListener('pointermove', move, { signal });
    window.addEventListener('pointerup', end, { signal });
    window.addEventListener('pointercancel', end, { signal });
  }

  viewerContainer.addEventListener(
    'pointerdown',
    (event) => {
      const { button: mouseButton, isPrimary, ctrlKey, metaKey, altKey } = event;
      if (mouseButton !== 0 || !isPrimary || ctrlKey || metaKey || !canGrab()) {
        return;
      }
      // Outside of the shape tool the hand tool keeps panning.
      const hit = (active || app.pdfCursorTools.activeTool === 0) && hitTest(event);
      // Alt draws a new shape even on top of an existing one.
      if (hit && active && altKey) {
        hit.key = null;
        delete hit.handle;
      }
      if (!hit || (!hit.key && !active)) {
        if (selected) {
          select(null);
        }
        return;
      }
      event.preventDefault(); // no text selection or panning underneath
      event.stopImmediatePropagation();
      leaveEditorMode();
      select(hit.key);
      drag(event, hit);
    },
    true
  );

  viewerContainer.addEventListener('pointermove', (event) => {
    if (!dragging) {
      const over = canGrab() && !!hitTest(event)?.key;
      root.classList.toggle('overShape', over);
    }
  });

  window.addEventListener('keydown', (event) => {
    const current = shapes.get(selected);
    // Not while typing, e.g. Backspace in the page number field.
    const typing = 'input:not([type="range"], [type="color"]), textarea, [contenteditable="true"]';
    if (event.target.closest?.(typing)) {
      return;
    }
    if (current && (event.key === 'Delete' || event.key === 'Backspace')) {
      event.preventDefault();
      commit(selected, current, null);
      select(null);
    } else if (event.key === 'Escape') {
      if (current) {
        select(null);
      } else if (active) {
        setActive(false);
      }
    }
  });

  // --- pdf.js events ---------------------------------------------------------

  eventBus.on('annotationeditormodechanged', ({ mode }) => {
    root.classList.toggle('pdfEditing', mode !== 0);
    // Picking one of pdf.js' tools ends ours; the automatic image mode doesn't.
    if (mode !== 0 && !(mode === STAMP_MODE && root.classList.contains('automaticImageMode'))) {
      setActive(false);
      select(null);
    }
  });

  for (const name of ['pagerendered', 'annotationlayerrendered', 'annotationeditorlayerrendered']) {
    eventBus.on(name, ({ pageNumber, source }) =>
      renderPage((pageNumber ?? source.id) - 1)
    );
  }
  eventBus.on('rotationchanging', () => {
    setTimeout(() => {
      for (let i = 0; i < app.pagesCount; i++) {
        renderPage(i);
      }
    });
  });

  eventBus.on('documentloaded', async () => {
    const { pdfDocument } = app;
    shapes.clear();
    saved.clear();
    savedIds.clear();
    selected = null;
    button.disabled = false;
    hideInStorage(pdfDocument.annotationStorage);
    const stamps = await pdfDocument.getAnnotationsByType(
      new Set([pdfjs.AnnotationType.STAMP]),
      new Set()
    );
    if (pdfDocument !== app.pdfDocument) {
      return;
    }
    const pages = new Set();
    for (const data of stamps ?? []) {
      const shape = fromAnnotation(data);
      if (shape) {
        const key = String(nextKey++);
        shapes.set(key, shape);
        saved.set(key, { id: data.id, popupRef: data.popupRef, shape, hidden: false });
        savedIds.add(data.id);
        pages.add(shape.pageIndex);
      }
    }
    pages.forEach(renderPage);
  });

  // --- Saving ------------------------------------------------------------------

  // Calls pdf.js' saveDocument() with the changed shapes added to what it saves.
  function save(pdfDocument) {
    const below = [];
    const above = [];
    for (const [key, origin] of saved) {
      // Changed or deleted: remove the old annotation (and add it anew below).
      if (shapes.get(key) !== origin.shape) {
        above.push([
          `${KEY}deleted_${key}`,
          {
            annotationType: pdfjs.AnnotationEditorType.SIGNATURE,
            pageIndex: origin.shape.pageIndex,
            id: origin.id,
            popupRef: origin.popupRef,
            deleted: true,
          },
        ]);
      }
    }
    for (const [key, shape] of shapes) {
      if (saved.get(key)?.shape !== shape) {
        (isFilled(shape) ? below : above).push([`${KEY}${key}`, toAnnotation(shape, pdfjs)]);
      }
    }
    const storage = pdfDocument.annotationStorage;
    if (!below.length && !above.length) {
      return storage.size > 0 ? pdfDocument.saveDocument() : pdfDocument.getData();
    }
    const base = storage.serializable;
    const map = new Map([...below, ...(base.map ?? []), ...above]);
    Object.defineProperty(storage, 'serializable', {
      configurable: true,
      get: () => ({ map, hash: '', transfer: base.transfer ?? [] }),
    });
    try {
      return pdfDocument.saveDocument(); // reads the storage synchronously
    } finally {
      delete storage.serializable;
    }
  }

  // Whether the next undo/redo step is one of ours.
  const isNext = (action) =>
    (action === 'undo' ? history.done : history.undone).at(-1) === true;

  return { save, isNext };
}
