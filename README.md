# Helper scripts for SolidTime.io

TamperMonkey can be used for installing the script.

* `solidtime-helper.user.js` — combines two features:
	* **Running timer indicator** — live elapsed time in the tab title, a colored favicon (red = work, amber = break) and a small badge in the bottom-right corner. Detects start/stop from the app's own API traffic and additionally polls `/api/v1/users/me/time-entries/active` every 30 s, so it stays accurate in background tabs and when the timer is changed elsewhere.
	* **Sort reporting by duration** — sorts the reporting table rows (including expanded sub-rows) from most to least time-consuming by re-sorting the aggregate API response before Vue renders it.

Unit tests (no dependencies): `node solidtime-helper.test.mjs`
