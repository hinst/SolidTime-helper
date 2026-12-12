// ==UserScript==
// @name         SolidTime Reporting: sort by duration (desc)
// @namespace    hinst
// @version      1.1
// @description  Sorts the reporting table rows from most to least time-consuming by sorting the API response before Vue renders it.
// @match        http://192.168.178.29:30003/*
// @match        https://app.solidtime.io/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    // SolidTime's generated API client uses axios with the XMLHttpRequest
    // adapter (NOT fetch), so we patch XHR at the prototype level.
    const bySecondsDesc = (a, b) => (b.seconds ?? 0) - (a.seconds ?? 0);

    function isTableAggregateUrl(url) {
        return (
            url.includes('/time-entries/aggregate') &&
            !url.includes('/aggregate/export') &&
            // the bar-chart request also hits /aggregate; leave it alone
            !url.includes('fill_gaps_in_time_groups')
        );
    }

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

    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        this.__solidtimeSortUrl = String(url);
        return origOpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.send = function (...args) {
        if (isTableAggregateUrl(this.__solidtimeSortUrl || '')) {
            // readystatechange(4) fires before axios' onload handler reads
            // the body, so patching here is early enough.
            this.addEventListener('readystatechange', () => {
                if (this.readyState !== 4) return;
                try {
                    const sorted = sortPayload(this.responseText);
                    if (sorted === null) return;
                    Object.defineProperty(this, 'responseText', {
                        value: sorted,
                        configurable: true,
                    });
                    Object.defineProperty(this, 'response', {
                        value: sorted,
                        configurable: true,
                    });
                } catch (e) {
                    console.warn('[solidtime-sort] keeping original response', e);
                }
            });
        }
        return origSend.apply(this, args);
    };
})();
