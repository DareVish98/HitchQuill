# Webview preview harness

Static pages that load the real `extension/media` webview code in a browser with a stubbed
`acquireVsCodeApi` and HitchQuill Soft Dark theme variables, then replay fixture messages. Use them
to screenshot and review UI changes without packaging the app.

```sh
npx http-server apps/hitchquill-code -p 4777   # or any static server rooted at apps/hitchquill-code
open http://localhost:4777/preview/chat.html
```

Each page: `preview-theme.css` → `../extension/media/tokens.css` → the surface CSS, then
`vscode-stub.js`, the surface module, and a fixture script calling `hitchquillPreview.replay([...])`.
Nothing in this folder is packaged.
