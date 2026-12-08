// ==UserScript==
// @name         中银香港电子结单批量下载
// @namespace    chase.bochk-estatement-downloader
// @version      0.5.0
// @description  在中银香港网上银行批量串行下载 PDF 结单，支持登录后自动直达结单页并默认搜索第一张卡、跨页全量下载、下载最新、本类全部最新、全部卡未上传一键补齐，以及关联个人账单站自动标重与下载后自动推送入库。
// @license      MIT
// @match        https://its.bochk.com/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      *
// @homepageURL  https://github.com/chasezhang1999/bochk-estatement-downloader
// @supportURL   https://github.com/chasezhang1999/bochk-estatement-downloader/issues
// @updateURL    https://raw.githubusercontent.com/chasezhang1999/bochk-estatement-downloader/main/bochk-estatement-downloader.user.js
// @downloadURL  https://raw.githubusercontent.com/chasezhang1999/bochk-estatement-downloader/main/bochk-estatement-downloader.user.js
// ==/UserScript==

(() => {
  'use strict';

  const ENDPOINT_PDF = '/eav.enquiryPopupForiPadAndiPhone.do';
  const ENDPOINT_SEARCH = '/eav.enquiry_Search.do';
  const ENDPOINT_ENQUIRY = '/eav.enquiry.do';
  const DOWNLOAD_DELAY_MS = 1300;
  const REVOKE_DELAY_MS = 15000;
  const MAX_CONSECUTIVE_ERRORS = 2;
  const MAX_PAGES = 20;
  const STYLE_ID = 'bochk-dl-style';
  const BAR_ID = 'bochk-dl-bar';
  const FLOAT_ID = 'bochk-dl-float';
  const STORAGE_AUTO_JUMP = 'bochk_dl_auto_jump';
  const SESSION_AUTO_JUMPED = 'bochk_dl_auto_jumped';
  const SESSION_AUTO_SEARCHED = 'bochk_dl_auto_searched';
  const GM_CARDS_SITE_URL = 'cardsSiteUrl';
  const GM_CARDS_AUTO_PUSH = 'cardsAutoPush';

  const EN_MONTHS = {
    jan: '01', january: '01',
    feb: '02', february: '02',
    mar: '03', march: '03',
    apr: '04', april: '04',
    may: '05',
    jun: '06', june: '06',
    jul: '07', july: '07',
    aug: '08', august: '08',
    sep: '09', sept: '09', september: '09',
    oct: '10', october: '10',
    nov: '11', november: '11',
    dec: '12', december: '12',
  };

  function cleanText(text) {
    return String(text || '')
      .replace(/[\u00a0\s]+/g, ' ')
      .replace(/^[•·●▪\-]+\s*/, '')
      .trim();
  }

  function sanitizeFilenamePart(text, maxLen = 120) {
    return cleanText(text)
      .replace(/[\\/:*?"<>|]+/g, '-')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s-]+|[.\s-]+$/g, '')
      .slice(0, maxLen)
      .trim();
  }

  function extractPopupIndex(onclick) {
    if (!onclick) return null;
    const match = String(onclick).match(/popupPdf\(\s*['"]?([^'")]+)['"]?\s*\)/);
    return match ? match[1].trim() : null;
  }

  function extractYearHeader(text) {
    const cleaned = cleanText(text);
    const match = cleaned.match(/^(20\d{2})\s*年?$/);
    return match ? match[1] : null;
  }

  function parsePeriodLabel(rawLabel, currentYear) {
    const label = cleanText(rawLabel);
    if (!label) return currentYear || 'statement';

    let m = label.match(/^(20\d{2})[\/.\-](\d{1,2})[\/.\-](\d{1,2})(.*)$/);
    if (m) {
      const date = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
      const rest = sanitizeFilenamePart(m[4], 60);
      return rest ? `${date}_${rest}` : date;
    }

    m = label.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](20\d{2})(.*)$/);
    if (m) {
      const date = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
      const rest = sanitizeFilenamePart(m[4], 60);
      return rest ? `${date}_${rest}` : date;
    }

    m = label.match(/^(\d{1,2})\s*月\s*(\d{1,2})\s*[日號号](.*)$/);
    if (m && currentYear) {
      const date = `${currentYear}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
      const rest = sanitizeFilenamePart(m[3], 60);
      return rest ? `${date}_${rest}` : date;
    }

    m = label.match(/^(\d{1,2})\s*月(.*)$/);
    if (m && currentYear) {
      const ym = `${currentYear}-${m[1].padStart(2, '0')}`;
      const rest = sanitizeFilenamePart(m[2], 60);
      return rest ? `${ym}_${rest}` : ym;
    }

    m = label.match(/^([A-Za-z]{3,9})(?:\s+(\d{1,2}))?(.*)$/);
    if (m && currentYear) {
      const mm = EN_MONTHS[m[1].toLowerCase()];
      if (mm) {
        const base = m[2] ? `${currentYear}-${mm}-${m[2].padStart(2, '0')}` : `${currentYear}-${mm}`;
        const rest = sanitizeFilenamePart(m[3], 60);
        return rest ? `${base}_${rest}` : base;
      }
    }

    m = label.match(/^(\d{1,2})\s+([A-Za-z]{3,9})(.*)$/);
    if (m && currentYear) {
      const mm = EN_MONTHS[m[2].toLowerCase()];
      if (mm) {
        const base = `${currentYear}-${mm}-${m[1].padStart(2, '0')}`;
        const rest = sanitizeFilenamePart(m[3], 60);
        return rest ? `${base}_${rest}` : base;
      }
    }

    const safe = sanitizeFilenamePart(label, 80);
    return currentYear && !safe.includes(currentYear) ? `${currentYear}_${safe}` : safe;
  }

  function isPdfBuffer(buffer) {
    if (!buffer || buffer.byteLength < 5) return false;
    const limit = Math.min(buffer.byteLength, 2048);
    const bytes = new Uint8Array(buffer, 0, limit);
    for (let i = 0; i <= bytes.length - 5; i++) {
      if (
        bytes[i] === 0x25 &&
        bytes[i + 1] === 0x50 &&
        bytes[i + 2] === 0x44 &&
        bytes[i + 3] === 0x46 &&
        bytes[i + 4] === 0x2d
      ) {
        return true;
      }
    }
    return false;
  }

  function createFilenameAllocator(sharedCounts = new Map()) {
    return (prefix, period) => {
      const safePrefix = sanitizeFilenamePart(prefix, 110) || 'BOCHK_eStatement';
      const base = `${safePrefix}_${period}`;
      const count = (sharedCounts.get(base) || 0) + 1;
      sharedCounts.set(base, count);
      return count === 1 ? `${base}.pdf` : `${base}_${count}.pdf`;
    };
  }

  function buildUniqueFilenames(items, prefix) {
    const nextName = createFilenameAllocator();
    return items.map((item) => nextName(prefix, item.period));
  }

  function filterAccountOptions(options) {
    const seen = new Set();
    const valid = [];
    for (const opt of options || []) {
      if (opt.disabled) continue;
      const value = String(opt.value ?? '').trim();
      const label = cleanText(opt.text ?? opt.label ?? '');
      if (!value || !label) continue;
      if (/^(請選擇|请选择|please select|select|-+)$/i.test(label)) continue;
      if (seen.has(value)) continue;
      seen.add(value);
      valid.push({ value, label });
    }
    return valid;
  }

  function extractLast4Digits(text) {
    const matches = String(text || '').match(/\d{4,}/g);
    if (!matches || matches.length === 0) return '';
    return matches[matches.length - 1].slice(-4);
  }

  function normalizeCardsSiteUrl(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    try {
      const u = new URL(withProto);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
      return u.origin;
    } catch (_) {
      return '';
    }
  }

  function buildUploadedIndex(statementsObj) {
    const exactKeys = new Set();
    const ymKeys = new Set();
    const digitsSet = new Set();
    let count = 0;
    for (const st of Object.values(statementsObj || {})) {
      if (!st || st.x) continue;
      const digits = extractLast4Digits(st.digits);
      const dm = String(st.statementDate || '').match(/(20\d{2}-\d{2})(?:-(\d{2}))?/);
      if (!digits || !dm) continue;
      const ym = dm[1];
      digitsSet.add(digits);
      ymKeys.add(`${digits}|${ym}`);
      if (dm[2]) exactKeys.add(`${digits}|${ym}-${dm[2]}`);
      count++;
    }
    return { exactKeys, ymKeys, digitsSet, count };
  }

  function isStatementCategoryEligible(prefix) {
    return !/通知[書书]|advice|notice/i.test(String(prefix || ''));
  }

  function isCreditCardOption(opt, index = null) {
    const label = cleanText(opt?.label ?? opt?.text ?? opt ?? '');
    if (!label || !isStatementCategoryEligible(label)) return false;
    const digits = extractLast4Digits(label);
    if (digits && index?.digitsSet?.has(digits)) return true;
    if (/信用卡|萬事達|万事达|Mastercard|Visa|銀聯|银联|UnionPay|Credit\s*Card|JCB|World|Chill|SOGO|Go\s*卡|鑽石|钻石|白金|扣賬卡/i.test(label)) {
      return true;
    }
    if (/綜合|综合|儲蓄|储蓄|往來|往来|支票|存款|證券|证券|Consolidated/i.test(label)) {
      return false;
    }
    return Boolean(digits && /[-*xX]/.test(label));
  }

  function isUploadedInIndex(index, accountLabel, periodStr) {
    if (!index || index.count === 0 || !isStatementCategoryEligible(accountLabel)) return false;
    const digits = extractLast4Digits(accountLabel);
    if (!digits) return false;
    const m = String(periodStr || '').match(/(20\d{2}-\d{2})(?:-(\d{2}))?/);
    if (!m) return false;
    const ym = m[1];
    if (m[2] && index.exactKeys.has(`${digits}|${ym}-${m[2]}`)) return true;
    return index.ymKeys.has(`${digits}|${ym}`);
  }

  // Export pure helpers for unit tests in Node.js without affecting browser runtime.
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      cleanText,
      sanitizeFilenamePart,
      extractPopupIndex,
      extractYearHeader,
      parsePeriodLabel,
      isPdfBuffer,
      createFilenameAllocator,
      buildUniqueFilenames,
      filterAccountOptions,
      extractLast4Digits,
      normalizeCardsSiteUrl,
      buildUploadedIndex,
      isStatementCategoryEligible,
      isCreditCardOption,
      isUploadedInIndex,
    };
    return;
  }

  const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const pageFetch = (...args) => pageWin.fetch(...args);

  function gmGet(key, fallback = '') {
    try {
      return typeof GM_getValue === 'function' ? GM_getValue(key, fallback) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function gmSet(key, value) {
    try {
      if (typeof GM_setValue === 'function') GM_setValue(key, value);
    } catch (_) {
      // Ignore storage errors.
    }
  }

  function isAutoPushEnabled() {
    return gmGet(GM_CARDS_AUTO_PUSH, true) !== false;
  }

  function setAutoPushEnabled(enabled) {
    gmSet(GM_CARDS_AUTO_PUSH, Boolean(enabled));
  }

  async function toBase64(data) {
    const buf = data instanceof ArrayBuffer
      ? data
      : (typeof data?.arrayBuffer === 'function' ? await data.arrayBuffer() : data);
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const chunk = 0x8000;
    let bin = '';
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function pushPdfToCardsSite(data, filename) {
    return new Promise((resolve) => {
      const siteUrl = normalizeCardsSiteUrl(gmGet(GM_CARDS_SITE_URL, ''));
      if (!siteUrl || !isAutoPushEnabled() || typeof GM_xmlhttpRequest !== 'function') {
        resolve({ skipped: true });
        return;
      }
      Promise.resolve(toBase64(data)).then((pdfBase64) => {
        GM_xmlhttpRequest({
          method: 'POST',
          url: `${siteUrl}/api/statement/import`,
          headers: { 'Content-Type': 'application/json' },
          data: JSON.stringify({ filename, pdfBase64, source: 'userscript' }),
          anonymous: false,
          timeout: 30000,
          onload(res) {
            if (res.status === 401 || res.status === 403) {
              resolve({ ok: false, authRequired: true, message: '账单站未登录' });
              return;
            }
            let parsed = null;
            try { parsed = JSON.parse(res.responseText); } catch (_) {}
            if (res.status < 200 || res.status >= 300 || !parsed?.ok) {
              resolve({ ok: false, message: parsed?.error || `HTTP ${res.status}` });
              return;
            }
            resolve({
              ok: true,
              imported: Number(parsed.imported || 0),
              updated: Number(parsed.updated || 0),
              alreadyExists: !parsed.unsupported && Number(parsed.imported || 0) === 0 && Number(parsed.updated || 0) === 0 && Number(parsed.skipped || 0) > 0,
              unsupported: Boolean(parsed.unsupported),
              resolvedPending: Number(parsed.resolvedPending || 0),
            });
          },
          onerror() { resolve({ ok: false, message: '连接失败' }); },
          ontimeout() { resolve({ ok: false, message: '超时' }); },
        });
      }).catch((e) => resolve({ ok: false, message: e?.message || '编码失败' }));
    });
  }

  function formatPushRowStatus(pushRes, filename) {
    if (!pushRes || pushRes.skipped) return { state: 'ok', text: '已保存', title: filename };
    if (pushRes.ok) {
      if (pushRes.imported > 0) return { state: 'ok', text: '已推送入库', title: `${filename}（已自动入库账单站）` };
      if (pushRes.updated > 0) return { state: 'ok', text: '已推送更新', title: `${filename}（已更新账单站记录）` };
      if (pushRes.alreadyExists) return { state: 'uploaded', text: '已保存·站内已有', title: `${filename}（账单站中已存在）` };
      if (pushRes.unsupported) return { state: 'ok', text: '已保存(非信用卡)', title: `${filename}（非信用卡结单，仅本地保存）` };
      return { state: 'ok', text: '已保存', title: filename };
    }
    if (pushRes.authRequired) return { state: 'ok', text: '已保存(未登录)', title: `${filename}（账单站未登录，点按钮登录后重试）` };
    return { state: 'ok', text: '已保存(推送失败)', title: `${filename}（推送失败：${pushRes.message || '未知错误'}）` };
  }

  function appendPushSummary(baseText, stats) {
    if (!stats) return baseText;
    const parts = [];
    if (stats.imported > 0) parts.push(`推送入库 ${stats.imported}`);
    if (stats.updated > 0) parts.push(`更新 ${stats.updated}`);
    if (stats.authRequired) parts.push('账单站未登录未推送');
    else if (stats.failed > 0) parts.push(`推送失败 ${stats.failed}`);
    return parts.length > 0 ? `${baseText} · ${parts.join('，')}` : baseText;
  }

  function fetchCardsUploadedIndex(siteUrl) {
    return new Promise((resolve) => {
      if (!siteUrl || typeof GM_xmlhttpRequest !== 'function') {
        resolve({ ok: false, reason: 'unconfigured' });
        return;
      }
      GM_xmlhttpRequest({
        method: 'GET',
        url: `${siteUrl}/api/state`,
        anonymous: false,
        timeout: 10000,
        onload(res) {
          if (res.status === 401 || res.status === 403) {
            resolve({ ok: false, authRequired: true });
            return;
          }
          if (res.status < 200 || res.status >= 300) {
            resolve({ ok: false, reason: `HTTP ${res.status}` });
            return;
          }
          try {
            const parsed = JSON.parse(res.responseText);
            const statements = parsed?.data?.statements || {};
            resolve({ ok: true, index: buildUploadedIndex(statements) });
          } catch (_) {
            resolve({ ok: false, reason: '解析失败' });
          }
        },
        onerror() {
          resolve({ ok: false, reason: '连接失败' });
        },
        ontimeout() {
          resolve({ ok: false, reason: '超时' });
        },
      });
    });
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      #${BAR_ID} {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        margin: 8px 0 6px;
        padding: 6px 10px;
        background: #f8f7f6;
        border: 1px solid #d9d5d2;
        border-radius: 4px;
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", Arial, sans-serif;
        font-size: 12px;
        color: #2c2c2c;
        line-height: 1.4;
      }
      #${BAR_ID} .bochk-dl-btn {
        appearance: none;
        border: 1px solid #9e1b32;
        background: #9e1b32;
        color: #fff;
        font-size: 12px;
        font-weight: 500;
        padding: 4px 10px;
        border-radius: 3px;
        cursor: pointer;
        white-space: nowrap;
      }
      #${BAR_ID} .bochk-dl-btn:hover:not(:disabled) {
        background: #841529;
        border-color: #841529;
      }
      #${BAR_ID} .bochk-dl-btn:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      #${BAR_ID} .bochk-dl-btn.is-stop,
      #${BAR_ID} .bochk-dl-link.is-stop {
        background: #4b4b4b;
        border-color: #4b4b4b;
        color: #fff;
        font-weight: 500;
      }
      #${BAR_ID} .bochk-dl-btn.is-stop:hover,
      #${BAR_ID} .bochk-dl-link.is-stop:hover {
        background: #333;
        border-color: #333;
      }
      #${BAR_ID} .bochk-dl-link {
        appearance: none;
        border: 1px solid #ccc6c2;
        background: #fff;
        color: #333;
        font-size: 12px;
        padding: 4px 8px;
        border-radius: 3px;
        cursor: pointer;
        white-space: nowrap;
      }
      #${BAR_ID} .bochk-dl-link:hover:not(:disabled) {
        background: #f0ece9;
      }
      #${BAR_ID} .bochk-dl-link:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      #${BAR_ID} .bochk-dl-link.is-warn {
        border-color: #d97706;
        color: #b45309;
      }
      #${BAR_ID} .bochk-dl-sep {
        width: 1px;
        height: 14px;
        background: #d9d5d2;
      }
      #${BAR_ID} .bochk-dl-opt {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        color: #555;
        cursor: pointer;
        user-select: none;
        white-space: nowrap;
      }
      #${BAR_ID} .bochk-dl-opt input {
        margin: 0;
        cursor: pointer;
        accent-color: #9e1b32;
      }
      #${BAR_ID} .bochk-dl-status {
        margin-left: auto;
        color: #555;
        font-variant-numeric: tabular-nums;
      }
      #${BAR_ID} .bochk-dl-status.is-error { color: #b42318; }
      #${BAR_ID} .bochk-dl-status.is-done { color: #157347; }
      .bochk-dl-cb {
        vertical-align: middle;
        margin: 0 16px 0 0;
        flex: 0 0 auto;
        cursor: pointer;
        accent-color: #9e1b32;
      }
      .bochk-dl-year-cb {
        vertical-align: middle;
        margin: 0 6px 0 4px;
        cursor: pointer;
        accent-color: #9e1b32;
      }
      .bochk-dl-tag {
        display: inline-block;
        margin-left: 8px;
        font-size: 11px;
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", Arial, sans-serif;
        font-variant-numeric: tabular-nums;
      }
      .bochk-dl-tag.is-loading { color: #666; }
      .bochk-dl-tag.is-ok { color: #157347; }
      .bochk-dl-tag.is-uploaded { color: #0f766e; }
      .bochk-dl-tag.is-err { color: #b42318; }
      #${FLOAT_ID} {
        position: fixed;
        right: 18px;
        bottom: 18px;
        z-index: 9999;
        display: flex;
        align-items: center;
        padding: 4px 6px;
        background: #fff;
        border: 1px solid #d9d5d2;
        border-radius: 999px;
        box-shadow: 0 2px 10px rgba(0, 0, 0, 0.14);
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", Arial, sans-serif;
      }
      #${FLOAT_ID} button {
        appearance: none;
        border: 1px solid #9e1b32;
        background: #9e1b32;
        color: #fff;
        font-size: 12px;
        font-weight: 500;
        padding: 4px 10px;
        border-radius: 999px;
        cursor: pointer;
        white-space: nowrap;
      }
      #${FLOAT_ID} button:hover {
        background: #841529;
        border-color: #841529;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  // ---------------------------------------------------------------------------
  // Post-login auto-navigation to e-Statement page & default first-card search
  // ---------------------------------------------------------------------------
  function isAutoJumpEnabled() {
    try {
      return localStorage.getItem(STORAGE_AUTO_JUMP) !== '0';
    } catch (_) {
      return true;
    }
  }

  function setAutoJumpEnabled(val) {
    try {
      localStorage.setItem(STORAGE_AUTO_JUMP, val ? '1' : '0');
    } catch (_) {
      // Ignore storage errors.
    }
  }

  function isOnEstatementPath() {
    return /\/eav\./i.test(location.pathname);
  }

  function findEstatementNavLink() {
    const candidates = [...document.querySelectorAll('a, td, li, span, div')].filter(
      (el) => el.offsetParent !== null && el.children.length <= 2
    );
    const re = /^(電子結單\/通知書|电子结单\/通知书|電子結單|电子结单|e-?Statement(\s*\/\s*e-?Advice)?)$/i;
    const links = candidates.filter((el) => re.test(cleanText(el.textContent)));
    return links.find((el) => el.tagName === 'A') || links[links.length - 1] || null;
  }

  function hasLogoutControl() {
    return [...document.querySelectorAll('a, button, input[type="button"], img')].some((el) => {
      if (el.offsetParent === null) return false;
      const text = cleanText(el.textContent || el.value || el.alt || '');
      return /^(登出|Logout|Log\s*out)$/i.test(text);
    });
  }

  function handleNonEstatementPage() {
    if (/login|logout|signout/i.test(location.pathname)) {
      try {
        sessionStorage.removeItem(SESSION_AUTO_JUMPED);
        sessionStorage.removeItem(SESSION_AUTO_SEARCHED);
      } catch (_) {
        // Ignore storage errors.
      }
      return;
    }

    const navLink = findEstatementNavLink();
    if (!navLink || !hasLogoutControl()) return;

    injectStyles();
    if (!document.getElementById(FLOAT_ID) && document.body) {
      const wrap = document.createElement('div');
      wrap.id = FLOAT_ID;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '直达电子结单';
      btn.addEventListener('click', () => {
        try {
          sessionStorage.removeItem(SESSION_AUTO_SEARCHED);
        } catch (_) {}
        navLink.click();
      });
      wrap.append(btn);
      document.body.append(wrap);
    }

    if (isAutoJumpEnabled()) {
      let alreadyJumped = false;
      try {
        alreadyJumped = sessionStorage.getItem(SESSION_AUTO_JUMPED) === '1';
      } catch (_) {}
      if (!alreadyJumped) {
        try {
          sessionStorage.setItem(SESSION_AUTO_JUMPED, '1');
          sessionStorage.removeItem(SESSION_AUTO_SEARCHED);
        } catch (_) {}
        navLink.click();
      }
    }
  }

  function maybeAutoSearchDefaultCard(form) {
    if (!isAutoJumpEnabled()) return;
    try {
      if (sessionStorage.getItem(SESSION_AUTO_SEARCHED) === '1') return;
    } catch (_) {}

    const isSearch = form.querySelector('input[name="hid_str_isSearch"]')?.value;
    if (isSearch === 'Y') return;

    const existVal = form.querySelector('input[name="hid_str_accStmtExist"]')?.value;
    const regVal = form.querySelector('input[name="hid_str_accNumReg"]')?.value;
    if (existVal === 'N' && regVal === 'N') return;

    try {
      sessionStorage.setItem(SESSION_AUTO_SEARCHED, '1');
    } catch (_) {}

    const searchBtn = document.querySelector('#btn_search_li a, #btn_search_li');
    if (searchBtn) {
      searchBtn.click();
    } else if (typeof pageWin.sub_step === 'function') {
      pageWin.sub_step('S');
    }
  }

  function getSelectByName(form, name) {
    return form?.querySelector(`select[name="${name}"]`) || null;
  }

  function getFilenamePrefix(form) {
    const stmtSelect = getSelectByName(form, 'sel_str_stmtAccType');
    const typeSelect = getSelectByName(form, 'sel_str_type');
    const stmtText = stmtSelect?.selectedOptions?.[0]?.text || '';
    const typeText = typeSelect?.selectedOptions?.[0]?.text || '';
    return cleanText(stmtText) || cleanText(typeText) || 'BOCHK_eStatement';
  }

  function serializeFormEntries(form) {
    const entries = [];
    for (const el of [...form.elements]) {
      if (!el.name || el.disabled) continue;
      const tag = el.tagName.toLowerCase();
      const type = (el.type || '').toLowerCase();
      if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
        if (!el.checked) continue;
      }
      if (tag === 'input' && ['submit', 'button', 'image', 'file', 'reset'].includes(type)) {
        continue;
      }
      if (tag === 'button') continue;
      if (tag === 'select' && el.multiple) {
        for (const opt of [...el.options]) {
          if (opt.selected) entries.push([el.name, opt.value]);
        }
        continue;
      }
      entries.push([el.name, el.value]);
    }
    return entries;
  }

  function collectItems(table, initialYear = '') {
    const rows = [...table.querySelectorAll('tr')];
    const items = [];
    const yearGroups = new Map();
    let currentYear = initialYear;

    for (const tr of rows) {
      const link = tr.querySelector('a[onclick*="popupPdf"]');
      if (!link) {
        const year = extractYearHeader(tr.textContent);
        if (year) {
          currentYear = year;
          if (!yearGroups.has(year)) {
            yearGroups.set(year, { year, headerRow: tr, items: [] });
          }
        }
        continue;
      }

      const index = extractPopupIndex(link.getAttribute('onclick'));
      if (index === null) continue;

      const label = cleanText(link.textContent);
      const period = parsePeriodLabel(label, currentYear);
      const item = {
        index,
        label,
        year: currentYear,
        period,
        row: tr,
        link,
        checkbox: null,
        statusEl: null,
        filename: '',
        failed: false,
        uploaded: false,
      };
      items.push(item);

      if (currentYear && yearGroups.has(currentYear)) {
        yearGroups.get(currentYear).items.push(item);
      }
    }

    return { items, yearGroups, lastYear: currentYear };
  }

  function hasNextPageControl(doc) {
    return Boolean(
      doc.getElementById('nextPage_li') ||
      doc.querySelector('a[onclick*="sub_step(\'N\')"], a[onclick*=\'sub_step("N")\']')
    );
  }

  function parseSearchDocument(doc, initialYear = '') {
    const form = doc.forms?.['form_enquiry'] || doc.querySelector('form[name="form_enquiry"]');
    const firstLink = doc.querySelector('a[onclick*="popupPdf"]');
    const table = firstLink?.closest('table') || null;
    const collected = table
      ? collectItems(table, initialYear)
      : { items: [], yearGroups: new Map(), lastYear: initialYear };
    const pageNoInput = form?.querySelector('input[name="hid_str_pageNo"]');
    const pageNo = parseInt(pageNoInput?.value || '1', 10) || 1;

    return {
      form,
      entries: form ? serializeFormEntries(form) : [],
      items: collected.items,
      lastYear: collected.lastYear,
      pageNo,
      hasNext: hasNextPageControl(doc),
      prefix: form ? getFilenamePrefix(form) : 'BOCHK_eStatement',
    };
  }

  function triggerBlobDownload(buffer, filename) {
    const blob = new Blob([buffer], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS);
  }

  function buildParams(baseEntries, overrides = {}) {
    const params = new URLSearchParams();
    for (const [k, v] of baseEntries) {
      params.append(k, String(v));
    }
    for (const [k, v] of Object.entries(overrides)) {
      params.set(k, String(v));
    }
    return params;
  }

  async function postFormDocument(url, baseEntries, overrides, signal) {
    const params = buildParams(baseEntries, overrides);
    const res = await pageFetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const html = await res.text();
    if (/登[入錄]網上銀行|session\s*timeout|連線逾時|会话超时/i.test(html.slice(0, 1500)) && !/form_enquiry/.test(html)) {
      throw new Error('会话可能已超时');
    }
    return new DOMParser().parseFromString(html, 'text/html');
  }

  async function fetchStatementPdf(baseEntries, index, signal) {
    const params = buildParams(baseEntries, { hid_str_index: index });
    const res = await pageFetch(ENDPOINT_PDF, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal,
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const buffer = await res.arrayBuffer();
    if (!isPdfBuffer(buffer)) {
      const preview = new TextDecoder('utf-8', { fatal: false })
        .decode(buffer.slice(0, 400))
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const hint = /登[入錄]|timeout|超[時时]|session/i.test(preview)
        ? '会话可能已超时'
        : '返回的不是 PDF';
      throw new Error(hint);
    }

    return buffer;
  }

  function setRowStatus(item, state, text, title = '') {
    if (!item?.statusEl) return;
    item.statusEl.className = 'bochk-dl-tag' + (state ? ` is-${state}` : '');
    item.statusEl.textContent = text;
    item.statusEl.title = title;
  }

  function init() {
    if (!isOnEstatementPath()) {
      handleNonEstatementPage();
      return;
    }

    const form = document.forms['form_enquiry'];
    if (!form) return;

    const firstLink = document.querySelector('a[onclick*="popupPdf"]');
    if (!firstLink) {
      maybeAutoSearchDefaultCard(form);
      return;
    }

    try {
      sessionStorage.setItem(SESSION_AUTO_SEARCHED, '1');
    } catch (_) {}

    const table = firstLink.closest('table');
    if (!table || document.getElementById(BAR_ID)) return;

    const { items, yearGroups, lastYear: currentLastYear } = collectItems(table);
    if (items.length === 0) return;

    const baseFormEntries = serializeFormEntries(form);
    const currentPageNo = parseInt(form.querySelector('input[name="hid_str_pageNo"]')?.value || '1', 10) || 1;
    const hasNext = hasNextPageControl(document);
    const isMultiPage = hasNext || currentPageNo > 1;
    const prefix = getFilenamePrefix(form);

    const stmtSelect = getSelectByName(form, 'sel_str_stmtAccType');
    const accountOptions = stmtSelect ? filterAccountOptions([...stmtSelect.options]) : [];
    const currentAccountValue = stmtSelect ? String(stmtSelect.value || '').trim() : '';
    const needsEnquiryReload = Boolean(
      stmtSelect && /sub_step\s*\(\s*['"]T['"]\s*\)|enquiry\.do/i.test(stmtSelect.getAttribute('onchange') || '')
    );

    const filenames = buildUniqueFilenames(items, prefix);
    items.forEach((item, i) => {
      item.filename = filenames[i];
    });

    injectStyles();

    for (const item of items) {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = true;
      cb.className = 'bochk-dl-cb';
      cb.title = item.filename;
      item.checkbox = cb;

      const statusEl = document.createElement('span');
      statusEl.className = 'bochk-dl-tag';
      item.statusEl = statusEl;

      const li = item.link.querySelector('li');
      const container = item.link.parentElement;
      if (li && container) {
        container.style.display = 'flex';
        container.style.alignItems = 'center';
        container.style.marginLeft = '12px';
        container.insertBefore(cb, item.link);
        container.appendChild(statusEl);
      } else {
        item.link.before(cb);
        item.link.after(statusEl);
      }
    }

    const yearCheckboxes = new Map();
    for (const [year, group] of yearGroups) {
      if (group.items.length === 0) continue;
      const cell = [...group.headerRow.cells].find((td) => extractYearHeader(td.textContent) === year);
      if (!cell) continue;
      const ycb = document.createElement('input');
      ycb.type = 'checkbox';
      ycb.checked = true;
      ycb.className = 'bochk-dl-year-cb';
      ycb.title = `勾选/取消 ${year} 年全部 (${group.items.length})`;
      cell.prepend(ycb);
      yearCheckboxes.set(year, ycb);

      ycb.addEventListener('change', () => {
        for (const it of group.items) {
          it.checkbox.checked = ycb.checked;
        }
        syncUI();
      });
    }

    const bar = document.createElement('div');
    bar.id = BAR_ID;

    const btnSelected = document.createElement('button');
    btnSelected.type = 'button';
    btnSelected.className = 'bochk-dl-btn';

    const btnAllPages = document.createElement('button');
    btnAllPages.type = 'button';
    btnAllPages.className = 'bochk-dl-link';
    btnAllPages.textContent = '下载全部页';
    btnAllPages.title = '自动跨页下载当前账户全部未入库结单';
    if (!isMultiPage) btnAllPages.style.display = 'none';

    const btnLatest = document.createElement('button');
    btnLatest.type = 'button';
    btnLatest.className = 'bochk-dl-link';
    const latestLabel = currentPageNo === 1 ? `下载最新 (${items[0].period})` : '下载最新';
    btnLatest.textContent = latestLabel;
    btnLatest.title = currentPageNo === 1
      ? `下载当前账户最新 1 份：${items[0].filename}`
      : '下载当前账户第 1 页最新 1 份结单';

    const btnCategoryLatest = document.createElement('button');
    btnCategoryLatest.type = 'button';
    btnCategoryLatest.className = 'bochk-dl-link';
    btnCategoryLatest.textContent = `本类全部最新 (${accountOptions.length})`;
    btnCategoryLatest.title = '依次下载当前分类下所有账户/卡片各自最新 1 份未入库结单';
    if (accountOptions.length < 2) btnCategoryLatest.style.display = 'none';

    const btnAllCardsMissing = document.createElement('button');
    btnAllCardsMissing.type = 'button';
    btnAllCardsMissing.className = 'bochk-dl-link';
    btnAllCardsMissing.textContent = '全部卡未上传';
    btnAllCardsMissing.title = '自动跨卡跨页遍历全部信用卡，跳过账单站已入库项，一次性下载所有未上传结单';
    if (accountOptions.length < 2) btnAllCardsMissing.style.display = 'none';

    const sep = document.createElement('span');
    sep.className = 'bochk-dl-sep';

    const btnAll = document.createElement('button');
    btnAll.type = 'button';
    btnAll.className = 'bochk-dl-link';
    btnAll.textContent = '全选';

    const btnNone = document.createElement('button');
    btnNone.type = 'button';
    btnNone.className = 'bochk-dl-link';
    btnNone.textContent = '清空';

    const btnRetry = document.createElement('button');
    btnRetry.type = 'button';
    btnRetry.className = 'bochk-dl-link';
    btnRetry.textContent = '仅选失败项';
    btnRetry.style.display = 'none';

    const sep2 = document.createElement('span');
    sep2.className = 'bochk-dl-sep';

    const btnCards = document.createElement('button');
    btnCards.type = 'button';
    btnCards.className = 'bochk-dl-link';

    const autoPushLabel = document.createElement('label');
    autoPushLabel.className = 'bochk-dl-opt';
    autoPushLabel.title = '下载 PDF 的同时自动推送解析入库到关联的个人账单站（复用浏览器登录态）';
    const autoPushCb = document.createElement('input');
    autoPushCb.type = 'checkbox';
    autoPushCb.checked = isAutoPushEnabled();
    autoPushCb.addEventListener('change', () => setAutoPushEnabled(autoPushCb.checked));
    autoPushLabel.append(autoPushCb, document.createTextNode('自动推送'));

    const autoJumpLabel = document.createElement('label');
    autoJumpLabel.className = 'bochk-dl-opt';
    autoJumpLabel.title = '登录后自动跳至电子结单并搜索默认第一张卡';
    const autoJumpCb = document.createElement('input');
    autoJumpCb.type = 'checkbox';
    autoJumpCb.checked = isAutoJumpEnabled();
    autoJumpCb.addEventListener('change', () => setAutoJumpEnabled(autoJumpCb.checked));
    autoJumpLabel.append(autoJumpCb, document.createTextNode('登录后直达'));

    const statusText = document.createElement('span');
    statusText.className = 'bochk-dl-status';

    bar.append(
      btnSelected,
      btnAllPages,
      btnLatest,
      btnCategoryLatest,
      btnAllCardsMissing,
      sep,
      btnAll,
      btnNone,
      btnRetry,
      sep2,
      btnCards,
      autoPushLabel,
      autoJumpLabel,
      statusText
    );
    table.before(bar);

    let activeTask = null;
    let abortController = null;
    let uploadedIndex = null;
    let cardsSyncState = 'idle'; // 'idle' | 'syncing' | 'ok' | 'auth' | 'error'
    let currentPushStats = null;

    async function deliverPdf(buffer, filename) {
      triggerBlobDownload(buffer, filename);
      const pushRes = await pushPdfToCardsSite(buffer, filename);
      if (pushRes && !pushRes.skipped) {
        if (currentPushStats) {
          if (pushRes.ok) {
            currentPushStats.imported += pushRes.imported || 0;
            currentPushStats.updated += pushRes.updated || 0;
          } else if (pushRes.authRequired) {
            currentPushStats.authRequired = true;
          } else {
            currentPushStats.failed += 1;
          }
        }
        if (pushRes.authRequired) {
          cardsSyncState = 'auth';
          updateCardsButton();
        }
      }
      return formatPushRowStatus(pushRes, filename);
    }

    const actionButtons = [
      { key: 'selected', el: btnSelected },
      { key: 'allPages', el: btnAllPages },
      { key: 'latest', el: btnLatest },
      { key: 'categoryLatest', el: btnCategoryLatest },
      { key: 'allCardsMissing', el: btnAllCardsMissing },
    ];

    function getSelectedItems() {
      return items.filter((it) => it.checkbox.checked);
    }

    function updateCardsButton() {
      const siteUrl = normalizeCardsSiteUrl(gmGet(GM_CARDS_SITE_URL, ''));
      autoPushLabel.style.display = siteUrl ? '' : 'none';
      autoPushCb.checked = isAutoPushEnabled();
      btnCards.classList.remove('is-warn');
      if (!siteUrl) {
        btnCards.textContent = '关联账单站';
        btnCards.title = '配置个人账单站地址，自动标出已入库月份并只勾选未上传项';
        return;
      }
      if (cardsSyncState === 'syncing') {
        btnCards.textContent = '同步中…';
        btnCards.title = `正在读取 ${siteUrl}`;
      } else if (cardsSyncState === 'auth') {
        btnCards.textContent = '账单站未登录';
        btnCards.classList.add('is-warn');
        btnCards.title = `点击重试同步；如仍未登录将打开 ${siteUrl}（按住 Option/Alt 点击修改地址）`;
      } else if (cardsSyncState === 'error') {
        btnCards.textContent = '账单站重试';
        btnCards.classList.add('is-warn');
        btnCards.title = `读取 ${siteUrl} 失败，点击重试（按住 Option/Alt 点击修改地址）`;
      } else {
        const matched = items.filter((it) => it.uploaded).length;
        btnCards.textContent = matched > 0 ? `已入库 ${matched} ↻` : '账单站 ↻';
        btnCards.title = `已关联 ${siteUrl}（点击刷新；按住 Option/Alt 点击修改地址）`;
      }
    }

    function applyUploadedIndexToRows() {
      if (!uploadedIndex) return;
      for (const item of items) {
        const uploaded = isUploadedInIndex(uploadedIndex, prefix, item.period);
        const wasUploaded = item.uploaded;
        item.uploaded = uploaded;
        if (uploaded) {
          item.checkbox.checked = false;
          if (!item.statusEl.textContent || item.statusEl.classList.contains('is-uploaded')) {
            setRowStatus(item, 'uploaded', '已入库', '账单站中已存在');
          }
        } else if (wasUploaded && item.statusEl.classList.contains('is-uploaded')) {
          setRowStatus(item, '', '');
          item.checkbox.checked = true;
        }
      }
      updateCardsButton();
      syncUI();
    }

    async function syncCardsSite({ manual = false, openOnAuth = false } = {}) {
      const siteUrl = normalizeCardsSiteUrl(gmGet(GM_CARDS_SITE_URL, ''));
      if (!siteUrl) {
        uploadedIndex = null;
        cardsSyncState = 'idle';
        updateCardsButton();
        return { ok: false, reason: 'unconfigured' };
      }
      cardsSyncState = 'syncing';
      updateCardsButton();
      const res = await fetchCardsUploadedIndex(siteUrl);
      if (res.ok) {
        uploadedIndex = res.index;
        cardsSyncState = 'ok';
        applyUploadedIndexToRows();
        if (manual && !activeTask) {
          const digits = extractLast4Digits(prefix);
          const matched = items.filter((it) => it.uploaded).length;
          statusText.className = 'bochk-dl-status is-done';
          if (matched > 0) {
            statusText.textContent = `已同步（站内 ${res.index.count} 份）：本页命中 ${matched} 份已入库`;
          } else if (digits && res.index.digitsSet.has(digits)) {
            statusText.textContent = `已同步（站内 ${res.index.count} 份）：本页暂无已入库结单`;
          } else {
            statusText.textContent = `已同步（站内 ${res.index.count} 份）：当前账户不在账单站中`;
          }
        }
        return res;
      }
      if (res.authRequired) {
        uploadedIndex = null;
        cardsSyncState = 'auth';
        updateCardsButton();
        if (openOnAuth) {
          pageWin.open(`${siteUrl}/`, '_blank');
        }
        if (manual && !activeTask) {
          statusText.className = 'bochk-dl-status is-error';
          statusText.textContent = openOnAuth
            ? '账单站未登录，已打开登录页，登录后回来再点一次'
            : '账单站未登录，点按钮打开登录页';
        }
        return res;
      }
      uploadedIndex = null;
      cardsSyncState = 'error';
      updateCardsButton();
      if (manual && !activeTask) {
        statusText.className = 'bochk-dl-status is-error';
        statusText.textContent = `账单站同步失败：${res.reason || '未知错误'}`;
      }
      return res;
    }

    function promptConfigureCardsSite() {
      const current = gmGet(GM_CARDS_SITE_URL, '');
      const input = pageWin.prompt('输入你的账单站地址（如 https://cards.example.com），留空清除关联：', current);
      if (input === null) return;
      const normalized = normalizeCardsSiteUrl(input);
      if (input.trim() && !normalized) {
        statusText.className = 'bochk-dl-status is-error';
        statusText.textContent = '网址格式无效';
        return;
      }
      gmSet(GM_CARDS_SITE_URL, normalized);
      if (!normalized) {
        uploadedIndex = null;
        cardsSyncState = 'idle';
        for (const it of items) {
          if (it.uploaded) {
            it.uploaded = false;
            it.checkbox.checked = true;
            if (it.statusEl.classList.contains('is-uploaded')) setRowStatus(it, '', '');
          }
        }
        updateCardsButton();
        syncUI();
        return;
      }
      syncCardsSite({ manual: true });
    }

    if (typeof GM_registerMenuCommand === 'function') {
      GM_registerMenuCommand('设置账单站地址', promptConfigureCardsSite);
    }

    btnCards.addEventListener('click', (e) => {
      const siteUrl = normalizeCardsSiteUrl(gmGet(GM_CARDS_SITE_URL, ''));
      if (!siteUrl || e.altKey) {
        promptConfigureCardsSite();
        return;
      }
      if (cardsSyncState === 'auth') {
        syncCardsSite({ manual: true, openOnAuth: true });
        return;
      }
      syncCardsSite({ manual: true });
    });

    function syncUI() {
      const running = activeTask !== null;
      const selectedCount = getSelectedItems().length;
      const failedCount = items.filter((it) => it.failed).length;

      for (const [year, group] of yearGroups) {
        const ycb = yearCheckboxes.get(year);
        if (!ycb) continue;
        const checkedInYear = group.items.filter((it) => it.checkbox.checked).length;
        ycb.checked = checkedInYear === group.items.length;
        ycb.indeterminate = checkedInYear > 0 && checkedInYear < group.items.length;
      }

      btnSelected.textContent = activeTask === 'selected' ? '停止' : `批量下载 (${selectedCount})`;
      btnAllPages.textContent = activeTask === 'allPages' ? '停止' : '下载全部页';
      btnLatest.textContent = activeTask === 'latest' ? '停止' : latestLabel;
      btnCategoryLatest.textContent = activeTask === 'categoryLatest'
        ? '停止'
        : `本类全部最新 (${accountOptions.length})`;
      btnAllCardsMissing.textContent = activeTask === 'allCardsMissing' ? '停止' : '全部卡未上传';

      for (const { key, el } of actionButtons) {
        const isCurrent = activeTask === key;
        el.classList.toggle('is-stop', isCurrent);
        if (running) {
          el.disabled = !isCurrent;
        } else {
          el.disabled = key === 'selected' && selectedCount === 0;
        }
      }

      btnAll.disabled = running;
      btnNone.disabled = running;
      btnRetry.disabled = running;
      btnCards.disabled = running;
      autoPushCb.disabled = running;
      btnRetry.style.display = failedCount > 0 ? '' : 'none';

      for (const it of items) {
        it.checkbox.disabled = running;
      }
      for (const ycb of yearCheckboxes.values()) {
        ycb.disabled = running;
      }
    }

    async function restoreSessionState(didSwitchAccount = false) {
      try {
        if (didSwitchAccount && needsEnquiryReload && currentAccountValue) {
          await postFormDocument(
            ENDPOINT_ENQUIRY,
            baseFormEntries,
            { sel_str_stmtAccType: currentAccountValue, hid_str_isSearch: '', hid_str_changeFlag: '' }
          );
        }
        await postFormDocument(ENDPOINT_SEARCH, baseFormEntries, {});
      } catch (_) {}
    }

    async function runTask(taskKey, executor) {
      if (activeTask === taskKey) {
        abortController?.abort();
        return;
      }
      if (activeTask !== null) return;

      activeTask = taskKey;
      abortController = new AbortController();
      const { signal } = abortController;
      currentPushStats = { imported: 0, updated: 0, failed: 0, authRequired: false };
      statusText.className = 'bochk-dl-status';
      syncUI();

      try {
        await executor(signal);
      } finally {
        const pushStats = currentPushStats;
        currentPushStats = null;
        if (statusText.textContent && pushStats) {
          statusText.textContent = appendPushSummary(statusText.textContent, pushStats);
        }
        activeTask = null;
        abortController = null;
        syncUI();
        if (pushStats && (pushStats.imported > 0 || pushStats.updated > 0)) {
          void syncCardsSite();
        }
      }
    }

    for (const it of items) {
      it.checkbox.addEventListener('change', syncUI);
    }

    btnAll.addEventListener('click', () => {
      items.forEach((it) => { it.checkbox.checked = true; });
      syncUI();
    });

    btnNone.addEventListener('click', () => {
      items.forEach((it) => { it.checkbox.checked = false; });
      syncUI();
    });

    btnRetry.addEventListener('click', () => {
      items.forEach((it) => { it.checkbox.checked = it.failed; });
      syncUI();
    });

    btnSelected.addEventListener('click', () => {
      const queue = getSelectedItems();
      if (activeTask === null && queue.length === 0) return;

      runTask('selected', async (signal) => {
        let doneCount = 0;
        let failCount = 0;
        let consecutiveErrors = 0;
        let stoppedEarlyReason = '';

        for (let i = 0; i < queue.length; i++) {
          if (signal.aborted) break;
          const item = queue[i];
          item.failed = false;
          setRowStatus(item, 'loading', '下载中…');
          statusText.textContent = `${i + 1}/${queue.length} ${item.period}`;

          try {
            const buffer = await fetchStatementPdf(baseFormEntries, item.index, signal);
            const stInfo = await deliverPdf(buffer, item.filename);
            doneCount++;
            consecutiveErrors = 0;
            item.checkbox.checked = false;
            setRowStatus(item, stInfo.state, stInfo.text, stInfo.title);
          } catch (err) {
            if (err.name === 'AbortError') {
              setRowStatus(item, item.uploaded ? 'uploaded' : '', item.uploaded ? '已入库' : '');
              break;
            }
            failCount++;
            consecutiveErrors++;
            item.failed = true;
            const reason = err?.message || '下载失败';
            setRowStatus(item, 'err', `失败：${reason}`, reason);
            if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
              stoppedEarlyReason = `连续失败 ${consecutiveErrors} 次（${reason}），已暂停`;
              break;
            }
          }

          if (i < queue.length - 1 && !signal.aborted) {
            try {
              await sleep(DOWNLOAD_DELAY_MS, signal);
            } catch (err) {
              if (err.name === 'AbortError') break;
            }
          }
        }

        if (stoppedEarlyReason) {
          statusText.className = 'bochk-dl-status is-error';
          statusText.textContent = `${stoppedEarlyReason}（已保存 ${doneCount}）`;
        } else if (signal.aborted) {
          statusText.className = 'bochk-dl-status';
          statusText.textContent = `已停止（已保存 ${doneCount}/${queue.length}）`;
        } else if (failCount > 0) {
          statusText.className = 'bochk-dl-status is-error';
          statusText.textContent = `完成 ${doneCount}/${queue.length}，失败 ${failCount}`;
        } else {
          statusText.className = 'bochk-dl-status is-done';
          statusText.textContent = `全部完成 ${doneCount}/${queue.length}`;
        }
      });
    });

    btnAllPages.addEventListener('click', () => {
      runTask('allPages', async (signal) => {
        const nextFilename = createFilenameAllocator();
        let doneCount = 0;
        let skipUploaded = 0;
        let failCount = 0;
        let pagesDone = 0;
        let consecutiveErrors = 0;
        let stoppedEarlyReason = '';
        let sessionMutated = false;

        try {
          let pageNo = 1;
          let pageEntries = baseFormEntries;
          let pageItems = null;
          let pageHasNext = false;
          let carryYear = '';
          let isLivePage = false;

          if (currentPageNo === 1) {
            pageItems = items;
            pageHasNext = hasNext;
            carryYear = currentLastYear;
            isLivePage = true;
          } else {
            sessionMutated = true;
            statusText.textContent = '加载第 1 页…';
            const doc1 = await postFormDocument(
              ENDPOINT_SEARCH,
              baseFormEntries,
              { hid_str_isSearch: 'Y', hid_str_pageNo: '1' },
              signal
            );
            const p1 = parseSearchDocument(doc1, '');
            pageEntries = p1.entries;
            pageItems = p1.items;
            pageHasNext = p1.hasNext;
            carryYear = p1.lastYear;
          }

          while (pageItems && pageItems.length > 0 && pageNo <= MAX_PAGES && !signal.aborted) {
            pagesDone = pageNo;
            for (let i = 0; i < pageItems.length; i++) {
              if (signal.aborted) break;
              const item = pageItems[i];
              const filename = nextFilename(prefix, item.period);

              if (uploadedIndex && isUploadedInIndex(uploadedIndex, prefix, item.period)) {
                skipUploaded++;
                if (isLivePage) {
                  item.uploaded = true;
                  item.checkbox.checked = false;
                  setRowStatus(item, 'uploaded', '已入库', '账单站中已存在');
                }
                continue;
              }

              if (isLivePage) {
                item.failed = false;
                setRowStatus(item, 'loading', '下载中…');
              }
              statusText.textContent = `第 ${pageNo} 页 · ${i + 1}/${pageItems.length} · ${item.period}`;

              try {
                const buffer = await fetchStatementPdf(pageEntries, item.index, signal);
                const stInfo = await deliverPdf(buffer, filename);
                doneCount++;
                consecutiveErrors = 0;
                if (isLivePage) {
                  item.checkbox.checked = false;
                  setRowStatus(item, stInfo.state, stInfo.text, stInfo.title);
                }
              } catch (err) {
                if (err.name === 'AbortError') {
                  if (isLivePage) setRowStatus(item, '', '');
                  break;
                }
                failCount++;
                consecutiveErrors++;
                const reason = err?.message || '下载失败';
                if (isLivePage) {
                  item.failed = true;
                  setRowStatus(item, 'err', `失败：${reason}`, reason);
                }
                if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
                  stoppedEarlyReason = `连续失败 ${consecutiveErrors} 次（${reason}），已暂停`;
                  break;
                }
              }

              const hasMoreAfterThis = i < pageItems.length - 1 || pageHasNext;
              if (hasMoreAfterThis && !signal.aborted) {
                try {
                  await sleep(DOWNLOAD_DELAY_MS, signal);
                } catch (err) {
                  if (err.name === 'AbortError') break;
                }
              }
            }

            if (signal.aborted || stoppedEarlyReason || !pageHasNext) break;

            const nextPageNo = pageNo + 1;
            sessionMutated = true;
            statusText.textContent = `加载第 ${nextPageNo} 页…`;
            try {
              const nextDoc = await postFormDocument(
                ENDPOINT_SEARCH,
                pageEntries,
                { hid_str_isSearch: 'Y', hid_str_pageNo: String(nextPageNo) },
                signal
              );
              const parsed = parseSearchDocument(nextDoc, carryYear);
              if (parsed.items.length === 0 || parsed.pageNo === pageNo) {
                break;
              }
              pageNo = nextPageNo;
              pageEntries = parsed.entries;
              pageItems = parsed.items;
              pageHasNext = parsed.hasNext;
              carryYear = parsed.lastYear;
              isLivePage = false;
            } catch (err) {
              if (err.name === 'AbortError') break;
              stoppedEarlyReason = `翻到第 ${nextPageNo} 页失败（${err?.message || '请求错误'}）`;
              break;
            }
          }
        } catch (err) {
          if (err.name !== 'AbortError') {
            stoppedEarlyReason = err?.message || '加载失败';
          }
        } finally {
          if (sessionMutated) {
            await restoreSessionState(false);
          }
        }

        const skipTag = skipUploaded > 0 ? `，已入库跳过 ${skipUploaded}` : '';
        if (stoppedEarlyReason) {
          statusText.className = 'bochk-dl-status is-error';
          statusText.textContent = `${stoppedEarlyReason}（已保存 ${doneCount} 份${skipTag}）`;
        } else if (signal.aborted) {
          statusText.className = 'bochk-dl-status';
          statusText.textContent = `已停止（已保存 ${doneCount} 份${skipTag}）`;
        } else if (failCount > 0) {
          statusText.className = 'bochk-dl-status is-error';
          statusText.textContent = `共 ${pagesDone} 页：完成 ${doneCount} 份，失败 ${failCount}${skipTag}`;
        } else if (doneCount === 0 && skipUploaded > 0) {
          statusText.className = 'bochk-dl-status is-done';
          statusText.textContent = `无需下载（${skipUploaded} 份均已入库）`;
        } else {
          statusText.className = 'bochk-dl-status is-done';
          statusText.textContent = `全部完成 ${doneCount} 份（${pagesDone} 页${skipTag}）`;
        }
      });
    });

    btnLatest.addEventListener('click', () => {
      runTask('latest', async (signal) => {
        let sessionMutated = false;
        try {
          if (currentPageNo === 1) {
            const latest = items[0];
            latest.failed = false;
            setRowStatus(latest, 'loading', '下载中…');
            statusText.textContent = `下载最新 ${latest.period}…`;
            const buffer = await fetchStatementPdf(baseFormEntries, latest.index, signal);
            const stInfo = await deliverPdf(buffer, latest.filename);
            setRowStatus(latest, stInfo.state, stInfo.text, stInfo.title);
            statusText.className = 'bochk-dl-status is-done';
            statusText.textContent = `已保存最新 ${latest.period}`;
          } else {
            sessionMutated = true;
            statusText.textContent = '获取第 1 页最新结单…';
            const doc1 = await postFormDocument(
              ENDPOINT_SEARCH,
              baseFormEntries,
              { hid_str_isSearch: 'Y', hid_str_pageNo: '1' },
              signal
            );
            const p1 = parseSearchDocument(doc1, '');
            if (p1.items.length === 0) throw new Error('未找到结单');
            const latest = p1.items[0];
            const filename = createFilenameAllocator()(prefix, latest.period);
            statusText.textContent = `下载最新 ${latest.period}…`;
            const buffer = await fetchStatementPdf(p1.entries, latest.index, signal);
            await deliverPdf(buffer, filename);
            statusText.className = 'bochk-dl-status is-done';
            statusText.textContent = `已保存最新 ${latest.period}`;
          }
        } catch (err) {
          if (err.name === 'AbortError') {
            if (currentPageNo === 1) setRowStatus(items[0], '', '');
            statusText.textContent = '已停止';
          } else {
            const reason = err?.message || '下载失败';
            if (currentPageNo === 1) {
              items[0].failed = true;
              setRowStatus(items[0], 'err', `失败：${reason}`, reason);
            }
            statusText.className = 'bochk-dl-status is-error';
            statusText.textContent = `下载最新失败：${reason}`;
          }
        } finally {
          if (sessionMutated) {
            await restoreSessionState(false);
          }
        }
      });
    });

    btnCategoryLatest.addEventListener('click', () => {
      if (accountOptions.length < 2) return;

      runTask('categoryLatest', async (signal) => {
        const nextFilename = createFilenameAllocator();
        let doneCount = 0;
        let skipCount = 0;
        let skipUploaded = 0;
        let failCount = 0;
        let consecutiveErrors = 0;
        let stoppedEarlyReason = '';
        let sessionMutated = false;

        const orderedAccounts = [...accountOptions];
        if (currentPageNo === 1 && currentAccountValue) {
          const idx = orderedAccounts.findIndex((a) => a.value === currentAccountValue);
          if (idx > 0) {
            const [cur] = orderedAccounts.splice(idx, 1);
            orderedAccounts.unshift(cur);
          }
        }

        try {
          for (let i = 0; i < orderedAccounts.length; i++) {
            if (signal.aborted) break;
            const acc = orderedAccounts[i];
            const shortLabel = acc.label.length > 24 ? `${acc.label.slice(0, 24)}…` : acc.label;
            statusText.textContent = `本类最新 ${i + 1}/${orderedAccounts.length} · ${shortLabel}`;

            try {
              if (!sessionMutated && currentPageNo === 1 && acc.value === currentAccountValue) {
                const latest = items[0];
                if (uploadedIndex && isUploadedInIndex(uploadedIndex, acc.label, latest.period)) {
                  skipUploaded++;
                  setRowStatus(latest, 'uploaded', '已入库', '账单站中已存在');
                  continue;
                }
                const filename = nextFilename(acc.label, latest.period);
                setRowStatus(latest, 'loading', '下载中…');
                const buffer = await fetchStatementPdf(baseFormEntries, latest.index, signal);
                const stInfo = await deliverPdf(buffer, filename);
                setRowStatus(latest, stInfo.state, stInfo.text, stInfo.title);
                doneCount++;
                consecutiveErrors = 0;
              } else {
                sessionMutated = true;
                let searchEntries = baseFormEntries;
                if (needsEnquiryReload) {
                  const preDoc = await postFormDocument(
                    ENDPOINT_ENQUIRY,
                    baseFormEntries,
                    {
                      sel_str_stmtAccType: acc.value,
                      hid_str_isSearch: '',
                      hid_str_changeFlag: '',
                    },
                    signal
                  );
                  const preForm = preDoc.forms?.['form_enquiry'] || preDoc.querySelector('form[name="form_enquiry"]');
                  if (preForm) {
                    const existVal = preForm.querySelector('input[name="hid_str_accStmtExist"]')?.value;
                    const regVal = preForm.querySelector('input[name="hid_str_accNumReg"]')?.value;
                    if (existVal === 'N' && regVal === 'N') {
                      skipCount++;
                      continue;
                    }
                    searchEntries = serializeFormEntries(preForm);
                  }
                }

                const searchDoc = await postFormDocument(
                  ENDPOINT_SEARCH,
                  searchEntries,
                  {
                    sel_str_stmtAccType: acc.value,
                    hid_str_isSearch: 'Y',
                    hid_str_pageNo: '1',
                  },
                  signal
                );
                const parsed = parseSearchDocument(searchDoc, '');
                if (parsed.items.length === 0) {
                  skipCount++;
                  continue;
                }

                const latest = parsed.items[0];
                if (uploadedIndex && isUploadedInIndex(uploadedIndex, acc.label, latest.period)) {
                  skipUploaded++;
                  continue;
                }
                const filename = nextFilename(acc.label, latest.period);
                const buffer = await fetchStatementPdf(parsed.entries, latest.index, signal);
                await deliverPdf(buffer, filename);
                doneCount++;
                consecutiveErrors = 0;
              }
            } catch (err) {
              if (err.name === 'AbortError') break;
              failCount++;
              consecutiveErrors++;
              const reason = err?.message || '下载失败';
              if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
                stoppedEarlyReason = `连续失败 ${consecutiveErrors} 次（${reason}），已暂停`;
                break;
              }
            }

            if (i < orderedAccounts.length - 1 && !signal.aborted) {
              try {
                await sleep(DOWNLOAD_DELAY_MS, signal);
              } catch (err) {
                if (err.name === 'AbortError') break;
              }
            }
          }
        } finally {
          if (sessionMutated) {
            await restoreSessionState(true);
          }
        }

        const extra = [
          skipUploaded > 0 ? `已入库跳过 ${skipUploaded}` : '',
          skipCount > 0 ? `无结单跳过 ${skipCount}` : '',
        ].filter(Boolean).join('，');
        const extraSuffix = extra ? `（${extra}）` : '';

        if (stoppedEarlyReason) {
          statusText.className = 'bochk-dl-status is-error';
          statusText.textContent = `${stoppedEarlyReason}（已保存 ${doneCount}）`;
        } else if (signal.aborted) {
          statusText.className = 'bochk-dl-status';
          statusText.textContent = `已停止（已保存 ${doneCount}/${orderedAccounts.length}）`;
        } else if (failCount > 0) {
          statusText.className = 'bochk-dl-status is-error';
          statusText.textContent = `本类最新完成 ${doneCount}/${orderedAccounts.length}，失败 ${failCount}${extraSuffix}`;
        } else if (doneCount === 0 && skipUploaded > 0) {
          statusText.className = 'bochk-dl-status is-done';
          statusText.textContent = `无需下载（${skipUploaded} 张卡最新均已入库）`;
        } else {
          statusText.className = 'bochk-dl-status is-done';
          statusText.textContent = `本类最新完成 ${doneCount}/${orderedAccounts.length}${extraSuffix}`;
        }
      });
    });

    btnAllCardsMissing.addEventListener('click', () => {
      if (accountOptions.length < 2) return;

      runTask('allCardsMissing', async (signal) => {
        const siteUrl = normalizeCardsSiteUrl(gmGet(GM_CARDS_SITE_URL, ''));
        if (!siteUrl) {
          statusText.className = 'bochk-dl-status is-error';
          statusText.textContent = '请先点「关联账单站」配置地址，再下载全部卡未上传';
          return;
        }

        statusText.textContent = '同步账单站状态…';
        const syncRes = await syncCardsSite();
        if (!syncRes?.ok || !uploadedIndex) {
          statusText.className = 'bochk-dl-status is-error';
          statusText.textContent = syncRes?.authRequired
            ? '账单站未登录，请先点「账单站未登录」完成登录'
            : `无法读取账单站（${syncRes?.reason || '连接失败'}）`;
          return;
        }

        const cardAccounts = accountOptions.filter((opt) => isCreditCardOption(opt, uploadedIndex));
        const targetAccounts = cardAccounts.length > 0
          ? cardAccounts
          : accountOptions.filter((opt) => isStatementCategoryEligible(opt.label));

        if (targetAccounts.length === 0) {
          statusText.className = 'bochk-dl-status is-error';
          statusText.textContent = '当前分类未找到可扫描的信用卡结单';
          return;
        }

        const ordered = [...targetAccounts];
        if (currentPageNo === 1 && currentAccountValue) {
          const idx = ordered.findIndex((a) => a.value === currentAccountValue);
          if (idx > 0) {
            const [cur] = ordered.splice(idx, 1);
            ordered.unshift(cur);
          }
        }

        const nextFilename = createFilenameAllocator();
        let doneCount = 0;
        let skipUploaded = 0;
        let skipEmpty = 0;
        let failCount = 0;
        let consecutiveErrors = 0;
        let stoppedEarlyReason = '';
        let sessionMutated = false;

        try {
          for (let ci = 0; ci < ordered.length; ci++) {
            if (signal.aborted || stoppedEarlyReason) break;
            const acc = ordered[ci];
            const digits = extractLast4Digits(acc.label);
            const shortCard = digits
              ? `*${digits}`
              : (acc.label.length > 18 ? `${acc.label.slice(0, 18)}…` : acc.label);

            let pageNo = 1;
            let pageEntries = baseFormEntries;
            let pageItems = null;
            let pageHasNext = false;
            let carryYear = '';
            let isLivePage = false;

            if (!sessionMutated && currentPageNo === 1 && acc.value === currentAccountValue) {
              pageItems = items;
              pageHasNext = hasNext;
              carryYear = currentLastYear;
              isLivePage = true;
            } else {
              sessionMutated = true;
              statusText.textContent = `卡 ${ci + 1}/${ordered.length} (${shortCard}) · 读取第 1 页…`;
              let searchEntries = baseFormEntries;
              if (needsEnquiryReload) {
                const preDoc = await postFormDocument(
                  ENDPOINT_ENQUIRY,
                  baseFormEntries,
                  {
                    sel_str_stmtAccType: acc.value,
                    hid_str_isSearch: '',
                    hid_str_changeFlag: '',
                  },
                  signal
                );
                const preForm = preDoc.forms?.['form_enquiry'] || preDoc.querySelector('form[name="form_enquiry"]');
                if (preForm) {
                  const existVal = preForm.querySelector('input[name="hid_str_accStmtExist"]')?.value;
                  const regVal = preForm.querySelector('input[name="hid_str_accNumReg"]')?.value;
                  if (existVal === 'N' && regVal === 'N') {
                    skipEmpty++;
                    continue;
                  }
                  searchEntries = serializeFormEntries(preForm);
                }
              }

              const searchDoc = await postFormDocument(
                ENDPOINT_SEARCH,
                searchEntries,
                {
                  sel_str_stmtAccType: acc.value,
                  hid_str_isSearch: 'Y',
                  hid_str_pageNo: '1',
                },
                signal
              );
              const p1 = parseSearchDocument(searchDoc, '');
              if (p1.items.length === 0) {
                skipEmpty++;
                continue;
              }
              pageEntries = p1.entries;
              pageItems = p1.items;
              pageHasNext = p1.hasNext;
              carryYear = p1.lastYear;
            }

            while (pageItems && pageItems.length > 0 && pageNo <= MAX_PAGES && !signal.aborted && !stoppedEarlyReason) {
              for (let i = 0; i < pageItems.length; i++) {
                if (signal.aborted || stoppedEarlyReason) break;
                const item = pageItems[i];
                const filename = nextFilename(acc.label, item.period);

                if (isUploadedInIndex(uploadedIndex, acc.label, item.period)) {
                  skipUploaded++;
                  if (isLivePage) {
                    item.uploaded = true;
                    item.checkbox.checked = false;
                    setRowStatus(item, 'uploaded', '已入库', '账单站中已存在');
                  }
                  continue;
                }

                if (isLivePage) {
                  item.failed = false;
                  setRowStatus(item, 'loading', '下载中…');
                }
                statusText.textContent = `卡 ${ci + 1}/${ordered.length} (${shortCard}) · 第 ${pageNo} 页 · ${item.period}`;

                try {
                  const buffer = await fetchStatementPdf(pageEntries, item.index, signal);
                  const stInfo = await deliverPdf(buffer, filename);
                  doneCount++;
                  consecutiveErrors = 0;
                  if (isLivePage) {
                    item.checkbox.checked = false;
                    setRowStatus(item, stInfo.state, stInfo.text, stInfo.title);
                  }
                } catch (err) {
                  if (err.name === 'AbortError') {
                    if (isLivePage) setRowStatus(item, '', '');
                    break;
                  }
                  failCount++;
                  consecutiveErrors++;
                  const reason = err?.message || '下载失败';
                  if (isLivePage) {
                    item.failed = true;
                    setRowStatus(item, 'err', `失败：${reason}`, reason);
                  }
                  if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
                    stoppedEarlyReason = `连续失败 ${consecutiveErrors} 次（${reason}），已暂停`;
                    break;
                  }
                }

                if (!signal.aborted) {
                  try {
                    await sleep(DOWNLOAD_DELAY_MS, signal);
                  } catch (err) {
                    if (err.name === 'AbortError') break;
                  }
                }
              }

              if (signal.aborted || stoppedEarlyReason || !pageHasNext) break;

              const nextPageNo = pageNo + 1;
              sessionMutated = true;
              statusText.textContent = `卡 ${ci + 1}/${ordered.length} (${shortCard}) · 第 ${nextPageNo} 页…`;
              try {
                await sleep(350, signal);
                const nextDoc = await postFormDocument(
                  ENDPOINT_SEARCH,
                  pageEntries,
                  {
                    sel_str_stmtAccType: acc.value,
                    hid_str_isSearch: 'Y',
                    hid_str_pageNo: String(nextPageNo),
                  },
                  signal
                );
                const parsed = parseSearchDocument(nextDoc, carryYear);
                if (parsed.items.length === 0 || parsed.pageNo === pageNo) break;
                pageNo = nextPageNo;
                pageEntries = parsed.entries;
                pageItems = parsed.items;
                pageHasNext = parsed.hasNext;
                carryYear = parsed.lastYear;
                isLivePage = false;
              } catch (err) {
                if (err.name === 'AbortError') break;
                break;
              }
            }

            if (ci < ordered.length - 1 && !signal.aborted) {
              try {
                await sleep(350, signal);
              } catch (err) {
                if (err.name === 'AbortError') break;
              }
            }
          }
        } catch (err) {
          if (err.name !== 'AbortError') {
            stoppedEarlyReason = err?.message || '全卡扫描失败';
          }
        } finally {
          if (sessionMutated) {
            await restoreSessionState(true);
          }
        }

        const extra = [
          skipUploaded > 0 ? `已入库跳过 ${skipUploaded}` : '',
          skipEmpty > 0 ? `无结单 ${skipEmpty}` : '',
        ].filter(Boolean).join('，');
        const extraSuffix = extra ? `（${extra}）` : '';

        if (stoppedEarlyReason) {
          statusText.className = 'bochk-dl-status is-error';
          statusText.textContent = `${stoppedEarlyReason}（已保存 ${doneCount} 份${extraSuffix}）`;
        } else if (signal.aborted) {
          statusText.className = 'bochk-dl-status';
          statusText.textContent = `已停止（已保存 ${doneCount} 份${extraSuffix}）`;
        } else if (failCount > 0) {
          statusText.className = 'bochk-dl-status is-error';
          statusText.textContent = `${ordered.length} 张卡：下载 ${doneCount} 份，失败 ${failCount}${extraSuffix}`;
        } else if (doneCount === 0 && skipUploaded > 0) {
          statusText.className = 'bochk-dl-status is-done';
          statusText.textContent = `无需下载（${ordered.length} 张卡共 ${skipUploaded} 份均已入库）`;
        } else {
          statusText.className = 'bochk-dl-status is-done';
          statusText.textContent = `全卡完成：${ordered.length} 张卡共下 ${doneCount} 份${extraSuffix}`;
        }
      });
    });

    updateCardsButton();
    syncUI();
    syncCardsSite();
  }

  init();
})();
