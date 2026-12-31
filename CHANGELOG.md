# Changelog

## 2.3.0

- New **Shapes** tool: rectangle, ellipse, line and arrow, with color, filled or outline, and line thickness; hold `Shift` for squares, circles and 45° lines
- Shapes can be moved, resized, restyled and deleted, also after saving and reopening the file; they are saved as vector annotations that other PDF apps display

## 2.2.0

- Images can be grabbed and moved directly, without picking the image tool first, also after saving and reopening the file
- Fix changes to already saved annotations (e.g. moving an image again) not marking the file as modified
- Picking a tool alone no longer marks the file as modified
- Fix pasting an image doing nothing after the image tool had been switched off
- Undo/redo also works while no tool is active

## 2.1.0

- Renamed to **PDF Markup** (`maxhoelper.pdf-markup`) for the VS Code Marketplace, with a new icon
- Open the file from disk if a hot-exit backup can't be read instead of failing to open

## 2.0.4

- Fix the viewer (and its toolbar) scrolling sideways: reset VS Code's default webview body padding

## 2.0.3

- Toolbar save button and Cmd/Ctrl+S save in place instead of opening a download dialog
- Fix documents never finishing loading: start the PDF.js worker from a self-fetched blob
- Fix PDF bytes arriving in the wrong shape in the webview
- Log loading and errors to the "PDF Editor" output channel

## 2.0.0

- Fork as "PDF Editor": highlight, text, freehand drawing and images
- Save annotations into the PDF (Cmd/Ctrl+S), hot-exit backups, revert
- Paste images anywhere with Cmd/Ctrl+V
- Update PDF.js to 6.4.299; use its stock viewer.html unmodified

## 1.2.2 (2022/12/23)

- Fix about rendering Unicode characters

## 1.2.1 (2022/12/12)

- Update PDF.js to 3.1.81-legacy
- Restore scroll position during reload (#136)
- Run under remote development (#100)

### Thank you

- @kfigiela Run extension locally when using remote development #100
- @Daniel-Atanasov fix: Fix scroll location and flickering during reload #136

## 1.2.0 (2021/12/15)

- Allow pdf viewer to work in an untrusted workspace (#102)
- Bump version of PDF.js to Stable (v2.10.377) (#120)

### Bug fixes

- Support Unicode in PDF by passing the right cMapUrl to pdf.js (#116)
- Preserve the current page number and zoom level on reload (#121)

### Thank you
- @lramos15 Added settings about untrusted workspaces. #102
- @aifreedom Fixed bug about Unicode charactors. #116
- @simon446 Bump pdf.js version. #120
- @zamzterz Fixed to preserve page number and scale on reload. #121

## 1.1.0 (2020/07/13)

- The issue about extension view is resolved.
  + Remove message shown on loaded. 
- Support default viewer settings
  + cursor (**hand** or tool)
  + scale (**auto**, page-actual, etc...)
  + sidebar (**hide** or show)
  + scrollMode (**vertical**, horizontal or wrapped)
  + spreadMode (**none**, odd or even)

## 1.0.0 (2020/06/18)

- [Change extension API](https://github.com/microsoft/vscode/issues/77131)
- Resolve known issues about showing pdf preview.
- Upgrade PDF.js to 2.4.456

## 0.6.0 (2020/04/10)

- Support auto reload (#52)
- Migrate vscode-extension packages

### Thank you
- @GeorchW Implemented auto-refresh ( #11 )  #52

## 0.5.0 (2019/02/25)

- Recovery for working even VSCode 1.31.x.
- Avoid nested `<iframe>`.

## 0.4.3 (2018/11/28)

- Recovery for working even VSCode 1.30.0.

## 0.4.2 (2018/11/28)

- Revive display state on load VSCode.
- [Event-Stream Package Security Update](https://code.visualstudio.com/blogs/2018/11/26/event-stream)

## 0.4.0 (2018/11/9)

- Migrate vscode internal api. Due to [Microsoft/vscode#62630](https://github.com/Microsoft/vscode/issues/62630)
- Upgrade PDF.js to 2.1.36

## 0.3.0 (2018/6/6)

- Upgrade PDF.js to 1.9.426 (#23)

### Thank you
- @Kampfgnom bump to pdf.js version #23

## 0.2.0 (2017/1/12)

- Fixed displaying on linux (#5)
- Be able to open PDF from context menu in explorer now (#6)

### Thank you
- @serl support for context menu in explorer #6

## 0.1.0 (2016/11/30)

- Add extension icon.
- Use all PDF.js [Pre-built](https://mozilla.github.io/pdf.js/getting_started/#download) files.

## 0.0.2 (2016/11/24)

- consistent file icon

## 0.0.1 (2016/10/25)

- Initial release.
