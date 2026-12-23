/**
 * Read-only inventory for the DealsAholic Apps Script project.
 * Add as a separate file; run auditDealEmailIntake manually.
 * No label changes, marking read, outbound requests, or submission writes.
 */
function auditDealEmailIntake() {
  const zone = 'America/New_York';
  const day = Utilities.formatDate(new Date(), zone, 'yyyy/MM/dd');
  const next = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const tomorrow = Utilities.formatDate(next, zone, 'yyyy/MM/dd');
  const query = 'in:anywhere -in:spam -in:trash after:' + day + ' before:' + tomorrow;
  const seen = new Set();
  const products = new Set();
  const rows = [];
  let offset = 0;
  while (true) {
    const threads = GmailApp.search(query, offset, 50);
    for (const thread of threads) {
      for (const msg of thread.getMessages()) {
        if (Utilities.formatDate(msg.getDate(), zone, 'yyyy/MM/dd') !== day) continue;
        const id = msg.getId();
        if (seen.has(id) || msg.isDraft() || msg.isInTrash()) continue;
        seen.add(id);
        const text = msg.getPlainBody() || '';
        const html = msg.getBody() || '';
        const subject = msg.getSubject();
        const source = subject + '\n' + text + '\n' + html;
        const amazon = /(?:amazon\.com\/|amzn\.to\/|amzn\.com\/|a\.co\/)/i.test(source);
        const sheet = /docs\.google\.com\/spreadsheets\//i.test(source);
        const deal = /\b(deals?|off|code|discount|promo|offers?)\b/i.test(source);
        if (!deal || (!amazon && !sheet)) continue;
        const asins = new Set();
        const pattern = /(?:\/dp\/|\/gp\/product\/|\bASIN\s*[:：]\s*)([A-Z0-9]{10})\b/gi;
        let match;
        while ((match = pattern.exec(source)) !== null) asins.add(match[1].toUpperCase());
        asins.forEach(asin => products.add(asin));
        rows.push({ messageId: id, subject, receivedAt: msg.getDate().toISOString(),
          uniqueASINs: asins.size, textLength: text.length, htmlLength: html.length,
          legacyTruncated: text.length > 12000 || html.length > 43000,
          spreadsheetPresent: sheet,
          threadMarkedProcessed: thread.getLabels().some(l => l.getName() === 'deal-processed') });
      }
    }
    if (threads.length < 50) break;
    offset += threads.length;
  }
  const report = { day, candidateMessages: rows.length, uniqueASINs: products.size,
    truncatedCandidates: rows.filter(r => r.legacyTruncated).length,
    spreadsheetCandidates: rows.filter(r => r.spreadsheetPresent).length,
    rows };
  Logger.log(JSON.stringify(report));
  return report;
}
