# Helper scripts for SolidTime.io

TamperMonkey can be used for installing the script.

* `solidtime-sort-by-duration.user.js`
* `solidtime-timer-indicator.user.js` — shows a running-timer indicator: live elapsed time in the tab title, a colored favicon (red = work, amber = break) and a small badge in the bottom-right corner. Detects start/stop from the app's own API traffic and additionally polls `/api/v1/users/me/time-entries/active` every 30 s, so it stays accurate in background tabs and when the timer is changed elsewhere.