// Unit tests for solidtime-helper.user.js
// Run with: node solidtime-helper.test.mjs
// No dependencies: the userscript is evaluated against a stubbed DOM/XHR.

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const SOURCE = fs.readFileSync(path.join(import.meta.dirname, 'solidtime-helper.user.js'), 'utf8');

// ----------------------------------------------------------------------
// Stubbed browser environment (fresh per test)
// The userscript resolves bare globals (document, window, ...) at call
// time, so the stubs must stay installed while a test runs. Each
// loadScript() replaces them; the runner restores the originals at the end.
// ----------------------------------------------------------------------

let originals = null;
let activeWarnings = null;

function loadScript() {
	function FakeXHR() {
		this.listeners = {};
	}
	FakeXHR.prototype.open = function () {};
	FakeXHR.prototype.send = function () {};
	FakeXHR.prototype.addEventListener = function (ev, fn) {
		(this.listeners[ev] ||= []).push(fn);
	};
	FakeXHR.prototype.fire = function (ev) {
		for (const fn of this.listeners[ev] || []) fn();
	};

	const documentStub = {
		title: 'solidtime',
		cookie: '',
		createElement: () => ({
			style: {},
			setAttribute() {},
			append() {},
			getContext: () => null,
		}),
		querySelectorAll: () => [],
		addEventListener() {},
		head: { appendChild() {} },
		body: null,
	};

	const warnings = [];
	if (!originals) {
		originals = {
			window: global.window,
			document: global.document,
			XMLHttpRequest: global.XMLHttpRequest,
			setInterval: global.setInterval,
			setTimeout: global.setTimeout,
			clearTimeout: global.clearTimeout,
			warn: console.warn,
		};
	}
	activeWarnings = warnings;

	global.window = { addEventListener() {} };
	global.document = documentStub;
	global.XMLHttpRequest = FakeXHR;
	global.setInterval = () => 0;
	global.setTimeout = () => 0;
	global.clearTimeout = () => {};
	console.warn = (...args) => activeWarnings.push(args);

	// eslint-disable-next-line no-eval
	eval(SOURCE);

	return {
		document: documentStub,
		FakeXHR,
		open: FakeXHR.prototype.open,
		send: FakeXHR.prototype.send,
		warnings,
	};
}

// Simulate a completed app XHR passing through the patched open/send.
function fireXhr(env, { method = 'GET', url, status = 200, body = '', ownPoll = false }) {
	const xhr = new env.FakeXHR();
	if (ownPoll) xhr.__stHelperOwnPoll = true;
	env.open.call(xhr, method, url);
	xhr.status = status;
	xhr.readyState = 4;
	xhr.responseText = body;
	env.send.call(xhr);
	xhr.fire('readystatechange');
	return xhr;
}

function entryJson(overrides = {}) {
	return JSON.stringify({
		data: {
			id: 'abc',
			start: new Date(Date.now() - 65_000).toISOString(),
			end: null,
			description: 'test entry',
			type: 'work',
			...overrides,
		},
	});
}

const ACTIVE_URL = '/api/v1/users/me/time-entries/active';
const AGGREGATE_URL = '/api/v1/organizations/o/time-entries/aggregate?group=project';

// ----------------------------------------------------------------------
// Tests
// ----------------------------------------------------------------------

const tests = [
	{
		name: 'aggregate: top-level rows and sub-rows sorted by seconds desc',
		fn() {
			const env = loadScript();
			const payload = JSON.stringify({
				data: {
					grouped_data: [
						{ seconds: 5, grouped_data: [{ seconds: 1 }, { seconds: 9 }] },
						{ seconds: 50 },
						{ seconds: 20 },
					],
				},
			});
			const xhr = fireXhr(env, { url: AGGREGATE_URL, body: payload });
			const out = JSON.parse(xhr.responseText);
			assert.deepEqual(
				out.data.grouped_data.map((g) => g.seconds),
				[50, 20, 5],
			);
			assert.deepEqual(
				out.data.grouped_data[2].grouped_data.map((g) => g.seconds),
				[9, 1],
			);
			assert.equal(xhr.response, xhr.responseText, 'response must be patched too');
		},
	},
	{
		name: 'aggregate: export and bar-chart requests are left untouched',
		fn() {
			const env = loadScript();
			const payload = JSON.stringify({
				data: { grouped_data: [{ seconds: 1 }, { seconds: 9 }] },
			});
			for (const url of [
				'/api/v1/organizations/o/time-entries/aggregate/export',
				AGGREGATE_URL + '&fill_gaps_in_time_groups=true',
			]) {
				const xhr = fireXhr(env, { url, body: payload });
				assert.equal(xhr.responseText, payload);
				assert.equal(xhr.response, undefined);
			}
		},
	},
	{
		name: 'aggregate: payload without grouped_data is left untouched',
		fn() {
			const env = loadScript();
			const payload = JSON.stringify({ data: { something_else: true } });
			const xhr = fireXhr(env, { url: AGGREGATE_URL, body: payload });
			assert.equal(xhr.responseText, payload);
			assert.equal(xhr.response, undefined);
		},
	},
	{
		name: 'aggregate: malformed JSON does not throw or patch',
		fn() {
			const env = loadScript();
			const xhr = fireXhr(env, { url: AGGREGATE_URL, body: 'not json' });
			assert.equal(xhr.responseText, 'not json');
			assert.equal(xhr.response, undefined);
			assert.equal(env.warnings.length, 1);
		},
	},
	{
		name: 'indicator: active 200 prefixes the tab title with elapsed time',
		fn() {
			const env = loadScript();
			fireXhr(env, { url: ACTIVE_URL, body: entryJson() });
			assert.match(env.document.title, /^▶ 0:01:0[56] · solidtime$/);
		},
	},
	{
		name: 'indicator: active 404 restores the original title',
		fn() {
			const env = loadScript();
			fireXhr(env, { url: ACTIVE_URL, body: entryJson() });
			fireXhr(env, {
				url: ACTIVE_URL,
				status: 404,
				body: '{"message":"No active time entry"}',
			});
			assert.equal(env.document.title, 'solidtime');
		},
	},
	{
		name: 'indicator: break entries use the coffee prefix',
		fn() {
			const env = loadScript();
			fireXhr(env, {
				url: ACTIVE_URL,
				body: entryJson({ id: 'brk', type: 'break', description: null }),
			});
			assert.match(env.document.title, /^☕ 0:01:0[56] · solidtime$/);
		},
	},
	{
		name: 'indicator: POST create of a running entry starts the indicator',
		fn() {
			const env = loadScript();
			fireXhr(env, {
				method: 'POST',
				url: '/api/v1/organizations/o/time-entries',
				status: 201,
				body: entryJson(),
			});
			assert.match(env.document.title, /^▶ /);
		},
	},
	{
		name: 'indicator: PUT with end set on the tracked entry stops it',
		fn() {
			const env = loadScript();
			fireXhr(env, { url: ACTIVE_URL, body: entryJson() });
			fireXhr(env, {
				method: 'PUT',
				url: '/api/v1/organizations/o/time-entries/abc',
				body: entryJson({ end: new Date().toISOString() }),
			});
			assert.equal(env.document.title, 'solidtime');
		},
	},
	{
		name: 'indicator: PUT on a different entry keeps the indicator running',
		fn() {
			const env = loadScript();
			fireXhr(env, { url: ACTIVE_URL, body: entryJson() });
			fireXhr(env, {
				method: 'PUT',
				url: '/api/v1/organizations/o/time-entries/other-id',
				body: entryJson({ id: 'other-id', end: new Date().toISOString() }),
			});
			assert.match(env.document.title, /^▶ /);
		},
	},
	{
		name: 'indicator: DELETE of the tracked entry stops it',
		fn() {
			const env = loadScript();
			fireXhr(env, { url: ACTIVE_URL, body: entryJson() });
			fireXhr(env, {
				method: 'DELETE',
				url: '/api/v1/organizations/o/time-entries/abc',
				status: 204,
				body: '',
			});
			assert.equal(env.document.title, 'solidtime');
		},
	},
	{
		name: 'indicator: app title changes while running become the new base',
		fn() {
			const env = loadScript();
			fireXhr(env, { url: ACTIVE_URL, body: entryJson() });
			env.document.title = 'Reporting'; // Inertia navigation
			fireXhr(env, { url: ACTIVE_URL, body: entryJson() }); // setState -> tick
			assert.match(env.document.title, /^▶ 0:01:0[56] · Reporting$/);
		},
	},
	{
		name: 'indicator: auth errors (401) keep the previous state',
		fn() {
			const env = loadScript();
			fireXhr(env, { url: ACTIVE_URL, body: entryJson() });
			fireXhr(env, {
				url: ACTIVE_URL,
				status: 401,
				body: '{"message":"Unauthenticated."}',
			});
			assert.match(env.document.title, /^▶ /);
		},
	},
	{
		name: 'indicator: own poll requests are not double-observed',
		fn() {
			const env = loadScript();
			const xhr = fireXhr(env, { url: ACTIVE_URL, body: entryJson(), ownPoll: true });
			assert.equal(env.document.title, 'solidtime');
			assert.equal(xhr.listeners.readystatechange, undefined);
		},
	},
	{
		name: 'indicator: entry with end already set does not start anything',
		fn() {
			const env = loadScript();
			fireXhr(env, {
				url: ACTIVE_URL,
				body: entryJson({ end: new Date().toISOString() }),
			});
			assert.equal(env.document.title, 'solidtime');
		},
	},
	{
		name: 'routing: aggregate GET does not attach timer observers',
		fn() {
			const env = loadScript();
			const payload = JSON.stringify({ data: { grouped_data: [{ seconds: 1 }] } });
			const xhr = fireXhr(env, { url: AGGREGATE_URL, body: payload });
			// exactly one readystatechange listener: the sort observer
			assert.equal(xhr.listeners.readystatechange.length, 1);
		},
	},
];

// ----------------------------------------------------------------------
// Runner
// ----------------------------------------------------------------------

let failed = 0;
for (const { name, fn } of tests) {
	try {
		fn();
		console.log('PASS  ' + name);
	} catch (e) {
		failed++;
		console.error('FAIL  ' + name);
		console.error('      ' + (e && e.message ? e.message.split('\n')[0] : e));
	}
}
if (originals) {
	Object.assign(global, {
		window: originals.window,
		document: originals.document,
		XMLHttpRequest: originals.XMLHttpRequest,
		setInterval: originals.setInterval,
		setTimeout: originals.setTimeout,
		clearTimeout: originals.clearTimeout,
	});
	console.warn = originals.warn;
}
console.log(`\n${tests.length - failed}/${tests.length} tests passed`);
process.exitCode = failed ? 1 : 0;
