// ==UserScript==
// @name         SolidTime helper: timer indicator + sort by duration
// @namespace    hinst
// @version      1.0.1
// @description  Shows when a timer is running (live elapsed time in the tab title, colored favicon, on-page badge) and sorts the reporting table rows from most to least time-consuming.
// @match        http://192.168.178.29:30003/*
// @match        https://app.solidtime.io/*
// @run-at       document-start
// @grant        none
// ==/UserScript==
//@ts-check

(function () {
	'use strict';

	// Some userscript managers ignore the port in @match (Chrome
	// match-pattern semantics), so this script can get injected into other
	// apps on the same host (e.g. n8n on port 80). Enforce the origin at
	// runtime before patching XHR or starting any timers/polls.
	const ALLOWED_ORIGINS = new Set([
		'http://192.168.178.29:30003',
		'https://app.solidtime.io',
	]);
	if (!ALLOWED_ORIGINS.has(location.origin)) return;

	/**
	 * @typedef {{id:string,start:string,end:string|null,description:string|null,type:string}} TimerEntry
	 */
	/**
	 * XMLHttpRequest carrying the helper's own tracking properties.
	 * @typedef {XMLHttpRequest & {
	 *   __stHelperMethod?: string,
	 *   __stHelperUrl?: string,
	 *   __stHelperOwnPoll?: boolean,
	 * }} StXhr
	 */

	// ==================================================================
	// Feature 1: sort reporting table by duration (desc)
	// ==================================================================

	/**
	 * @param {{seconds?:number}} a
	 * @param {{seconds?:number}} b
	 */
	const bySecondsDesc = (a, b) => (b.seconds ?? 0) - (a.seconds ?? 0);

	/** @param {string} url */
	function isTableAggregateUrl(url) {
		return (
			url.includes('/time-entries/aggregate') &&
			!url.includes('/aggregate/export') &&
			// the bar-chart request also hits /aggregate; leave it alone
			!url.includes('fill_gaps_in_time_groups')
		);
	}

	/**
	 * @param {string} text
	 * @returns {string|null}
	 */
	function sortPayload(text) {
		const json = JSON.parse(text);
		const data = json?.data;
		if (!Array.isArray(data?.grouped_data)) return null;
		data.grouped_data.sort(bySecondsDesc);
		for (const group of data.grouped_data) {
			if (Array.isArray(group.grouped_data)) {
				group.grouped_data.sort(bySecondsDesc); // expanded sub-rows too
			}
		}
		return JSON.stringify(json);
	}

	/** @param {XMLHttpRequest} xhr */
	function observeSortXhr(xhr) {
		// readystatechange(4) fires before axios' onload handler reads
		// the body, so patching here is early enough.
		xhr.addEventListener('readystatechange', () => {
			if (xhr.readyState !== 4) return;
			try {
				const sorted = sortPayload(xhr.responseText);
				if (sorted === null) return;
				Object.defineProperty(xhr, 'responseText', {
					value: sorted,
					configurable: true,
				});
				Object.defineProperty(xhr, 'response', {
					value: sorted,
					configurable: true,
				});
			} catch (e) {
				console.warn('[solidtime-helper] keeping original response', e);
			}
		});
	}

	// ==================================================================
	// Feature 2: running timer indicator
	// ==================================================================

	const POLL_INTERVAL_MS = 30_000;
	const ACTIVE_URL = '/api/v1/users/me/time-entries/active';
	const TITLE_PREFIX_RE = /^(?:\u25B6|\u2615) \d+:\d{2}:\d{2} \u00B7 /;

	// ------------------------------------------------------------------
	// State
	// ------------------------------------------------------------------

	/** @type {TimerEntry|null} */
	let current = null;
	/** @type {string|null} */
	let lastAppliedTitle = null;
	let baseTitle = document.title.replace(TITLE_PREFIX_RE, '');
	/** @type {{el:HTMLLinkElement,href:string|null}[]|null} */
	let faviconOriginals = null;
	/** @type {HTMLDivElement|null} */
	let badge = null;
	/** @type {HTMLSpanElement|null} */
	let badgeTime = null;
	/** @type {HTMLSpanElement|null} */
	let badgeDesc = null;
	/** @type {HTMLSpanElement|null} */
	let badgeDot = null;

	/** @param {TimerEntry|null} entry */
	function isRunning(entry) {
		return !!entry && !!entry.start && entry.end === null;
	}

	/** @param {TimerEntry|null} entry */
	function setState(entry) {
		const next = isRunning(entry) ? entry : null;
		const wasRunning = current !== null;
		const kindChanged =
			(next ? next.type === 'break' : false) !== (current ? current.type === 'break' : false);
		current = next;
		if (next && (!wasRunning || kindChanged)) applyFavicon(next.type === 'break' ? 'break' : 'work');
		if (!next && wasRunning) restoreFavicon();
		updateBadge();
		tick();
	}

	// ------------------------------------------------------------------
	// Elapsed time formatting
	// ------------------------------------------------------------------

	function elapsedSeconds() {
		if (!current) return 0;
		const startMs = Date.parse(current.start);
		if (Number.isNaN(startMs)) return 0;
		return Math.max(0, Math.floor((Date.now() - startMs) / 1000));
	}

	/** @param {number} totalSeconds */
	function formatDuration(totalSeconds) {
		const h = Math.floor(totalSeconds / 3600);
		const m = Math.floor((totalSeconds % 3600) / 60);
		const s = totalSeconds % 60;
		return h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
	}

	// ------------------------------------------------------------------
	// Tab title
	// ------------------------------------------------------------------

	function tick() {
		if (current) {
			const icon = current.type === 'break' ? '\u2615' : '\u25B6';
			const prefix = icon + ' ' + formatDuration(elapsedSeconds()) + ' \u00B7 ';
			// The app (Inertia) changes document.title on navigation;
			// pick up any title we did not set ourselves as the new base.
			if (document.title !== lastAppliedTitle) {
				baseTitle = document.title.replace(TITLE_PREFIX_RE, '');
			}
			const wanted = prefix + baseTitle;
			if (document.title !== wanted) {
				document.title = wanted;
				lastAppliedTitle = wanted;
			}
		} else if (lastAppliedTitle !== null) {
			if (document.title === lastAppliedTitle) document.title = baseTitle;
			lastAppliedTitle = null;
		}
		if (badge && badgeTime && current) {
			badgeTime.textContent = formatDuration(elapsedSeconds());
		}
	}

	// ------------------------------------------------------------------
	// Favicon (canvas-generated, original restored on stop)
	// ------------------------------------------------------------------

	/** @param {'work'|'break'} kind */
	function makeFavicon(kind) {
		const size = 32;
		const canvas = document.createElement('canvas');
		canvas.width = size;
		canvas.height = size;
		const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
		const color = kind === 'break' ? '#f59e0b' : '#ef4444';
		ctx.beginPath();
		ctx.arc(size / 2, size / 2, 14, 0, Math.PI * 2);
		ctx.fillStyle = color;
		ctx.fill();
		ctx.lineWidth = 2;
		ctx.strokeStyle = 'rgba(255,255,255,0.85)';
		ctx.stroke();
		ctx.fillStyle = '#ffffff';
		if (kind === 'break') {
			// pause bars
			ctx.fillRect(11, 10, 4, 12);
			ctx.fillRect(17, 10, 4, 12);
		} else {
			// play triangle
			ctx.beginPath();
			ctx.moveTo(12, 9);
			ctx.lineTo(24, 16);
			ctx.lineTo(12, 23);
			ctx.closePath();
			ctx.fill();
		}
		return canvas.toDataURL('image/png');
	}

	/** @returns {HTMLLinkElement[]} */
	function iconLinks() {
		return /** @type {HTMLLinkElement[]} */ (
			Array.from(document.querySelectorAll('link[rel~="icon"]'))
		);
	}

	/** @param {'work'|'break'} kind */
	function applyFavicon(kind) {
		const links = iconLinks();
		if (!links.length) return;
		if (!faviconOriginals) {
			faviconOriginals = links.map((el) => ({ el, href: el.getAttribute('href') }));
		}
		const dataUrl = makeFavicon(kind);
		for (const el of links) el.setAttribute('href', dataUrl);
	}

	function restoreFavicon() {
		if (!faviconOriginals) return;
		for (const { el, href } of faviconOriginals) {
			if (href === null) el.removeAttribute('href');
			else el.setAttribute('href', href);
		}
		faviconOriginals = null;
	}

	// ------------------------------------------------------------------
	// On-page badge
	// ------------------------------------------------------------------

	function ensureBadge() {
		if (badge || !document.body) return;
		const style = document.createElement('style');
		style.textContent =
			'@keyframes st-timer-pulse{0%,100%{opacity:1}50%{opacity:.35}}';
		document.head.appendChild(style);

		badge = document.createElement('div');
		badge.setAttribute('data-solidtime-timer-indicator', '');
		badge.style.cssText = [
			'position:fixed', 'right:12px', 'bottom:12px', 'z-index:2147483647',
			'display:none', 'align-items:center', 'gap:8px',
			'padding:6px 12px', 'border-radius:999px',
			'background:rgba(17,24,39,.92)', 'color:#f9fafb',
			'font:12px/1.4 system-ui,sans-serif',
			'box-shadow:0 2px 8px rgba(0,0,0,.35)',
			'pointer-events:none', 'user-select:none',
		].join(';');

		badgeDot = document.createElement('span');
		badgeDot.style.cssText =
			'width:8px;height:8px;border-radius:50%;flex:none;' +
			'animation:st-timer-pulse 1.5s ease-in-out infinite';

		badgeTime = document.createElement('span');
		badgeTime.style.cssText = 'font-variant-numeric:tabular-nums;font-weight:600';

		badgeDesc = document.createElement('span');
		badgeDesc.style.cssText =
			'max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.85';

		badge.append(badgeDot, badgeTime, badgeDesc);
		document.body.appendChild(badge);
		updateBadge(); // state may have arrived before the body existed
	}

	function updateBadge() {
		ensureBadge();
		if (!badge || !badgeDot || !badgeTime || !badgeDesc) return;
		if (!current) {
			badge.style.display = 'none';
			return;
		}
		const isBreak = current.type === 'break';
		badgeDot.style.background = isBreak ? '#f59e0b' : '#ef4444';
		badgeTime.textContent = formatDuration(elapsedSeconds());
		badgeDesc.textContent =
			current.description || (isBreak ? 'Break' : 'Timer running');
		badge.style.display = 'flex';
	}

	// ------------------------------------------------------------------
	// Passive observation of the app's own timer API traffic
	// ------------------------------------------------------------------

	/**
	 * @param {string} text
	 * @returns {TimerEntry|null}
	 */
	function entryFromPayload(text) {
		const json = JSON.parse(text);
		const data = json && json.data;
		return data && typeof data === 'object' && data.id ? data : null;
	}

	/** @param {StXhr} xhr */
	function observeTimerXhr(xhr) {
		const url = xhr.__stHelperUrl || '';
		const method = (xhr.__stHelperMethod || 'GET').toUpperCase();

		const isActive = /\/users\/me\/time-entries\/active(?:\?|$)/.test(url);
		const createMatch = method === 'POST' && /\/organizations\/[^/]+\/time-entries(?:\?|$)/.test(url);
		const singleMatch = url.match(/\/time-entries\/([^/?#]+)/);
		const singleId = singleMatch ? singleMatch[1] : null;
		const updateSingle = method === 'PUT' && singleId && singleId !== 'aggregate';
		const deleteSingle = method === 'DELETE' && singleId && singleId !== 'aggregate';

		if (!isActive && !createMatch && !updateSingle && !deleteSingle) return;

		xhr.addEventListener('readystatechange', () => {
			if (xhr.readyState !== 4) return;
			try {
				if (isActive) {
					if (xhr.status === 200) setState(entryFromPayload(xhr.responseText));
					else if (xhr.status === 404) setState(null);
					return;
				}
				if (deleteSingle) {
					if (current && singleId === current.id && xhr.status >= 200 && xhr.status < 300) {
						setState(null);
					}
					return;
				}
				if (xhr.status < 200 || xhr.status >= 300) return;
				const entry = entryFromPayload(xhr.responseText);
				if (!entry) return;
				if (createMatch) {
					if (isRunning(entry)) setState(entry);
				} else if (updateSingle) {
					// Only react when the tracked entry itself was changed
					if (!current || entry.id === current.id) setState(entry);
				}
			} catch (e) {
				console.warn('[solidtime-helper] response parse failed', e);
			}
		});
	}

	// ------------------------------------------------------------------
	// Active polling: keeps the indicator correct even when the tab is in
	// the background or the timer was started/stopped somewhere else.
	// Auth: Passport's CreateFreshApiToken cookie guard needs the
	// X-XSRF-TOKEN header (from the XSRF-TOKEN cookie) + XHR marker.
	// ------------------------------------------------------------------

	function xsrfToken() {
		const m = document.cookie.match(/(?:^|;\s*)XSRF-TOKEN=([^;]*)/);
		return m ? decodeURIComponent(m[1]) : null;
	}

	function poll() {
		const token = xsrfToken();
		if (!token) return; // logged out / login page
		const xhr = /** @type {StXhr} */ (new XMLHttpRequest());
		xhr.__stHelperOwnPoll = true;
		xhr.open('GET', ACTIVE_URL, true);
		xhr.withCredentials = true;
		xhr.setRequestHeader('Accept', 'application/json');
		xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');
		xhr.setRequestHeader('X-XSRF-TOKEN', token);
		xhr.addEventListener('load', () => {
			try {
				if (xhr.status === 200) setState(entryFromPayload(xhr.responseText));
				else if (xhr.status === 404) setState(null);
				// 401/403/5xx: keep previous state, try again next interval
			} catch (e) {
				console.warn('[solidtime-helper] poll parse failed', e);
			}
		});
		xhr.send();
	}

	// ==================================================================
	// Shared XHR interception
	// SolidTime's generated API client uses axios with the XMLHttpRequest
	// adapter (NOT fetch), so we patch XHR at the prototype level.
	// ==================================================================

	const origOpen =
		/** @type {(this: XMLHttpRequest, method: string, url: string|URL, async?: boolean, username?: string|null, password?: string|null) => void} */ (
			XMLHttpRequest.prototype.open
		);
	const origSend = XMLHttpRequest.prototype.send;

	/**
	 * @param {string} method
	 * @param {string|URL} url
	 * @param {boolean} [async]
	 * @param {string|null} [username]
	 * @param {string|null} [password]
	 */
	XMLHttpRequest.prototype.open = function (method, url, async, username, password) {
		const xhr = /** @type {StXhr} */ (this);
		xhr.__stHelperMethod = String(method);
		xhr.__stHelperUrl = String(url);
		// keep the 2-arg call 2-arg: passing `undefined` as `async`
		// would coerce to false (synchronous) in the browser
		if (async === undefined) return origOpen.call(this, method, url);
		return origOpen.call(this, method, url, async, username, password);
	};

	/** @param {Document|XMLHttpRequestBodyInit|null} [body] */
	XMLHttpRequest.prototype.send = function (body) {
		const xhr = /** @type {StXhr} */ (this);
		const url = xhr.__stHelperUrl || '';
		if (isTableAggregateUrl(url)) observeSortXhr(xhr);
		if (!xhr.__stHelperOwnPoll) observeTimerXhr(xhr);
		return origSend.call(this, body);
	};

	// ==================================================================
	// Boot
	// ==================================================================

	setInterval(tick, 1000);
	setInterval(poll, POLL_INTERVAL_MS);
	setTimeout(poll, 1500);

	/** @type {ReturnType<typeof setTimeout>|undefined} */
	let focusTimer;
	window.addEventListener('focus', () => {
		clearTimeout(focusTimer);
		focusTimer = setTimeout(poll, 1000);
	});

	if (document.body) ensureBadge();
	else document.addEventListener('DOMContentLoaded', ensureBadge, { once: true });
})();
