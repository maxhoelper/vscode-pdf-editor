// Glue between pdf.js' stock viewer and the VS Code custom editor.
// Loaded before viewer.mjs so the options below are in place when it starts.

import { initShapes } from './shapes.mjs';

const vscode = acquireVsCodeApi();
const config = JSON.parse(
  document.getElementById('pdf-editor-config').dataset.config
);

// Diagnostics end up in VS Code's "PDF Markup" output channel.
const log = (message) => vscode.postMessage({ type: 'log', message });
window.addEventListener('error', (e) => log(`error: ${e.message}`));
window.addEventListener('unhandledrejection', (e) =>
  log(`unhandled rejection: ${e.reason?.stack ?? e.reason}`)
);

const CURSOR = { select: 0, hand: 1 };
const SCROLL = { vertical: 0, horizontal: 1, wrapped: 2 };
const SPREAD = { none: 0, odd: 1, even: 2 };

document.addEventListener('webviewerloaded', () => {
  const opts = window.PDFViewerApplicationOptions;
  const root = config.pdfjsRoot;
  const { defaults } = config;
  opts.set('disablePreferences', true);
  opts.set('disableHistory', true);
  opts.set('defaultUrl', '');
  opts.set('enableScripting', false);
  opts.set('enableHighlightFloatingButton', true);
  opts.set('workerSrc', `${root}build/pdf.worker.mjs`);
  opts.set('cMapUrl', `${root}web/cmaps/`);
  opts.set('standardFontDataUrl', `${root}web/standard_fonts/`);
  opts.set('wasmUrl', `${root}web/wasm/`);
  opts.set('iccUrl', `${root}web/iccs/`);
  opts.set('cursorToolOnLoad', CURSOR[defaults.cursor] ?? 0);
  opts.set('scrollModeOnLoad', SCROLL[defaults.scrollMode] ?? -1);
  opts.set('spreadModeOnLoad', SPREAD[defaults.spreadMode] ?? -1);
  opts.set('sidebarViewOnLoad', defaults.sidebar ? 1 : 0);
  opts.set('defaultZoomValue', defaults.scale);

  // Must happen before the viewer binds its events: the save button and
  // Cmd/Ctrl+S would otherwise trigger a browser download ("Save As" dialog).
  window.PDFViewerApplication.downloadOrSave = () => {
    // Cmd/Ctrl+S already reaches VS Code's own save keybinding.
    if (!(window.event instanceof KeyboardEvent)) {
      vscode.postMessage({ type: 'save' });
    }
  };
});

// --- Document loading and saving --------------------------------------------

// Whether pdf.js currently has something to undo/redo, and for each step
// whether it changes a shape (see shapes.mjs).
const history = { undo: false, redo: false, done: [], undone: [] };

// Undo/redo stays with pdf.js (it merges steps, e.g. strokes into one drawing);
// VS Code only learns that the document became dirty.
function trackModifications(app) {
  const markDirty = () => vscode.postMessage({ type: 'edit' });

  // Annotations: every change runs through the editor's command history. The
  // storage's own modified flag isn't enough, it only notices new objects and
  // misses e.g. moving an image again after a save.
  app.eventBus.on('editingstateschanged', ({ details }) => {
    history.undo = !!details.hasSomethingToUndo;
    history.redo = !!details.hasSomethingToRedo;
  });
  app.eventBus.on('annotationeditoruimanager', ({ uiManager }) => {
    history.undo = history.redo = false;
    history.done = [];
    history.undone = [];
    const proto = Object.getPrototypeOf(uiManager);
    if (proto.vscodePatched) {
      return;
    }
    proto.vscodePatched = true;
    const { addCommands, undo, redo } = proto;
    proto.addCommands = function (params) {
      addCommands.call(this, params);
      history.done.push(!!params.shape);
      history.undone = [];
      markDirty();
    };
    proto.undo = function () {
      const changes = history.undo;
      undo.call(this);
      if (changes) {
        history.undone.push(history.done.pop());
        markDirty();
      }
    };
    proto.redo = function () {
      const changes = history.redo;
      redo.call(this);
      if (changes) {
        history.done.push(history.undone.pop());
        markDirty();
      }
    };
  });

  // Form fields: these only show up in the annotation storage.
  const init = app._initializeAnnotationStorageCallbacks;
  app._initializeAnnotationStorageCallbacks = function (pdfDocument) {
    init.call(this, pdfDocument);
    const storage = pdfDocument.annotationStorage;
    const onSetModified = storage.onSetModified;
    storage.onSetModified = () => {
      onSetModified?.();
      const isEditor = ([, value]) => typeof value.serialize === 'function';
      if ([...storage].every(isEditor)) {
        // Merely activating a tool turns saved annotations into editors.
        storage.resetModified();
      } else {
        markDirty();
      }
    };
  };
}

// pdf.js only accepts pasted images while an editing tool is active; switch to
// the image tool on the fly so Cmd/Ctrl+V works anywhere.
const STAMP_MODE = 13; // AnnotationEditorType.STAMP
function pasteImagesAnywhere(app) {
  document.addEventListener(
    'paste',
    (event) => {
      const hasImage = [...(event.clipboardData?.items ?? [])].some((item) =>
        item.type.startsWith('image/')
      );
      if (!hasImage || app.pdfViewer.annotationEditorMode !== 0) {
        return;
      }
      event.stopImmediatePropagation();
      event.preventDefault();
      const replay = new DataTransfer();
      for (const item of event.clipboardData.items) {
        const file = item.getAsFile();
        if (file) {
          replay.items.add(file);
        }
      }
      // Earlier than this the pages don't accept new images yet.
      app.eventBus.on(
        'annotationeditormodechanged',
        ({ mode }) => {
          if (mode === STAMP_MODE) {
            document.dispatchEvent(
              new ClipboardEvent('paste', { clipboardData: replay, bubbles: true })
            );
          }
        },
        { once: true }
      );
      app.eventBus.dispatch('switchannotationeditormode', {
        source: window,
        mode: STAMP_MODE,
      });
    },
    true
  );
}

// Images can be grabbed and moved without picking the image tool first, also
// ones saved earlier. pdf.js needs its image mode for that, so enter it on
// pointer down, replay the gesture there and leave it on a click elsewhere.
function moveImagesDirectly(app, shapes) {
  const { viewerContainer } = app.appConfig;
  const { pdfViewer, eventBus } = app;
  const root = document.documentElement;
  const getUIManager = () => pdfViewer._layerProperties.annotationEditorUIManager;
  let isAutomatic = false;
  let isSwitching = false;

  const setAutomatic = (value) => {
    isAutomatic = value;
    root.classList.toggle('automaticImageMode', value);
  };

  const switchMode = (mode, editId = null) =>
    new Promise((resolve) => {
      const onChanged = (event) => {
        eventBus.off('annotationeditormodechanged', onChanged);
        resolve(event.mode === mode);
      };
      // The event never comes if the document is replaced meanwhile.
      setTimeout(onChanged, 5000, {});
      eventBus.on('annotationeditormodechanged', onChanged);
      eventBus.dispatch('switchannotationeditormode', {
        source: window,
        mode,
        editId,
      });
    });

  // Saved images live in the annotation layer, new ones in the editor layer.
  const imageAt = ({ clientX: x, clientY: y }) =>
    [
      ...viewerContainer.querySelectorAll(
        '.stampAnnotation:not(.savedShape), .stampEditor'
      ),
    ]
      .reverse()
      .find((element) => {
        const r = element.getBoundingClientRect();
        return x > r.left && x < r.right && y > r.top && y < r.bottom;
      });

  const grab = async (down, image) => {
    const editId = image.classList.contains('stampEditor')
      ? getUIManager().getEditor(image.id)?.uid
      : image.dataset.annotationId;

    // Entering the mode takes a moment: record what happens until then.
    let last = down;
    let released = false;
    const signalController = new AbortController();
    const options = { capture: true, signal: signalController.signal };
    window.addEventListener('pointermove', (e) => (last = e), options);
    for (const type of ['pointerup', 'pointercancel']) {
      window.addEventListener(type, () => (released = true), options);
    }
    isSwitching = true;
    setAutomatic(true);
    const switched = await switchMode(STAMP_MODE, editId);
    isSwitching = false;
    signalController.abort();

    const editor = getUIManager()?.firstSelectedEditor;
    if (!switched || editor?.uid !== editId) {
      // Locked, or something else changed the mode meanwhile.
      if (pdfViewer.annotationEditorMode === STAMP_MODE) {
        switchMode(0);
      }
      setAutomatic(false);
      return;
    }
    const replay = (type, { clientX, clientY }) =>
      editor.div.dispatchEvent(
        new PointerEvent(type, {
          clientX,
          clientY,
          pointerId: down.pointerId,
          pointerType: down.pointerType,
          isPrimary: true,
          button: type === 'pointermove' ? -1 : 0,
          buttons: type === 'pointerup' ? 0 : 1,
          bubbles: true,
          cancelable: true,
        })
      );
    const moved =
      Math.hypot(last.clientX - down.clientX, last.clientY - down.clientY) > 3;
    if (released && !moved) {
      return; // a plain click just selects the image
    }
    replay('pointerdown', down);
    if (moved) {
      replay('pointermove', last);
    }
    if (released) {
      replay('pointerup', last);
    }
  };

  viewerContainer.addEventListener(
    'pointerdown',
    (event) => {
      const hasModifier =
        event.ctrlKey || event.metaKey || event.shiftKey || event.altKey;
      if (event.button !== 0 || !event.isPrimary || hasModifier) {
        return;
      }
      if (isSwitching) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const mode = pdfViewer.annotationEditorMode;
      if (mode === 0) {
        const isSelecting = app.pdfCursorTools.activeTool === CURSOR.select;
        const image = isSelecting && imageAt(event);
        if (image) {
          event.preventDefault(); // no text selection underneath
          event.stopPropagation();
          grab(event, image);
        }
        return;
      }
      if (mode !== STAMP_MODE) {
        return;
      }
      const image = event.target.closest('.stampEditor');
      const editor = image && getUIManager().getEditor(image.id);
      if (editor && !editor.isSelected) {
        // pdf.js only drags selected editors, i.e. on the second attempt.
        getUIManager().setSelected(editor);
      } else if (!image && isAutomatic) {
        // A focused image would select itself and pull its mode back in.
        getUIManager().unselectAll();
        document.activeElement?.blur();
        setAutomatic(false);
        switchMode(0);
      }
    },
    true
  );

  eventBus.on('annotationeditormodechanged', ({ mode }) => {
    if (mode !== STAMP_MODE) {
      setAutomatic(false);
    }
  });

  // pdf.js only listens for undo while a tool is active; keep it working after
  // the image mode was left again.
  window.addEventListener('keydown', async (event) => {
    const key = event.key.toLowerCase();
    if (
      !(event.metaKey || event.ctrlKey) ||
      !['z', 'y'].includes(key) ||
      pdfViewer.annotationEditorMode !== 0 ||
      event.target.closest?.('input, textarea, [contenteditable]')
    ) {
      return;
    }
    const action = key === 'y' || event.shiftKey ? 'redo' : 'undo';
    if (!history[action] || isSwitching) {
      return;
    }
    if (shapes.isNext(action)) {
      getUIManager()?.[action](); // no need for pdf.js' image mode
      return;
    }
    isSwitching = true;
    setAutomatic(true);
    await switchMode(STAMP_MODE);
    isSwitching = false;
    getUIManager()?.[action]();
  });
}

// Normalize whatever shape the bytes arrive in from the extension host.
function toBytes(data) {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength);
  }
  if (Array.isArray(data?.data)) {
    return Uint8Array.from(data.data); // serialized Node Buffer
  }
  return Uint8Array.from(Object.values(data ?? {}));
}

// pdf.js would start its worker from a blob that imports pdf.worker.mjs, but
// requests made from inside a worker bypass VS Code's resource service worker
// and never complete. Fetch the script here instead and run it from a blob.
async function createWorkerPort() {
  const response = await fetch(`${config.pdfjsRoot}build/pdf.worker.mjs`);
  const blob = new Blob([await response.text()], { type: 'text/javascript' });
  return new Worker(URL.createObjectURL(blob), { type: 'module' });
}

async function openDocument(app, data) {
  const pdfViewer = app.pdfViewer;
  const previous = app.pdfDocument && {
    scale: pdfViewer.currentScaleValue,
    scrollTop: app.appConfig.viewerContainer.scrollTop,
  };
  log(`opening ${data.length} bytes`);
  const started = Date.now();
  const stalled = setTimeout(() => log('still loading after 10s'), 10000);
  try {
    // Same reason: the worker can't fetch cmaps, fonts, wasm or ICC data itself.
    await app.open({ data, useWorkerFetch: false });
    log(`opened ${app.pagesCount} pages in ${Date.now() - started}ms`);
  } catch (err) {
    log(`open failed: ${err?.stack ?? err}`);
    return;
  } finally {
    clearTimeout(stalled);
  }
  if (previous) {
    app.eventBus.on(
      'pagesloaded',
      () => {
        pdfViewer.currentScaleValue = previous.scale;
        app.appConfig.viewerContainer.scrollTop = previous.scrollTop;
      },
      { once: true }
    );
  }
}

async function getData(app, shapes) {
  app.pdfViewer._layerProperties.annotationEditorUIManager?.endCurrentEditing();
  const { annotationStorage } = app.pdfDocument;
  const data = await shapes.save(app.pdfDocument);
  // Re-arm onSetModified so the next form change marks the file dirty again.
  annotationStorage.resetModified();
  return data;
}

(async () => {
  // viewer.mjs defines the app once it has executed.
  while (!window.PDFViewerApplication) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const app = window.PDFViewerApplication;
  await app.initializedPromise;

  window.PDFViewerApplicationOptions.set('workerPort', await createWorkerPort());
  trackModifications(app);
  pasteImagesAnywhere(app);
  // Before moveImagesDirectly: shapes get the pointer events first.
  const shapes = initShapes(app, { history });
  moveImagesDirectly(app, shapes);

  window.addEventListener('message', async ({ data: msg }) => {
    switch (msg.type) {
      case 'open':
        await openDocument(app, toBytes(msg.data));
        break;
      case 'getData':
        try {
          const data = await getData(app, shapes);
          vscode.postMessage({ type: 'data', requestId: msg.requestId, data });
        } catch (err) {
          vscode.postMessage({
            type: 'error',
            requestId: msg.requestId,
            message: String(err?.message ?? err),
          });
        }
        break;
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
