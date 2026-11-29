// ==UserScript==
// @name         中银香港电子结单批量下载
// @namespace    chase.bochk-estatement-downloader
// @version      0.1.0
// @description  在中银香港网上银行「查询结单/通知书」页面批量串行下载 PDF 结单，按结单类别与年月自动命名，无需逐个弹出预览窗。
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
  const DOWNLOAD_DELAY_MS = 1300;
  const REVOKE_DELAY_MS = 15000;
  const MAX_CONSECUTIVE_ERRORS = 2;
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

    // English month (+ optional day): "Oct", "October", "15 Oct", "Oct 15"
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
    const head = new Uint8Array(buffer, 0, 5);
    return (
      head[0] === 0x25 && // %
      head[1] === 0x50 && // P
      head[2] === 0x44 && // D
      head[3] === 0x46 && // F
      head[4] === 0x2d    // -
    );
  }

  function buildUniqueFilenames(items, prefix) {
    const safePrefix = sanitizeFilenamePart(prefix, 110) || 'BOCHK_eStatement';
    const counts = new Map();
    return items.map((item) => {
      const base = `${safePrefix}_${item.period}`;
      const count = (counts.get(base) || 0) + 1;
      counts.set(base, count);
      const name = count === 1 ? `${base}.pdf` : `${base}_${count}.pdf`;
      return name;
    });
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
      buildUniqueFilenames,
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
        gap: 8px;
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
      }
      #${BAR_ID} .bochk-dl-btn:hover:not(:disabled) {
        background: #841529;
        border-color: #841529;
      }
      #${BAR_ID} .bochk-dl-btn:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }
      #${BAR_ID} .bochk-dl-btn.is-stop {
        background: #555;
        border-color: #555;
      }
      #${BAR_ID} .bochk-dl-btn.is-stop:hover {
        background: #3d3d3d;
        border-color: #3d3d3d;
      }
      #${BAR_ID} .bochk-dl-link {
        appearance: none;
        border: 1px solid #ccc6c2;
        background: #fff;
        color: #333;
        font-size: 12px;
        padding: 3px 8px;
        border-radius: 3px;
        cursor: pointer;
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

  function getFilenamePrefix(form) {
    const stmtSelect = form.elements['sel_str_stmtAccType'];
    const typeSelect = form.elements['sel_str_type'];
    const stmtText = stmtSelect?.selectedOptions?.[0]?.text || '';
    const typeText = typeSelect?.selectedOptions?.[0]?.text || '';
    return cleanText(stmtText) || cleanText(typeText) || 'BOCHK_eStatement';
  }

  function collectItems(table) {
    const rows = [...table.querySelectorAll('tr')];
    const items = [];
    const yearGroups = new Map();
    let currentYear = '';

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

    return { items, yearGroups };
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

  async function fetchStatementPdf(baseFormEntries, index, signal) {
    const params = new URLSearchParams();
    for (const [k, v] of baseFormEntries) {
      params.append(k, String(v));
    }
    params.set('hid_str_index', index);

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
    if (!item.statusEl) return;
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

    const { items, yearGroups } = collectItems(table);
    if (items.length === 0) return;

    const baseFormEntries = [...new FormData(form).entries()];
    const prefix = getFilenamePrefix(form);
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
        // Leave enough gap between checkbox and <a> so unread list bullets (•) do not overlap.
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
        syncSelectionUI();
      });
    }

    // Build compact toolbar above the table.
    const bar = document.createElement('div');
    bar.id = BAR_ID;

    const btnDownload = document.createElement('button');
    btnDownload.type = 'button';
    btnDownload.className = 'bochk-dl-btn';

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

    bar.append(btnDownload, sep, btnAll, btnNone, btnRetry, statusText);
    table.before(bar);

    let running = false;
    let abortController = null;

    function getSelectedItems() {
      return items.filter((it) => it.checkbox.checked);
    }

    function syncSelectionUI() {
      const selectedCount = getSelectedItems().length;
      const failedCount = items.filter((it) => it.failed).length;

      for (const [year, group] of yearGroups) {
        const ycb = yearCheckboxes.get(year);
        if (!ycb) continue;
        const checkedInYear = group.items.filter((it) => it.checkbox.checked).length;
        ycb.checked = checkedInYear === group.items.length;
        ycb.indeterminate = checkedInYear > 0 && checkedInYear < group.items.length;
      }

      if (!running) {
        btnDownload.textContent = `批量下载 (${selectedCount})`;
        btnDownload.disabled = selectedCount === 0;
        btnDownload.classList.remove('is-stop');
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

    for (const it of items) {
      it.checkbox.addEventListener('change', syncSelectionUI);
    }

    btnAll.addEventListener('click', () => {
      items.forEach((it) => { it.checkbox.checked = true; });
      syncSelectionUI();
    });

    btnNone.addEventListener('click', () => {
      items.forEach((it) => { it.checkbox.checked = false; });
      syncSelectionUI();
    });

    btnRetry.addEventListener('click', () => {
      items.forEach((it) => { it.checkbox.checked = it.failed; });
      syncSelectionUI();
    });

    btnDownload.addEventListener('click', async () => {
      if (running) {
        abortController?.abort();
        return;
      }

      const queue = getSelectedItems();
      if (queue.length === 0) return;

      running = true;
      abortController = new AbortController();
      const { signal } = abortController;

      btnDownload.textContent = '停止';
      btnDownload.classList.add('is-stop');
      btnDownload.disabled = false;
      syncSelectionUI();

      let doneCount = 0;
      let failCount = 0;
      let consecutiveErrors = 0;
      let stoppedEarlyReason = '';

      statusText.className = 'bochk-dl-status';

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

      running = false;
      abortController = null;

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

      syncSelectionUI();
    });

    syncSelectionUI();
  }

  init();
})();
