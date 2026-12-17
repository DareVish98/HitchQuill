// Preview fixture for budget-usage.html: the REAL Library webview on the Usage
// tab (library.js, library.css, budget.css) with the "Your limit" card. The
// card is the always-available place to request. Start on the tab with
// ?tab=usage. Query: ?used=<percent> (try 12 to see the refusal, 85, 100),
// ?limit=<dollars>, ?edition=business, ?pending=1, ?auto=open|submit&pick=0|1|2.
import {
	attachPreviewHost,
	autoDrive,
	previewState,
} from "./budget-preview-host.js";

const { emit } = window.hitchquillPreview;
attachPreviewHost({ emit, state: previewState({ used: 85 }) });
autoDrive('[data-key="budget-request"]');
