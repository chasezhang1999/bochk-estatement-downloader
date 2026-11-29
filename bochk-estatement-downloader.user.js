// ==UserScript==
// @name         中银香港电子结单批量下载
// @namespace    chase.bochk-estatement-downloader
// @version      0.2.0
// @description  在中银香港网上银行「查询结单/通知书」页面批量串行下载 PDF 结单，支持跨页全量下载、一键下载最新月结单与本分类全部账户最新月结单，并按结单类别与年月自动命名。
// @license      MIT
// @match        https://its.bochk.com/eav.*
// @run-at       document-idle
// @grant        none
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

    // YYYY/MM/DD or YYYY-MM-DD (optional trailing text)
    let m = label.match(/^(20\d{2})[\/.\-](\d{1,2})[\/.\-](\d{1,2})(.*)$/);
    if (m) {
      const date = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
      const rest = sanitizeFilenamePart(m[4], 60);
      return rest ? `${date}_${rest}` : date;
    }

    // DD/MM/YYYY or DD-MM-YYYY (HK style, optional trailing text)
    m = label.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](20\d{2})(.*)$/);
    if (m) {
      const date = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
      const rest = sanitizeFilenamePart(m[4], 60);
      return rest ? `${date}_${rest}` : date;
    }

    // Chinese month + day: "10月15日" / "10 月 15 號"
    m = label.match(/^(\d{1,2})\s*月\s*(\d{1,2})\s*[日號号](.*)$/);
    if (m && currentYear) {
      const date = `${currentYear}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
      const rest = sanitizeFilenamePart(m[3], 60);
      return rest ? `${date}_${rest}` : date;
    }

    // Chinese month: "10 月" / "09月"
    m = label.match(/^(\d{1,2})\s*月(.*)$/);
    if (m && currentYear) {
      const ym = `${currentYear}-${m[1].padStart(2, '0')}`;
      const rest = sanitizeFilenamePart(m[2], 60);
      return rest ? `${ym}_${rest}` : ym;
    }

    // English month (+ optional day): "Oct", "October", "Oct 15"
    m = label.match(/^([A-Za-z]{3,9})(?:\s+(\d{1,2}))?(.*)$/);
    if (m && currentYear) {
      const mm = EN_MONTHS[m[1].toLowerCase()];
      if (mm) {
        const base = m[2] ? `${currentYear}-${mm}-${m[2].padStart(2, '0')}` : `${currentYear}-${mm}`;
        const rest = sanitizeFilenamePart(m[3], 60);
        return rest ? `${base}_${rest}` : base;
      }
    }

    // English day + month: "15 Oct"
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
    const head = new Uint8Array(buffer, 0, 5);
    return (
      head[0] === 0x25 && // %
      head[1] === 0x50 && // P
      head[2] === 0x44 && // D
      head[3] === 0x46 && // F
      head[4] === 0x2d    // -
    );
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
    };
    return;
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
      #${BAR_ID} .bochk-dl-sep {
        width: 1px;
        height: 14px;
        background: #d9d5d2;
      }
      #${BAR_ID} .bochk-dl-status {
        margin-left: auto;
        color: #555;
        font-variant-numeric: tabular-nums;
      }
      #${BAR_ID} .bochk-dl-status.is-error {
        color: #b42318;
      }
      #${BAR_ID} .bochk-dl-status.is-done {
        color: #157347;
      }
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
      .bochk-dl-tag.is-err { color: #b42318; }
    `;
    document.head.appendChild(style);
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
    const res = await fetch(url, {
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

    const res = await fetch(ENDPOINT_PDF, {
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
    const form = document.forms['form_enquiry'];
    if (!form) return;

    const firstLink = document.querySelector('a[onclick*="popupPdf"]');
    if (!firstLink) return;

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

    // Inject checkboxes and status badges into statement rows.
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

    // Inject per-year toggle checkboxes into year header rows.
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

    // Build compact toolbar above the table.
    const bar = document.createElement('div');
    bar.id = BAR_ID;

    const btnSelected = document.createElement('button');
    btnSelected.type = 'button';
    btnSelected.className = 'bochk-dl-btn';

    const btnAllPages = document.createElement('button');
    btnAllPages.type = 'button';
    btnAllPages.className = 'bochk-dl-link';
    btnAllPages.textContent = '下载全部页';
    btnAllPages.title = '自动跨页下载当前账户全部结单';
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
    btnCategoryLatest.title = '依次下载当前分类下所有账户/卡片各自最新 1 份结单';
    if (accountOptions.length < 2) btnCategoryLatest.style.display = 'none';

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

    const statusText = document.createElement('span');
    statusText.className = 'bochk-dl-status';

    bar.append(
      btnSelected,
      btnAllPages,
      btnLatest,
      btnCategoryLatest,
      sep,
      btnAll,
      btnNone,
      btnRetry,
      statusText
    );
    table.before(bar);

    let activeTask = null; // 'selected' | 'allPages' | 'latest' | 'categoryLatest' | null
    let abortController = null;

    const actionButtons = [
      { key: 'selected', el: btnSelected },
      { key: 'allPages', el: btnAllPages },
      { key: 'latest', el: btnLatest },
      { key: 'categoryLatest', el: btnCategoryLatest },
    ];

    function getSelectedItems() {
      return items.filter((it) => it.checkbox.checked);
    }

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
      } catch (_) {
        // Best-effort restore; ignore network error during cleanup.
      }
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
      statusText.className = 'bochk-dl-status';
      syncUI();

      try {
        await executor(signal);
      } finally {
        activeTask = null;
        abortController = null;
        syncUI();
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

    // 1) Batch download checked items on current page.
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
            triggerBlobDownload(buffer, item.filename);
            doneCount++;
            consecutiveErrors = 0;
            item.checkbox.checked = false;
            setRowStatus(item, 'ok', '已保存', item.filename);
          } catch (err) {
            if (err.name === 'AbortError') {
              setRowStatus(item, '', '');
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

    // 2) Cross-page batch download for current account (Page 1 -> last page).
    btnAllPages.addEventListener('click', () => {
      runTask('allPages', async (signal) => {
        const nextFilename = createFilenameAllocator();
        let doneCount = 0;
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
              if (isLivePage) {
                item.failed = false;
                setRowStatus(item, 'loading', '下载中…');
              }
              statusText.textContent = `第 ${pageNo} 页 · ${i + 1}/${pageItems.length} · ${item.period}`;

              try {
                const buffer = await fetchStatementPdf(pageEntries, item.index, signal);
                triggerBlobDownload(buffer, filename);
                doneCount++;
                consecutiveErrors = 0;
                if (isLivePage) {
                  item.checkbox.checked = false;
                  setRowStatus(item, 'ok', '已保存', filename);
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

        if (stoppedEarlyReason) {
          statusText.className = 'bochk-dl-status is-error';
          statusText.textContent = `${stoppedEarlyReason}（已保存 ${doneCount} 份）`;
        } else if (signal.aborted) {
          statusText.className = 'bochk-dl-status';
          statusText.textContent = `已停止（已保存 ${doneCount} 份）`;
        } else if (failCount > 0) {
          statusText.className = 'bochk-dl-status is-error';
          statusText.textContent = `共 ${pagesDone} 页：完成 ${doneCount} 份，失败 ${failCount}`;
        } else {
          statusText.className = 'bochk-dl-status is-done';
          statusText.textContent = `全部完成 ${doneCount} 份（${pagesDone} 页）`;
        }
      });
    });

    // 3) Feature A: Download only the latest statement of current account.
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
            triggerBlobDownload(buffer, latest.filename);
            setRowStatus(latest, 'ok', '已保存', latest.filename);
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
            if (p1.items.length === 0) {
              throw new Error('未找到结单');
            }
            const latest = p1.items[0];
            const filename = createFilenameAllocator()(prefix, latest.period);
            statusText.textContent = `下载最新 ${latest.period}…`;
            const buffer = await fetchStatementPdf(p1.entries, latest.index, signal);
            triggerBlobDownload(buffer, filename);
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

    // 4) Feature B: Download the latest statement for every account/card in current category.
    btnCategoryLatest.addEventListener('click', () => {
      if (accountOptions.length < 2) return;

      runTask('categoryLatest', async (signal) => {
        const nextFilename = createFilenameAllocator();
        let doneCount = 0;
        let skipCount = 0;
        let failCount = 0;
        let consecutiveErrors = 0;
        let stoppedEarlyReason = '';
        let sessionMutated = false;

        // Order currently displayed account first when on Page 1 to save 1 search round-trip.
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
                const filename = nextFilename(acc.label, latest.period);
                setRowStatus(latest, 'loading', '下载中…');
                const buffer = await fetchStatementPdf(baseFormEntries, latest.index, signal);
                triggerBlobDownload(buffer, filename);
                setRowStatus(latest, 'ok', '已保存', filename);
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
                const filename = nextFilename(acc.label, latest.period);
                const buffer = await fetchStatementPdf(parsed.entries, latest.index, signal);
                triggerBlobDownload(buffer, filename);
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

        const skipSuffix = skipCount > 0 ? `，无结单跳过 ${skipCount}` : '';
        if (stoppedEarlyReason) {
          statusText.className = 'bochk-dl-status is-error';
          statusText.textContent = `${stoppedEarlyReason}（已保存 ${doneCount}）`;
        } else if (signal.aborted) {
          statusText.className = 'bochk-dl-status';
          statusText.textContent = `已停止（已保存 ${doneCount}/${orderedAccounts.length}）`;
        } else if (failCount > 0) {
          statusText.className = 'bochk-dl-status is-error';
          statusText.textContent = `本类最新完成 ${doneCount}/${orderedAccounts.length}，失败 ${failCount}${skipSuffix}`;
        } else {
          statusText.className = 'bochk-dl-status is-done';
          statusText.textContent = `本类最新完成 ${doneCount}/${orderedAccounts.length}${skipSuffix}`;
        }
      });
    });

    syncUI();
  }

  init();
})();
