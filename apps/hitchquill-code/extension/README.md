# HitchQuill Code extension

This is the built-in extension of HitchQuill Code: the chat UI, Review panel,
Library, Grid and business window, plus the host side of the bundled agent
daemon. It ships inside the HitchQuill Code app; there is nothing to install
separately. To build the app, see
[Building from source](../../../docs/building-from-source.md).

- Settings are declared in `package.json` (`contributes.configuration`). The
  defaults an app build writes on first launch are in [`config.json`](./config.json);
  see [Configuration](../../../docs/configuration.md).
- Provider setup is described in
  [Model providers](../../../docs/model-providers.md).
- Webview scripts live in `media/`. Tests are in `../test` and run with
  `npm test` in this folder.

## File attachments

Drag files into a chat or use **+ → Add files or folder**. HitchQuill reads UTF-8
text files, including CSV, and extracts selectable text from PDF and DOCX
files. Large files attach as a marked excerpt that fits the prompt context
budget. Scanned PDFs without selectable text need OCR first.

## Usage and spend

The Library's usage view shows HitchQuill requests with provider-reported
usage, kept on this computer. Costs are estimates from list prices or, for
Databricks, from the optional cost tables named in the
`hitchquill.provider.databricks*Table` settings. Estimated totals are marked
`~`, and calls without a matching price are counted as unpriced rather than
guessed. None of these figures is a provider invoice.
