const assert = require('node:assert/strict');
const test = require('node:test');
const {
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
  isCreditCardOption,
  isUploadedInIndex,
} = require('./bochk-estatement-downloader.user.js');

test('extractPopupIndex parses standard BOCHK onclick handlers', () => {
  assert.equal(extractPopupIndex("javascript:popupPdf('0');chengDiv(this);return false;"), '0');
  assert.equal(extractPopupIndex('popupPdf("19")'), '19');
  assert.equal(extractPopupIndex('popupPdf(7)'), '7');
  assert.equal(extractPopupIndex('otherFn(1)'), null);
});

test('extractYearHeader recognizes Chinese and English year headers', () => {
  assert.equal(extractYearHeader('2026年'), '2026');
  assert.equal(extractYearHeader(' 2025 年 '), '2025');
  assert.equal(extractYearHeader('2024'), '2024');
  assert.equal(extractYearHeader('10 月'), null);
});

test('parsePeriodLabel handles monthly statements and advices across locales', () => {
  assert.equal(parsePeriodLabel('10 月', '2026'), '2026-10');
  assert.equal(parsePeriodLabel('• 02 月', '2026'), '2026-02');
  assert.equal(parsePeriodLabel('9月', '2025'), '2025-09');
  assert.equal(parsePeriodLabel('Oct', '2026'), '2026-10');
  assert.equal(parsePeriodLabel('September', '2025'), '2025-09');
  assert.equal(parsePeriodLabel('15/10/2026', '2026'), '2026-10-15');
  assert.equal(parsePeriodLabel('15/10/2026 轉賬通知書', '2026'), '2026-10-15_轉賬通知書');
  assert.equal(parsePeriodLabel('2026/10/03', '2026'), '2026-10-03');
  assert.equal(parsePeriodLabel('10月5日', '2026'), '2026-10-05');
});

test('buildUniqueFilenames normalizes NBSP, unsafe chars, and duplicate labels', () => {
  const names = buildUniqueFilenames(
    [
      { period: '2026-10' },
      { period: '2026-10' },
      { period: '2026-09' },
    ],
    'World Mastercard\u00a0月結單\u00a01234/5678'
  );
  assert.deepEqual(names, [
    'World Mastercard 月結單 1234-5678_2026-10.pdf',
    'World Mastercard 月結單 1234-5678_2026-10_2.pdf',
    'World Mastercard 月結單 1234-5678_2026-09.pdf',
  ]);
});

test('createFilenameAllocator deduplicates across multiple pages and accounts', () => {
  const next = createFilenameAllocator();
  assert.equal(next('綜合月結單', '2025-03'), '綜合月結單_2025-03.pdf');
  assert.equal(next('綜合月結單', '2025-03'), '綜合月結單_2025-03_2.pdf');
  assert.equal(next('信用卡 A', '2026-10'), '信用卡 A_2026-10.pdf');
  assert.equal(next('信用卡 B', '2026-10'), '信用卡 B_2026-10.pdf');
});

test('filterAccountOptions skips empty, placeholder, disabled, and duplicate options', () => {
  const opts = filterAccountOptions([
    { value: '', text: '請選擇' },
    { value: '0', text: 'Please Select' },
    { value: 'card1', text: 'World Mastercard\u00a0月結單\u00a00001' },
    { value: 'card1', text: 'Duplicate' },
    { value: 'card2', text: 'Chill Card 月結單 0002' },
    { value: 'card3', text: 'Disabled Card', disabled: true },
  ]);
  assert.deepEqual(opts, [
    { value: 'card1', label: 'World Mastercard 月結單 0001' },
    { value: 'card2', label: 'Chill Card 月結單 0002' },
  ]);
});

test('isPdfBuffer verifies %PDF- magic header and rejects HTML', () => {
  const pdfBuf = Uint8Array.from(Buffer.from('%PDF-1.4\n...')).buffer;
  const htmlBuf = Uint8Array.from(Buffer.from('<html><body>Session Timeout</body></html>')).buffer;
  assert.equal(isPdfBuffer(pdfBuf), true);
  assert.equal(isPdfBuffer(htmlBuf), false);
  assert.equal(isPdfBuffer(new ArrayBuffer(2)), false);
});

test('cleanText and sanitizeFilenamePart strip bullets and illegal characters', () => {
  assert.equal(cleanText('•  01 月 '), '01 月');
  assert.equal(sanitizeFilenamePart('A:B/C*D?'), 'A-B-C-D');
});

test('cards site uploaded index matches BOCHK card last-4 + YYYY-MM and skips tombstones/advices', () => {
  assert.equal(extractLast4Digits('World Mastercard 月結單 1234-5678-9012-4321'), '4321');
  assert.equal(normalizeCardsSiteUrl('cards.example.com/'), 'https://cards.example.com');
  assert.equal(normalizeCardsSiteUrl(''), '');

  const idx = buildUploadedIndex({
    s1: { digits: '4321', statementDate: '2026-10-15' },
    s2: { digits: '4321', statementDate: '2026-09-15', x: 1 },
  });
  assert.equal(idx.digitsSet.has('4321'), true);
  assert.equal(isUploadedInIndex(idx, 'World Mastercard 月結單 1234-5678-9012-4321', '2026-10'), true);
  assert.equal(isUploadedInIndex(idx, 'World Mastercard 月結單 1234-5678-9012-4321', '2026-09'), false);
  assert.equal(isUploadedInIndex(idx, '信用卡通知書 1234-5678-9012-4321', '2026-10'), false);
});

test('isCreditCardOption selects BOCHK credit card entries and excludes consolidated/advices', () => {
  const idx = buildUploadedIndex({ s1: { digits: '4321', statementDate: '2026-10-15' } });
  assert.equal(isCreditCardOption({ label: '綜合月結單 012-888-0-000000-0' }, idx), false);
  assert.equal(isCreditCardOption({ label: '信用卡通知書 1234-5678-9012-4321' }, idx), false);
  assert.equal(isCreditCardOption({ label: 'World Mastercard 月結單 1234-5678-9012-4321' }, idx), true);
  assert.equal(isCreditCardOption({ label: 'Chill Card 月結單 5678-xxxx-xxxx-9999' }, idx), true);
});
