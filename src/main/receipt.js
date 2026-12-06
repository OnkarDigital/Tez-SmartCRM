const esc = (v) => String(v ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

function buildReceiptHtml(inv = {}, billing = {}, paper = '80mm', settings = {}, customer = null) {
  const p = String(paper || settings?.paper || billing?.print_format || '80mm').toLowerCase();
  const isA4 = p === 'a4';
  const width = p === '58mm' ? '54mm' : p === '80mm' ? '76mm' : '190mm';

  const bizName = billing?.business_name || settings?.business_name || 'Tez SmartCRM';
  const bizAddress = billing?.address || settings?.business_address || '';
  const bizPhone = billing?.phone || settings?.business_phone || '';
  const bizEmail = billing?.email || settings?.business_email || '';
  const bizGstin = billing?.gstin || settings?.gstin || '';

  const custName = customer?.name || inv.party_name || inv.party?.name || '';
  const custPhone = customer?.phone || customer?.mobile || inv.party_mobile || inv.party?.mobile || '';
  const custCompany = customer?.company || '';
  const custGstin = inv.customer_gstin || inv.party?.gstin || customer?.gstin || '';

  const upiId = settings?.upi_id || billing?.upi_id || '';
  const bankDetails = settings?.bank_details || billing?.bank_details || '';
  const terms = billing?.terms || settings?.terms || '';
  const notes = inv.notes || '';

  const lines = Array.isArray(inv.items) ? inv.items : [];
  const itemsHtml = lines.map((l) => {
    const qty = num(l.quantity);
    const rate = num(l.price);
    const lineTotal = l.total != null ? num(l.total) : qty * rate;
    const unit = l.unit_name ? ` ${esc(l.unit_name)}` : '';
    const hsn = l.hsn_sac ? `<div class="muted">HSN/SAC: ${esc(l.hsn_sac)}</div>` : '';
    const gst = num(l.gst_rate) > 0 ? `${num(l.gst_rate)}%` : '—';
    return `
      <tr>
        <td>${esc(l.item_name || l.name || '')}${isA4 ? hsn : ''}</td>
        ${isA4 ? `<td style="text-align:right">${gst}</td>` : ''}
        <td style="text-align:right">${qty}${unit}</td>
        <td style="text-align:right">${rate.toFixed(2)}</td>
        <td style="text-align:right">${lineTotal.toFixed(2)}</td>
      </tr>
    `;
  }).join('');

  const subtotal = inv.subtotal != null
    ? num(inv.subtotal)
    : lines.reduce((sum, l) => sum + (l.total != null ? num(l.total) : num(l.quantity) * num(l.price)), 0);
  const discount = num(inv.discount);
  const taxable = inv.taxable_amount != null ? num(inv.taxable_amount) : null;
  const cgst = num(inv.cgst);
  const sgst = num(inv.sgst);
  const igst = num(inv.igst);
  const roundOff = num(inv.round_off);
  const total = num(inv.grand_total ?? inv.total_amount ?? inv.total ?? subtotal);
  const paid = num(inv.paid_amount ?? inv.paid);
  const due = inv.due_amount != null ? num(inv.due_amount) : Math.max(0, total - paid);

  const isPurchase = inv.invoice_type === 'purchase';
  const docTitle = isPurchase ? 'Purchase Bill' : (bizGstin ? 'Tax Invoice' : 'Sale Invoice');

  const summaryRows = [];
  if (discount > 0 || cgst > 0 || sgst > 0 || igst > 0 || roundOff !== 0) {
    summaryRows.push(`<tr><td>Subtotal</td><td class="r">₹${subtotal.toFixed(2)}</td></tr>`);
  }
  if (discount > 0) {
    summaryRows.push(`<tr><td>Discount</td><td class="r">− ₹${discount.toFixed(2)}</td></tr>`);
    if (taxable != null) {
      summaryRows.push(`<tr><td>Taxable</td><td class="r">₹${taxable.toFixed(2)}</td></tr>`);
    }
  }
  if (cgst > 0) summaryRows.push(`<tr><td>CGST</td><td class="r">₹${cgst.toFixed(2)}</td></tr>`);
  if (sgst > 0) summaryRows.push(`<tr><td>SGST</td><td class="r">₹${sgst.toFixed(2)}</td></tr>`);
  if (igst > 0) summaryRows.push(`<tr><td>IGST</td><td class="r">₹${igst.toFixed(2)}</td></tr>`);
  if (roundOff !== 0) {
    const sign = roundOff > 0 ? '+' : '−';
    summaryRows.push(`<tr><td>Round off</td><td class="r">${sign} ₹${Math.abs(roundOff).toFixed(2)}</td></tr>`);
  }
  summaryRows.push(`<tr class="grand"><td>Total</td><td class="r">₹${total.toFixed(2)}</td></tr>`);
  summaryRows.push(`<tr><td>Paid</td><td class="r">₹${paid.toFixed(2)}</td></tr>`);
  summaryRows.push(`<tr><td><strong>Due</strong></td><td class="r"><strong>₹${due.toFixed(2)}</strong></td></tr>`);

  return `<!doctype html><html><head><meta charset="utf-8"><style>
    @page { margin: ${isA4 ? '12mm' : '2mm'}; }
    body { font-family: ${isA4 ? 'system-ui,sans-serif' : 'monospace'}; width:${width}; font-size:${p === '58mm' ? '11px' : '12px'}; margin:0; color:#111; line-height:1.4; }
    h2,p { margin:2px 0; text-align:center; }
    .muted { color:#555; font-size:0.9em; }
    .meta { margin:6px 0; padding:4px 0; border-top:1px dashed #999; border-bottom:1px dashed #999; font-size:0.95em; }
    table { width:100%; border-collapse:collapse; margin-top:6px; }
    th,td { padding:3px 2px; border-bottom:1px dashed #999; font-size:inherit; text-align:left; vertical-align:top; }
    .sum { margin-top:6px; }
    .sum td { border-bottom:none; padding:2px 0; }
    .sum .r { text-align:right; }
    .sum .grand td { border-top:1px solid #111; border-bottom:1px solid #111; padding:4px 0; font-weight:700; font-size:1.08em; }
    .foot { margin-top:8px; padding-top:6px; border-top:1px dashed #999; font-size:0.9em; white-space:pre-line; }
  </style></head><body>
    <h2>${esc(bizName)}</h2>
    ${bizAddress ? `<p class="muted">${esc(bizAddress)}</p>` : ''}
    ${(bizPhone || bizEmail) ? `<p class="muted">${[bizPhone ? `Ph: ${esc(bizPhone)}` : '', bizEmail ? esc(bizEmail) : ''].filter(Boolean).join(' · ')}</p>` : ''}
    ${bizGstin ? `<p><strong>GSTIN:</strong> ${esc(bizGstin)}</p>` : ''}
    <p><strong>${esc(docTitle)}</strong> #${esc(inv.invoice_number || '')} · ${esc(String(inv.invoice_date || '').slice(0, 10))}</p>
    ${inv.due_date ? `<p class="muted">Due Date: ${esc(String(inv.due_date).slice(0, 10))}</p>` : ''}
    ${(custName || custPhone || custGstin || inv.place_of_supply || inv.payment_method) ? `
      <div class="meta">
        ${custName ? `<div><strong>${isPurchase ? 'Supplier' : 'Bill To'}:</strong> ${esc(custName)}${custCompany ? ` (${esc(custCompany)})` : ''}</div>` : ''}
        ${custPhone ? `<div><strong>Mobile:</strong> ${esc(custPhone)}</div>` : ''}
        ${custGstin ? `<div><strong>Customer GSTIN:</strong> ${esc(custGstin)}</div>` : ''}
        ${inv.place_of_supply ? `<div><strong>Place of Supply:</strong> ${esc(inv.place_of_supply)}</div>` : ''}
        ${inv.payment_method ? `<div><strong>Payment:</strong> ${esc(inv.payment_method)}</div>` : ''}
      </div>
    ` : ''}
    <table>
      <thead><tr><th>Item</th>${isA4 ? '<th style="text-align:right">GST</th>' : ''}<th style="text-align:right">Qty</th><th style="text-align:right">Rate</th><th style="text-align:right">Amt</th></tr></thead>
      <tbody>${itemsHtml}</tbody>
    </table>
    <table class="sum"><tbody>${summaryRows.join('')}</tbody></table>
    ${(upiId || bankDetails) ? `
      <div class="foot">
        ${upiId ? `<div><strong>UPI ID:</strong> ${esc(upiId)}</div>` : ''}
        ${bankDetails ? `<div><strong>Bank Details:</strong> ${esc(bankDetails)}</div>` : ''}
      </div>
    ` : ''}
    ${notes ? `<div class="foot"><strong>Notes:</strong> ${esc(notes)}</div>` : ''}
    ${terms ? `<div class="foot"><strong>Terms:</strong> ${esc(terms)}</div>` : ''}
  </body></html>`;
}

function buildStatementHtml(customer = {}, entries = [], billing = {}) {
  let credit = 0;
  let debit = 0;
  const rows = (entries || []).map((e) => {
    const amt = Number(e.amount || 0);
    const isCredit = String(e.type || '').toLowerCase() === 'credit';
    if (isCredit) credit += amt;
    else debit += amt;
    const date = String(e.entry_date || e.created_at || '').slice(0, 10);
    const note = e.note || e.description || e.payment_mode || '';
    return `<tr>
      <td>${esc(date)}</td>
      <td>${isCredit ? 'Credit (You Got)' : 'Debit (You Gave)'}</td>
      <td>${esc(note)}</td>
      <td style="text-align:right">${isCredit ? `₹${amt.toFixed(2)}` : '-'}</td>
      <td style="text-align:right">${!isCredit ? `₹${amt.toFixed(2)}` : '-'}</td>
    </tr>`;
  }).join('');
  const net = credit - debit;

  return `<!doctype html><html><head><meta charset="utf-8"><style>
    @page { margin: 14mm; }
    body { font-family: system-ui, -apple-system, sans-serif; font-size: 12px; color: #111; margin: 0; }
    .hdr { border-bottom: 2px solid #222; padding-bottom: 8px; margin-bottom: 12px; display: flex; justify-content: space-between; align-items: flex-end; }
    .hdr h2 { margin: 0; font-size: 18px; }
    .meta { margin-bottom: 12px; font-size: 12px; line-height: 1.5; }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; }
    th, td { padding: 6px 4px; border-bottom: 1px solid #ddd; text-align: left; }
    th { background: #f5f5f5; font-weight: 600; }
    .sum { margin-top: 14px; text-align: right; font-size: 13px; line-height: 1.6; }
  </style></head><body>
    <div class="hdr">
      <div><h2>${esc(billing?.business_name || 'Tez SmartCRM')}</h2><div>Khata Customer Statement</div></div>
      <div>Printed: ${esc(new Date().toISOString().slice(0, 10))}</div>
    </div>
    <div class="meta">
      <div><strong>Customer:</strong> ${esc(customer.name || 'Customer')}</div>
      ${(customer.mobile || customer.phone) ? `<div><strong>Mobile:</strong> ${esc(customer.mobile || customer.phone)}</div>` : ''}
    </div>
    <table>
      <thead><tr><th>Date</th><th>Type</th><th>Note</th><th style="text-align:right">Credit</th><th style="text-align:right">Debit</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5" style="text-align:center;color:#666">No ledger entries</td></tr>'}</tbody>
    </table>
    <div class="sum">
      <div>Total Credit: ₹${credit.toFixed(2)} · Total Debit: ₹${debit.toFixed(2)}</div>
      <div><strong>Net Balance: ₹${Math.abs(net).toFixed(2)} (${net >= 0 ? 'Advance / Credit' : 'Due'})</strong></div>
    </div>
  </body></html>`;
}

module.exports = { buildReceiptHtml, buildStatementHtml };
