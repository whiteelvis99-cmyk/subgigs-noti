// ==UserScript==
// @name         SubsGigs Spot Alerts
// @namespace    https://subsgigs-alpha.vercel.app/
// @version      19.0.0
// @description  Alerts when an ongoing campaign has open spots.
// @match        https://subsgigs-alpha.vercel.app/*
// @run-at       document-start
// @grant        GM_notification
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @connect      kemvnhqbfaztwyhcerqh.supabase.co
// ==/UserScript==

(() => {
    'use strict';

    const origError = console.error;
    console.error = function (...args) {
        if (typeof args[0] === 'string' && args[0].includes('Minified React error #418')) return;
        origError.apply(console, args);
    };

    const CONFIG = {
        capacityPollMs: 500,
        absentMs: 10 * 60 * 1000,
        maintenanceInterval: 10 * 60 * 1000,

        renewBelowMs: 8 * 60 * 1000,
        dangerBelowMs: 130 * 1000,

        vercelWaitMs: 60 * 1000,
        vercelWaitMaxMs: 5 * 60 * 1000,

        supabaseUrl: 'https://kemvnhqbfaztwyhcerqh.supabase.co',
        supabaseKey: 'sb_publishable_p1bpyo6pXEiVtXTVso4W_A_XYfLmOqv',

        absentMs: 10 * 60 * 1000,
        alertTickMs: 300,
        alertFreshMs: 5000,
        alertRecheckMs: 2000,
        alertCooldownMs: 5 * 60 * 1000
    };

    const ID_RE = /\/campaigns\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
    const ENTERED_KEY = 'sg_entered';
    const ENTERED_RE = /already entered this campaign/i;

    const entered = new Set();
    const held = new Set();
    const spotCounts = new Map();
    const alertOpenSince = new Map();
    const alertGoneSince = new Map();
    const alertSentThisOpen = new Set();
    const alertLastSent = new Map();
    const alertNextCheck = new Map();
    const alertChecking = new Set();

    let reservationsReady = false;
    let userHasPriority = false;
    let capacityOkAt = 0;
    let capacityRunning = false;
    let feedUp = false;
    let alertLiveUnknownLogged = false;
    let vercelPauseUntil = 0;
    let vercelBackoffMs = CONFIG.vercelWaitMs;
    let hud = null;
    let hudMode = 'READY';
    let pendingHud = null;
    let triedReset = false;
    let loginNavStarted = false;

    function desktopNotice(title, text) {
        try {
            if (typeof GM_notification === 'function') {
                GM_notification({ title: title, text: text, timeout: 4000, highlight: true });
            }
        } catch (e) {}
    }

    function isSnagPage() {
        const heading = document.querySelector('h1');
        return !!(heading && /hit a snag/i.test(heading.textContent || ''));
    }

    function isLoginPage() {
        return location.pathname === '/login' || location.pathname.startsWith('/login/');
    }

    function gmGet(key, fallback) {
        try {
            if (typeof GM_getValue === 'function') return GM_getValue(key, fallback);
        } catch (e) {}
        return fallback;
    }

    function gmSet(key, value) {
        try {
            if (typeof GM_setValue === 'function') GM_setValue(key, value);
        } catch (e) {}
    }

    function isCampaignId(id) {
        return typeof id === 'string' && ID_RE.test(`/campaigns/${id}`);
    }

    function loadEntered() {
        try {
            const list = JSON.parse(gmGet(ENTERED_KEY, '[]') || '[]');
            if (Array.isArray(list)) list.forEach(id => { if (isCampaignId(id)) entered.add(id); });
        } catch (e) {}
    }

    function markEntered(campaignId) {
        if (!isCampaignId(campaignId) || entered.has(campaignId)) return;
        entered.add(campaignId);
        gmSet(ENTERED_KEY, JSON.stringify([...entered].slice(-500)));
    }

    function alreadyHandled(campaignId) {
        return entered.has(campaignId) || held.has(campaignId);
    }

    function cookieJar() {
        const jar = new Map();
        const parts = document.cookie ? document.cookie.split('; ') : [];
        for (let i = 0; i < parts.length; i++) {
            const eq = parts[i].indexOf('=');
            if (eq < 1) continue;
            const name = parts[i].slice(0, eq);
            let value = parts[i].slice(eq + 1);
            try { value = decodeURIComponent(value); } catch (e) {}
            jar.set(name, value);
        }
        return jar;
    }

    function authCookieBase() {
        for (const name of cookieJar().keys()) {
            const match = name.match(/^(sb-[a-z0-9]+-auth-token)(?:\.\d+)?$/);
            if (match) return match[1];
        }
        return 'sb-kemvnhqbfaztwyhcerqh-auth-token';
    }

    function decodeBase64Url(text) {
        let b64 = text.replace(/-/g, '+').replace(/_/g, '/');
        if (b64.length % 4) b64 += '='.repeat(4 - (b64.length % 4));
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new TextDecoder().decode(bytes);
    }

    function encodeBase64Url(text) {
        const bytes = new TextEncoder().encode(text);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    }

    function readSession() {
        const jar = cookieJar();
        const names = [...jar.keys()].filter(name => /^sb-[a-z0-9]+-auth-token(?:\.\d+)?$/.test(name));
        if (!names.length) return null;

        const base = names[0].replace(/\.\d+$/, '');
        let raw = '';
        names
            .filter(name => name === base || name.startsWith(base + '.'))
            .sort((a, b) => {
                const ai = a === base ? -1 : Number(a.slice(base.length + 1));
                const bi = b === base ? -1 : Number(b.slice(base.length + 1));
                return ai - bi;
            })
            .forEach(name => { raw += jar.get(name) || ''; });

        if (!raw) return null;
        if (raw.startsWith('base64-')) {
            try { raw = decodeBase64Url(raw.slice('base64-'.length)); }
            catch (e) { return null; }
        }
        try { return JSON.parse(raw); }
        catch (e) { return null; }
    }

    function expiryLeft(session) {
        if (!session) return null;
        let expMs = null;
        if (typeof session.expires_at === 'number') expMs = session.expires_at * 1000;
        else if (session.access_token) {
            try {
                const body = JSON.parse(decodeBase64Url(session.access_token.split('.')[1]));
                if (typeof body.exp === 'number') expMs = body.exp * 1000;
            } catch (e) {}
        }
        return expMs == null ? null : expMs - Date.now();
    }

    function userId() {
        const session = readSession();
        if (!session || !session.access_token) return '';
        try {
            const body = JSON.parse(decodeBase64Url(session.access_token.split('.')[1]));
            return typeof body.sub === 'string' ? body.sub : '';
        } catch (e) {
            return '';
        }
    }

    function supabaseGet(path) {
        const session = readSession();
        const token = session && session.access_token;
        if (!token) return Promise.resolve(null);
        return fetch(`${CONFIG.supabaseUrl}${path}`, {
            cache: 'no-store',
            headers: {
                apikey: CONFIG.supabaseKey,
                Authorization: `Bearer ${token}`,
                Accept: 'application/json'
            }
        }).then(async response => {
            if (!response.ok) return null;
            const data = await response.json();
            return Array.isArray(data) ? data : null;
        }).catch(() => null);
    }

    async function syncProfile() {
        const me = userId();
        const path = me
            ? `/rest/v1/profiles?select=has_priority_access&id=eq.${me}&limit=1`
            : '/rest/v1/profiles?select=has_priority_access&limit=1';
        const rows = await supabaseGet(path);
        if (rows && rows[0]) userHasPriority = !!rows[0].has_priority_access;
    }

    let reservationSyncing = false;

    async function syncReservations() {
        if (reservationSyncing) return;
        reservationSyncing = true;
        try {
            const me = userId();
            const rows = await supabaseGet('/rest/v1/campaign_spot_reservations?select=campaign_id,profile_id,expires_at,released_at&released_at=is.null');
            if (!rows) return;
            const now = Date.now();
            held.clear();
            rows.forEach(row => {
                if (!row || !isCampaignId(row.campaign_id) || row.released_at) return;
                if (me && row.profile_id && row.profile_id !== me) return;
                const until = Date.parse(row.expires_at);
                if (!Number.isFinite(until) || until <= now) return;
                held.add(row.campaign_id);
            });
        } finally {
            reservationSyncing = false;
            reservationsReady = true;
        }
    }

    function chunkCookie(name, value) {
        const limit = 3180;
        const encoded = encodeURIComponent(value);
        if (encoded.length <= limit) return [{ name, value }];

        const parts = [];
        let rest = encoded;
        while (rest.length > 0) {
            let piece = rest.slice(0, limit);
            const pct = piece.lastIndexOf('%');
            if (pct > limit - 3) piece = piece.slice(0, pct);
            while (piece.length > 0) {
                try {
                    decodeURIComponent(piece);
                    break;
                } catch (e) {
                    if (piece.length > 3 && piece.at(-3) === '%') piece = piece.slice(0, -3);
                    else throw e;
                }
            }
            parts.push(decodeURIComponent(piece));
            rest = rest.slice(piece.length);
        }
        return parts.map((part, index) => ({ name: `${name}.${index}`, value: part }));
    }

    function writeSession(session) {
        const base = authCookieBase();
        const value = 'base64-' + encodeBase64Url(JSON.stringify(session));
        const chunks = chunkCookie(base, value);
        const keep = new Set(chunks.map(chunk => chunk.name));
        const maxAge = 34560000;

        for (const name of cookieJar().keys()) {
            if ((name === base || name.startsWith(base + '.')) && !keep.has(name)) {
                document.cookie = `${name}=; Max-Age=0; Path=/; SameSite=Lax`;
            }
        }
        for (const chunk of chunks) {
            document.cookie = `${chunk.name}=${encodeURIComponent(chunk.value)}; Max-Age=${maxAge}; Path=/; SameSite=Lax`;
        }
    }

    function rotateSession(session) {
        return new Promise(resolve => {
            if (!session || !session.refresh_token || typeof GM_xmlhttpRequest !== 'function') {
                resolve(false);
                return;
            }
            GM_xmlhttpRequest({
                method: 'POST',
                url: `${CONFIG.supabaseUrl}/auth/v1/token?grant_type=refresh_token`,
                headers: {
                    'Content-Type': 'application/json',
                    apikey: CONFIG.supabaseKey,
                    Authorization: `Bearer ${CONFIG.supabaseKey}`
                },
                data: JSON.stringify({ refresh_token: session.refresh_token }),
                timeout: 8000,
                onload(response) {
                    try {
                        const data = JSON.parse(response.responseText || '{}');
                        if (response.status !== 200 || !data.access_token || !data.refresh_token) {
                            resolve(false);
                            return;
                        }
                        writeSession({
                            ...session,
                            access_token: data.access_token,
                            refresh_token: data.refresh_token,
                            expires_in: data.expires_in,
                            expires_at: data.expires_at,
                            token_type: data.token_type || session.token_type || 'bearer',
                            user: data.user || session.user
                        });
                        resolve(true);
                    } catch (e) {
                        resolve(false);
                    }
                },
                onerror() { resolve(false); },
                ontimeout() { resolve(false); }
            });
        });
    }

    function scheduleRotate(session, recover) {
        const until = Number(gmGet('sg_rotate_until', 0));
        if (Date.now() < until) return;
        gmSet('sg_rotate_until', Date.now() + 8000);
        setHud(recover ? 'RENEWING AFTER SNAG' : 'RENEWING LOGIN');

        rotateSession(session).then(ok => {
            if (ok) {
                gmSet('sg_rotate_fails', 0);
                gmSet('sg_rotate_until', Date.now() + 20 * 60 * 1000);
                gmSet('sg_was_in', 1);
                setHud('LOGIN RENEWED');
                return;
            }

            const fails = Number(gmGet('sg_rotate_fails', 0)) + 1;
            gmSet('sg_rotate_fails', fails);
            gmSet('sg_rotate_until', 0);
            const left = expiryLeft(readSession());
            if (recover || fails >= 2 || left == null || left <= CONFIG.dangerBelowMs) goLogin();
        });
    }

    function storedLogin() {
        return {
            username: String(gmGet('sg_user', '') || '').trim().replace(/^@/, ''),
            password: String(gmGet('sg_pass', '') || '')
        };
    }

    function goLogin() {
        if (!gmGet('sg_auto', 1)) {
            setHud('AUTO LOGIN PAUSED');
            return;
        }
        const creds = storedLogin();
        if (!creds.username || !creds.password) {
            setHud('SET LOGIN IN MENU');
            return;
        }
        if (Number(gmGet('sg_login_fails', 0)) >= 3) {
            setHud('LOGIN FAILED');
            return;
        }
        if (isLoginPage()) {
            armLogin();
            return;
        }
        if (loginNavStarted) return;
        loginNavStarted = true;
        setHud('AUTO LOGIN');
        location.replace('/login');
    }

    function armLogin() {
        if (!gmGet('sg_auto', 1)) {
            setHud('AUTO LOGIN PAUSED');
            return;
        }
        const creds = storedLogin();
        if (!creds.username || !creds.password) {
            setHud('SET LOGIN IN MENU');
            return;
        }
        if (Number(gmGet('sg_login_fails', 0)) >= 3) {
            setHud('LOGIN FAILED');
            return;
        }
        if (window.__sgLoginArmed) return;
        window.__sgLoginArmed = true;

        const trySubmit = () => {
            const form = document.querySelector('form');
            const user = form && form.querySelector('input[name="username"]');
            const pass = form && form.querySelector('input[name="password"]');
            const actionKeyInput = form && form.querySelector('input[name="$ACTION_KEY"]');
            if (!form || !user || !pass || !actionKeyInput) return false;

            const alertBox = form.querySelector('[role="alert"]');
            if (alertBox && alertBox.textContent.trim()) {
                const fails = Number(gmGet('sg_login_fails', 0)) + 1;
                gmSet('sg_login_fails', fails);
                setHud(fails >= 3 ? 'LOGIN FAILED' : 'LOGIN REJECTED');
                return true;
            }

            const last = Number(gmGet('sg_login_at', 0));
            if (Date.now() - last < 4000) return true;

            user.value = creds.username;
            pass.value = creds.password;
            gmSet('sg_login_at', Date.now());
            setHud('AUTO LOGIN');
            form.submit();
            return true;
        };

        if (trySubmit()) return;
        const loginObserver = new MutationObserver(() => {
            if (trySubmit()) loginObserver.disconnect();
        });
        loginObserver.observe(document.documentElement, { childList: true, subtree: true });
        document.addEventListener('DOMContentLoaded', () => trySubmit(), { once: true });
    }

    function evaluateSession() {
        if (isLoginPage()) {
            armLogin();
            return;
        }

        const session = readSession();
        const left = expiryLeft(session);

        if (session && left > CONFIG.renewBelowMs) {
            gmSet('sg_was_in', 1);
            gmSet('sg_rotate_fails', 0);
            gmSet('sg_login_fails', 0);
            return;
        }

        if (session && left > CONFIG.dangerBelowMs) {
            scheduleRotate(session, false);
            return;
        }

        setHud(session ? 'TOKEN RISK' : 'SIGNED OUT');

        if (session && session.refresh_token && Number(gmGet('sg_rotate_fails', 0)) < 2) {
            scheduleRotate(session, true);
            return;
        }

        if (gmGet('sg_was_in', 0) || storedLogin().username) goLogin();
    }

    function watchPage() {
        if (isLoginPage()) return;
        if (!isSnagPage()) return;

        const session = readSession();
        const left = expiryLeft(session);
        if (session && left > CONFIG.dangerBelowMs) {
            if (triedReset) return;
            triedReset = true;
            const button = [...document.querySelectorAll('button')]
                .find(node => /try again/i.test(node.textContent || ''));
            if (button) button.click();
            return;
        }

        setHud('SNAG');
        if (Date.now() < Number(gmGet('sg_rotate_until', 0))) return;
        if (session && session.refresh_token && Number(gmGet('sg_rotate_fails', 0)) < 2) {
            scheduleRotate(session, true);
            return;
        }
        goLogin();
    }

    function createHUD() {
        if (hud || !document.body) return;
        try {
            hud = document.createElement('div');
            hud.id = 'sg-v18-hud';
            Object.assign(hud.style, {
                position: 'fixed',
                top: '10px',
                right: '10px',
                zIndex: '999999',
                padding: '6px 12px',
                background: 'rgba(17, 24, 39, 0.95)',
                color: '#10B981',
                border: '1px solid #374151',
                borderRadius: '20px',
                font: '11px monospace',
                fontWeight: 'bold',
                pointerEvents: 'none',
                boxShadow: '0 4px 12px rgba(0,0,0,0.5)',
                backdropFilter: 'blur(4px)'
            });
            document.body.appendChild(hud);
            renderHUD(pendingHud || 'READY');
            pendingHud = null;
        } catch (e) {
            hud = null;
        }
    }

    function setHud(mode) {
        pendingHud = mode;
        hudMode = mode;
        if (document.body) renderHUD(mode);
    }

    function renderHUD(mode = 'READY') {
        if (!hud) {
            createHUD();
            if (!hud) return;
        }

        if (mode.includes('FAILED') || mode.includes('SIGNED OUT') || mode.includes('VERCEL') || mode.includes('PAUSED') || mode.includes('FEED DOWN')) {
            hud.style.borderColor = '#EF4444';
            hud.style.color = '#FCA5A5';
        } else if (mode.includes('RENEWED') || mode.includes('WATCHING')) {
            hud.style.borderColor = '#10B981';
            hud.style.color = '#10B981';
        } else if (
            mode.includes('RENEW') || mode.includes('LOGIN') || mode.includes('TOKEN') ||
            mode.includes('SNAG') || mode.includes('REJECTED')
        ) {
            hud.style.borderColor = '#F59E0B';
            hud.style.color = '#FCD34D';
        } else {
            hud.style.borderColor = '#374151';
            hud.style.color = '#9CA3AF';
        }

        hud.textContent = `SG v19.0.0 | ${mode}`;
    }

    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function noteVercelLimit() {
        if (Date.now() < vercelPauseUntil) return;
        const wait = vercelBackoffMs;
        vercelPauseUntil = Date.now() + wait;
        vercelBackoffMs = Math.min(vercelBackoffMs * 2, CONFIG.vercelWaitMaxMs);
        setHud(`PAUSED ${Math.ceil(wait / 1000)}s`);
    }

    
async function fetchHtml(url) {
    const response = await fetch(url, {
        credentials: 'include',
        cache: 'no-store',
        priority: 'high',
        redirect: 'follow'
    });

    if (response.status === 429 || response.status === 502 || response.status === 503) {
        noteVercelLimit();
        return null;
    }

    const html = await response.text();

    if (
        String(response.url || '').includes('/login') ||
        /sign in to subsgigs/i.test(html)
    ) {
        goLogin();
        return null;
    }

    // Reject unsuccessful responses.
    if (!response.ok) {
        return null;
    }

    // Reject campaigns redirected to another page, such as the homepage.
    const requestedUrl = new URL(url, location.href);
    const finalUrl = new URL(response.url);

    const requestedPath = requestedUrl.pathname.replace(/\/+$/, '');
    const finalPath = finalUrl.pathname.replace(/\/+$/, '');

    if (
        requestedUrl.origin !== finalUrl.origin ||
        requestedPath !== finalPath
    ) {
        console.log('[sg] Rejected redirected campaign:', url);
        return null;
    }

    return html;
}

    function spotsLeft(campaignId) {
        const url = `${CONFIG.supabaseUrl}/rest/v1/campaign_capacity?select=spots_left&campaign_id=eq.${campaignId}`;
        return fetch(url, {
            cache: 'no-store',
            headers: {
                apikey: CONFIG.supabaseKey,
                Authorization: `Bearer ${CONFIG.supabaseKey}`,
                Accept: 'application/json'
            }
        }).then(async response => {
            if (!response.ok) return null;
            const rows = await response.json();
            if (!Array.isArray(rows) || !rows.length) return 0;
            const count = Number(rows[0].spots_left);
            return Number.isFinite(count) ? count : null;
        }).catch(() => null);
    }

    function fetchOpenSpots() {
        const url = `${CONFIG.supabaseUrl}/rest/v1/campaign_capacity?select=campaign_id,spots_left&spots_left=gt.0`;
        return fetch(url, {
            cache: 'no-store',
            headers: {
                apikey: CONFIG.supabaseKey,
                Authorization: `Bearer ${CONFIG.supabaseKey}`,
                Accept: 'application/json'
            }
        }).then(async response => {
            if (!response.ok) return null;
            const rows = await response.json();
            return Array.isArray(rows) ? rows : null;
        }).catch(() => null);
    }

    async function pollCapacity() {
        if (capacityRunning || isLoginPage()) return;
        capacityRunning = true;
        try {
            const rows = await fetchOpenSpots();
            if (!rows) {
                if (feedUp && Date.now() - capacityOkAt > CONFIG.alertFreshMs) {
                    feedUp = false;
                    setHud('FEED DOWN');
                }
                return;
            }
            capacityOkAt = Date.now();
            spotCounts.clear();
            rows.forEach(row => {
                const n = Number(row && row.spots_left);
                if (row && row.campaign_id && n > 0) spotCounts.set(row.campaign_id, n);
            });
            if (!feedUp) {
                feedUp = true;
                setHud('WATCHING');
            }
        } catch (e) {
        } finally {
            capacityRunning = false;
        }
    }

    
async function liveStatus(campaignId) {
    const now = Date.now();

    const rows = await supabaseGet(
        `/rest/v1/campaigns?select=id,live_at,priority_access_window_seconds&id=eq.${campaignId}&limit=1`
    );

    // If the database check fails, do not alert.
    if (!rows) {
        return { ok: false, known: false };
    }

    // If the campaign does not exist, reject it.
    if (!rows.length || !rows[0].id) {
        return { ok: false, known: true };
    }

    const liveAt = Date.parse(rows[0].live_at);
    const seconds = Number(rows[0].priority_access_window_seconds) || 0;

    if (Number.isFinite(liveAt)) {
        if (liveAt > now) {
            return { ok: false, known: true, retryAt: liveAt };
        }

        const publicAt = liveAt + seconds * 1000;

        if (seconds > 0 && publicAt > now && !userHasPriority) {
            return { ok: false, known: true, retryAt: publicAt };
        }
    }

    return { ok: true, known: true };
}


    async function enteredStatus(campaignId) {
        if (Date.now() < vercelPauseUntil) return null;
        let html = null;
        try { html = await fetchHtml(`${location.origin}/campaigns/${campaignId}`); } catch (e) {}
        if (html == null) return null;
        vercelBackoffMs = CONFIG.vercelWaitMs;
        return ENTERED_RE.test(html);
    }

    
async function verifyAndAlert(campaignId) {
    alertChecking.add(campaignId);
    try {
        const left = await spotsLeft(campaignId);

        if (!(left > 0)) {
            alertNextCheck.set(campaignId, Date.now() + CONFIG.alertRecheckMs);
            return;
        }

        const live = await liveStatus(campaignId);

        // Do not alert unless opening time is confirmed.
        if (!live.ok) {
            alertNextCheck.set(campaignId, Date.now() + CONFIG.alertRecheckMs);
            return;
        }

        const isEntered = await enteredStatus(campaignId);

        // Retry quietly if the campaign page cannot be checked.
        if (isEntered === null) {
            alertNextCheck.set(campaignId, Date.now() + CONFIG.alertRecheckMs);
            return;
        }

        if (isEntered) {
            markEntered(campaignId);
            return;
        }

        if (
            alertSentThisOpen.has(campaignId) ||
            !spotCounts.has(campaignId) ||
            alreadyHandled(campaignId)
        ) return;

        alertSentThisOpen.add(campaignId);
        alertLastSent.set(campaignId, Date.now());

        const url = `${location.origin}/campaigns/${campaignId}`;

        console.log(`[sg] verified spot alert ${campaignId} spots=${left}`);
        desktopNotice(`Spots available: ${left}`, url);

    } catch (e) {
        alertNextCheck.set(campaignId, Date.now() + CONFIG.alertRecheckMs);
    } finally {
        alertChecking.delete(campaignId);
    }
}

    function alertTick() {
        try {
            const now = Date.now();
            if (vercelPauseUntil && now >= vercelPauseUntil) {
                vercelPauseUntil = 0;
                if (hudMode.startsWith('PAUSED')) setHud('WATCHING');
            }
            if (!reservationsReady) return;
            if (now - capacityOkAt > CONFIG.alertFreshMs) return;

            spotCounts.forEach((n, id) => {
                alertGoneSince.delete(id);
                if (!alertOpenSince.has(id)) alertOpenSince.set(id, now);
            });
            [...alertOpenSince.keys()].forEach(id => {
                if (spotCounts.has(id)) return;
                const since = alertGoneSince.get(id);
                if (since == null) {
                    alertGoneSince.set(id, now);
                    return;
                }
                if (now - since >= CONFIG.absentMs) {
                    alertOpenSince.delete(id);
                    alertGoneSince.delete(id);
                    alertSentThisOpen.delete(id);
                    alertNextCheck.delete(id);
                }
            });

            spotCounts.forEach((n, id) => {
                if (alertChecking.has(id) || alertSentThisOpen.has(id) || alreadyHandled(id)) return;
                if (now - alertOpenSince.get(id) < CONFIG.alertSettleMs) return;
                if (now - (alertLastSent.get(id) || 0) < CONFIG.alertCooldownMs) return;
                if (now < (alertNextCheck.get(id) || 0)) return;
                verifyAndAlert(id);
            });
        } catch (e) {}
    }

    function maintenance() {

        try {
            if (alertLastSent.size > 1000) alertLastSent.clear();
            if (alertNextCheck.size > 1000) alertNextCheck.clear();
        } catch (e) {}
    }
    // ===== AUTOMATIC CAMPAIGN ENTRY =====

const autoEntryAttempted = new Set();
const autoEntryRunning = new Set();
const autoEntryRetries = new Map();

function getCampaignIdFromCard(button) {
    let node = button;

    for (let depth = 0; depth < 9 && node; depth++) {
        const ids = new Set();

        for (const link of node.querySelectorAll('a[href]')) {
            try {
                const match = new URL(link.href, location.href).pathname.match(ID_RE);
                if (match) ids.add(match[1]);
            } catch (e) {}
        }

        if (ids.size === 1) return [...ids][0];
        if (ids.size > 1) return null;

        node = node.parentElement;
    }

    return null;
}

function findSaveButton(campaignId) {
    for (const button of document.querySelectorAll('button, [role="button"]')) {
        const label = (button.innerText || button.textContent || '')
            .trim()
            .replace(/\s+/g, ' ');

        if (!/^save a spot$/i.test(label)) continue;
        if (button.disabled || button.getAttribute('aria-disabled') === 'true') continue;

        const rect = button.getBoundingClientRect();
        if (!rect.width || !rect.height) continue;

        if (getCampaignIdFromCard(button) === campaignId) return button;
    }

    return null;
}

function getEntryFeedback(previousText) {
    const selectors = [
        '[role="alert"]',
        '[role="status"]',
        '[data-sonner-toast]',
        '[data-radix-toast-root]',
        '[aria-live="polite"]',
        '[aria-live="assertive"]'
    ];

    const messages = [];

    for (const selector of selectors) {
        for (const element of document.querySelectorAll(selector)) {
            const text = (element.innerText || element.textContent || '').trim();
            if (text) messages.push(text);
        }
    }

    const currentText = document.body ? document.body.innerText : '';
    if (currentText.length > previousText.length) {
        messages.push(currentText.slice(previousText.length));
    }

    const combined = messages.join(' ').replace(/\s+/g, ' ');

    if (/you have entered/i.test(combined)) return 'success';

    if (/unable to reserve|reservation failed|spots? (?:are )?no longer available|no spots left|please try again|something went wrong/i.test(combined)) {
        return 'error';
    }

    return '';
}

async function attemptCampaignEntry(campaignId, button) {
    if (
        !isCampaignId(campaignId) ||
        alreadyHandled(campaignId) ||
        autoEntryRunning.has(campaignId) ||
        autoEntryAttempted.has(campaignId)
    ) return;

    autoEntryRunning.add(campaignId);

    const url = `${location.origin}/campaigns/${campaignId}`;
    const previousText = document.body ? document.body.innerText : '';

    try {
        setHud('CLICKING SAVE A SPOT');

        console.log(`[sg] attempting campaign entry: ${campaignId}`);

        button.click();

        let result = '';

        // Wait for the site's response and reservation state.
        for (let i = 0; i < 36; i++) {
            await sleep(250);

            if (held.has(campaignId)) {
                result = 'success';
                break;
            }

            result = getEntryFeedback(previousText);
            if (result) break;
        }

        // Only retry when the site explicitly reports failure.
        if (result === 'error') {
            const retries = autoEntryRetries.get(campaignId) || 0;

            if (retries < 1) {
                await sleep(1000);

                if (document.readyState === 'complete' && !alreadyHandled(campaignId)) {
                    const freshButton = findSaveButton(campaignId);

                    if (freshButton) {
                        autoEntryRetries.set(campaignId, retries + 1);
                        console.log(`[sg] explicit failure; retrying once: ${campaignId}`);

                        const retryBaseline = document.body ? document.body.innerText : '';
                        freshButton.click();

                        result = '';

                        for (let i = 0; i < 36; i++) {
                            await sleep(250);

                            if (held.has(campaignId)) {
                                result = 'success';
                                break;
                            }

                            result = getEntryFeedback(retryBaseline);
                            if (result) break;
                        }
                    }
                }
            }
        }

        if (result === 'success' || held.has(campaignId)) {
            markEntered(campaignId);
            autoEntryAttempted.add(campaignId);

            setHud('ENTRY CONFIRMED');

            console.log(`[sg] campaign entry confirmed: ${campaignId}`);

            desktopNotice('Spot entered', url);
            return;
        }

        // An uncertain result must not trigger another blind click.
        autoEntryAttempted.add(campaignId);

        setHud('ENTRY NOT CONFIRMED');

        console.log(`[sg] entry not confirmed; will not blindly click again: ${campaignId}`);

    } catch (error) {
        autoEntryAttempted.add(campaignId);
        setHud('ENTRY ERROR');

        console.log(`[sg] entry error for ${campaignId}:`, error.message);

    } finally {
        autoEntryRunning.delete(campaignId);
    }
}

function scanCampaignButtons() {
    if (
        isLoginPage() ||
        !location.pathname.startsWith('/campaigns') ||
        isSnagPage()
    ) return;

    for (const button of document.querySelectorAll('button, [role="button"]')) {
        const label = (button.innerText || button.textContent || '')
            .trim()
            .replace(/\s+/g, ' ');

        if (!/^save a spot$/i.test(label)) continue;

        const campaignId = getCampaignIdFromCard(button);
        if (!campaignId) continue;

        if (
            alreadyHandled(campaignId) ||
            autoEntryRunning.has(campaignId) ||
            autoEntryAttempted.has(campaignId)
        ) continue;

        attemptCampaignEntry(campaignId, button);
    }
}

function startAutoEntry() {
    setHud('AUTO ENTRY WATCHING');

    // Catch newly added buttons and campaign cards.
    const observer = new MutationObserver(() => scanCampaignButtons());

    if (document.documentElement) {
        observer.observe(document.documentElement, {
            childList: true,
            subtree: true
        });
    }

    // Backup scan in case the site changes a button without adding a node.

let lastScanReport = '';

function scanCampaignButtons() {
    if (
        isLoginPage() ||
        !location.pathname.startsWith('/campaigns') ||
        isSnagPage()
    ) return;

    const elements = [
        ...document.querySelectorAll(
            'button, a, [role="button"], input[type="button"], input[type="submit"]'
        )
    ];

    const candidates = elements.filter(element => {
        const text = (
            element.innerText ||
            element.textContent ||
            element.value ||
            ''
        ).trim().replace(/\s+/g, ' ');

        return /save.{0,15}spot/i.test(text);
    });

    const report = {
        url: location.href,
        readyState: document.readyState,
        elementsChecked: elements.length,
        matchingButtons: candidates.length,
        candidates: candidates.slice(0, 10).map(element => {
            let card = element;
            let campaignText = '';

            for (let depth = 0; card && depth < 9; depth++, card = card.parentElement) {
                const text = (card.innerText || card.textContent || '')
                    .replace(/\s+/g, ' ')
                    .trim();

                if (/spots?\s+currently\s+available/i.test(text)) {
                    campaignText = text.slice(0, 500);
                    break;
                }
            }

            return {
                tag: element.tagName,
                text: (
                    element.innerText ||
                    element.textContent ||
                    element.value ||
                    ''
                ).trim().replace(/\s+/g, ' ').slice(0, 100),
                role: element.getAttribute('role'),
                className: String(element.className || '').slice(0, 150),
                disabled: !!element.disabled,
                visible: !!element.getClientRects().length,
                campaignId: getCampaignIdFromCard(element),
                surroundingCampaignText: campaignText,
                html: element.outerHTML.slice(0, 500)
            };
        })
    };

    const signature = JSON.stringify(report);

    if (signature !== lastScanReport) {
        lastScanReport = signature;
        console.log('[sg] BUTTON DIAGNOSTIC:', JSON.stringify(report));
    }
}

function startAutoEntry() {
    setHud('AUTO ENTRY DIAGNOSTIC');

    const observer = new MutationObserver(scanCampaignButtons);

    if (document.documentElement) {
        observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: ['disabled', 'aria-disabled']
        });
    }

    scanCampaignButtons();
    setInterval(scanCampaignButtons, 1000);

    console.log('[sg] diagnostic scanner started');
}

// ===== END AUTOMATIC CAMPAIGN ENTRY =====

    function formatLeft(ms) {
        if (ms == null) return 'no session cookie';
        const sign = ms < 0 ? '-' : '';
        const abs = Math.abs(ms);
        const min = Math.floor(abs / 60000);
        const sec = Math.floor((abs % 60000) / 1000);
        return `${sign}${min}m ${sec}s`;
    }

    function snagPlan() {
        const session = readSession();
        const left = expiryLeft(session);
        if (session && left > CONFIG.dangerBelowMs) return 'Click Try again once. Stay logged in.';
        if (!gmGet('sg_auto', 1)) return 'Auto login is paused.';
        const creds = storedLogin();
        if (!creds.username || !creds.password) return 'Ask you to set a login.';
        if (Number(gmGet('sg_login_fails', 0)) >= 3) return 'Stop. The stored login already failed 3 times.';
        if (session && session.refresh_token && Number(gmGet('sg_rotate_fails', 0)) < 2) {
            return 'Renew the token once. Open the login page only if that fails.';
        }
        return `Open /login and submit @${creds.username}.`;
    }

    function runSafeTests() {
        const session = readSession();
        const left = expiryLeft(session);
        const creds = storedLogin();

        try {
            if (typeof GM_notification === 'function') {
                GM_notification({
                    title: 'SubsGigs test',
                    text: 'Desktop notification works.',
                    timeout: 3000
                });
            }
        } catch (e) {}

        const lines = [
            'Safe test. The login was not changed.',
            '',
            `Session: ${formatLeft(left)}`,
            `Stored username: ${creds.username ? '@' + creds.username : 'not stored'}`,
            `Password stored: ${creds.password ? 'yes' : 'no'}`,
            `Auto login: ${gmGet('sg_auto', 1) ? 'on' : 'paused'}`,
            `Campaigns marked as already entered: ${entered.size}`,
            `If the snag screen showed up: ${snagPlan()}`
        ];

        setHud('SAFE TEST');
        fetchOpenSpots().then(rows => {
            const ids = (Array.isArray(rows) ? rows : []).map(row => row.campaign_id).filter(Boolean);
            lines.push(`Open spots from API: ${ids.length}`);
            if (ids.length) lines.push(ids.slice(0, 5).join('\n'));
            alert(lines.join('\n'));
        });
    }

    try {
        if (typeof GM_registerMenuCommand === 'function') {
            GM_registerMenuCommand('Run safe tests', () => runSafeTests());

            GM_registerMenuCommand('Set SubsGigs login', () => {
                const username = prompt('X username', gmGet('sg_user', ''));
                if (!username) return;
                const password = prompt('SubsGigs password. Stored in Tampermonkey only.');
                if (!password) return;
                gmSet('sg_user', username.trim().replace(/^@/, ''));
                gmSet('sg_pass', password);
                gmSet('sg_login_fails', 0);
                gmSet('sg_auto', 1);
                alert('Stored. Auto login is on.');
            });

            GM_registerMenuCommand('Forget stored login', () => {
                gmSet('sg_user', '');
                gmSet('sg_pass', '');
                gmSet('sg_login_fails', 0);
                alert('Stored login removed.');
            });

            GM_registerMenuCommand('Pause or resume auto login', () => {
                const next = gmGet('sg_auto', 1) ? 0 : 1;
                gmSet('sg_auto', next);
                alert(next ? 'Auto login is on.' : 'Auto login is paused. The script will not sign you back in.');
            });

            GM_registerMenuCommand('Forget entered campaigns', () => {
                entered.clear();
                gmSet(ENTERED_KEY, '[]');
                alert('Entered list cleared.');
            });

            GM_registerMenuCommand('Clear script memory', () => {
                alertSentThisOpen.clear();
                alertLastSent.clear();
                alertNextCheck.clear();
                alert('Memory cleared. Alerts can fire again for campaigns that are open now.');
            });
        }
    } catch (e) {}

    function preconnect(href) {
        try {
            if (!document.head) return;
            const link = document.createElement('link');
            link.rel = 'preconnect';
            link.href = href;
            link.crossOrigin = 'anonymous';
            document.head.appendChild(link);
        } catch (e) {}
    }

    async function capacityLoop() {
        while (true) {
            const started = Date.now();
            await pollCapacity();
            await sleep(Math.max(0, CONFIG.capacityPollMs - (Date.now() - started)));
        }
    }

    
async function boot() {
    loadEntered();
    createHUD();
    preconnect(CONFIG.supabaseUrl);
    evaluateSession();

    await syncProfile();
    await syncReservations();

    setInterval(syncReservations, 2000);
    setInterval(maintenance, CONFIG.maintenanceInterval);
    setInterval(evaluateSession, 20000);
    setInterval(watchPage, 500);

    startAutoEntry();
}

    evaluateSession();

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
        boot();
    }
})();
