// services/equipment/eqStatements.js — D2 machine statement, D3 vendor statement, D4 payroll summary (PDF) + Excel.
const ExcelJS = require('exceljs');
const P = require('../pdfKit');
const settings = require('../settings');
const { businessNow } = require('../../utils/businessDate');
const F = require('./eqDocFigures');

const { COLORS, fmt } = P;
const LINE_LABEL = {
  Work: 'Regular work', Overtime: 'Overtime', Standby: 'Standby (billable part)', Breakdown: 'Breakdown (billable part)',
  MinimumTopUp: 'Minimum guarantee top-up', MonthlyBase: 'Monthly base (regular)', AbsenceDeduction: 'Absence deduction',
  BreakdownDeduction: 'Breakdown deduction', Operator: 'Operator (not included in rate)', Fuel: 'Fuel issued by us', Adjustment: 'Adjustment',
  FuelPriceDifference: 'Fuel price difference (compensation)', HoursShortfall: 'Hours below the monthly hours due', SecondShift: 'Second shift the same day',
  DeliveryNote: 'Delivery note (DNR)', ExtraHoursOffset: 'Extra hours covering missing hours',
};

/**
 * What the office leaves out of a statement / invoice PDF for the vendor (12 Oct 2026). The money lines and the totals
 * always stay (they must add up); only explanations and internal details can be hidden.
 *   days      daily attendance table          monthly   monthly hours calculation (with the day-by-day list)
 *   notes     notes under each money line     reasons   reasons of additions / deductions (the type stays)
 *   sites     cost split by site              terms     pricing terms line
 *   operator  operator column                 paper     sheet row and paper columns
 */
const HIDE_KEYS = ['days', 'monthly', 'notes', 'reasons', 'sites', 'terms', 'operator', 'paper'];
function hideOptions(v) {
  const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [];
  return new Set(list.map((x) => String(x).trim()).filter((x) => HIDE_KEYS.includes(x)));
}
const UNIT_TEXT = { trip: 'trip', t: 'ton', m3: 'm3', km: 'km', pc: 'piece', load: 'load' };

const n = (v) => Number(v || 0);
const cents = (v) => Math.round(n(v) * 100);
const money = (v, cur) => fmt.money(cents(v), cur);

// --------------------------------------------------------------- amount in words (EN)
const ONES = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
function under1000(x) {
  const parts = [];
  if (x >= 100) { parts.push(`${ONES[Math.floor(x / 100)]} hundred`); x %= 100; }
  if (x >= 20) { parts.push(TENS[Math.floor(x / 10)] + (x % 10 ? `-${ONES[x % 10]}` : '')); } else if (x > 0) parts.push(ONES[x]);
  return parts.join(' ');
}
function intWords(x) {
  if (x === 0) return 'zero';
  const scales = [[1e9, 'billion'], [1e6, 'million'], [1e3, 'thousand']];
  const parts = [];
  for (const [v, w] of scales) if (x >= v) { parts.push(`${under1000(Math.floor(x / v))} ${w}`); x %= v; }
  if (x) parts.push(under1000(x));
  return parts.join(' ');
}
function amountInWords(amount, currency) {
  // SYP is printed without piastres (rounded to the pound): the words say the same rounded amount
  const c = currency === 'SYP' ? Math.round(Math.abs(amount)) * 100 : Math.round(Math.abs(amount) * 100);
  const whole = Math.floor(c / 100); const fr = c % 100;
  const name = { USD: ['US dollars', 'cents'], SYP: ['Syrian pounds', 'piastres'], EUR: ['euros', 'cents'] }[currency] || [currency, 'cents'];
  let s = `${intWords(whole)} ${name[0]}`;
  if (fr && currency !== 'SYP') s += ` and ${intWords(fr)} ${name[1]}`;
  s = s.charAt(0).toUpperCase() + s.slice(1);
  return amount < 0 && c > 0 ? `Minus ${s.toLowerCase()}` : s;
}

// --------------------------------------------------------------- shared bits
function scopeText(b) {
  const parts = [];
  parts.push(b.scope_vendor_name ? `Vendor: ${b.scope_vendor_name}` : 'All vendors');
  if (b.scope_equipment_code) parts.push(`Machine: ${b.scope_equipment_code}`);
  if (b.scope_site_code) parts.push(`Site: ${b.scope_site_code}`);
  return parts.join(' | ');
}

function statusText(b) {
  if (b.provisional) return 'PROVISIONAL';
  if (b.status === 'Generated') return b.is_finalized ? 'Issued' : 'Draft (not final)';
  return { HandedOver: 'Handed over to finance', Returned: 'Withdrawn from finance', Voided: 'Cancelled', Replaced: 'Cancelled (re-issued)', Superseded: 'Old calculation' }[b.status] || b.status;
}
// an invoice that stands (issued, handed over or withdrawn): printed as an invoice with its numbers
const isFinal = (b) => !b.provisional && b.is_finalized && ['Generated', 'HandedOver', 'Returned'].includes(b.status);

/** Right block of the header: document number (or DRAFT) + batch + currency. */
function numberBlock(doc, b, no, cur, internal = false) {
  return (xr, top) => {
    const w = 190;
    if (internal) {
      P.text(doc, isFinal(b) ? 'INTERNAL SUMMARY - FINAL' : 'INTERNAL SUMMARY - DRAFT', xr - w, top + 2, { size: 7.5, bold: true, color: isFinal(b) ? COLORS.navy : COLORS.red, width: w, align: 'right', lineBreak: false });
    } else if (no) {
      P.text(doc, 'No.', xr - w, top, { size: 7, color: COLORS.muted, width: w - 70, align: 'right', lineBreak: false });
      P.text(doc, 'رقم المستند', xr - w, top + 9, { size: 6.5, color: COLORS.muted, width: w - 70, align: 'right', lineBreak: false });
      P.text(doc, no, xr - 66, top, { size: 9, bold: true, color: COLORS.navy, width: 66, align: 'right', lineBreak: false });
    } else {
      P.text(doc, b.provisional ? 'PROVISIONAL - NO NUMBER' : 'DRAFT - NOT YET NUMBERED', xr - w, top + 2, { size: 7.5, bold: true, color: COLORS.red, width: w, align: 'right', lineBreak: false });
    }
    // an issued invoice shows only its number (it may be brought up to date with the same number: no batch / version printed)
    if (b.provisional || !isFinal(b)) P.text(doc, b.provisional ? 'Not an invoice batch' : `Draft #${b.eq_batch_id}`, xr - w, top + 22, { size: 7, width: w, align: 'right', lineBreak: false });
    P.text(doc, `Currency ${cur}`, xr - w, top + 32, { size: 7, width: w, align: 'right', lineBreak: false });
  };
}

function watermark(doc, label) {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    doc.save();
    doc.rotate(-30, { origin: [doc.page.width / 2, doc.page.height / 2] });
    doc.font('Helvetica-Bold').fontSize(48).fillColor('#C0392B').fillOpacity(0.10)
      .text(label, 0, doc.page.height / 2 - 30, { width: doc.page.width, align: 'center', lineBreak: false });
    doc.restore();
    doc.fillOpacity(1);
  }
}

function signatureRow(doc, y, labels) {
  const L = doc.page.margins.left; const W = doc.page.width - L - doc.page.margins.right;
  if (y + 50 > doc.page.height - doc.page.margins.bottom - 14) { doc.addPage(); y = doc.page.margins.top + 10; }
  const w = W / labels.length;
  labels.forEach(([en, ar], i) => {
    const x = L + i * w;
    doc.moveTo(x + 10, y + 30).lineTo(x + w - 10, y + 30).lineWidth(0.6).strokeColor('#888').stroke();
    P.text(doc, en, x, y + 33, { size: 7.5, width: w, align: 'center', lineBreak: false });
    P.text(doc, ar, x, y + 43, { size: 7, color: COLORS.muted, width: w, align: 'center', lineBreak: false });
  });
  return y + 56;
}

function sectionTitle(doc, y, en, ar) {
  const L = doc.page.margins.left; const W = doc.page.width - L - doc.page.margins.right;
  if (y + 40 > doc.page.height - doc.page.margins.bottom - 14) { doc.addPage(); y = doc.page.margins.top + 4; }
  doc.rect(L, y + 2, 3, 12).fill(COLORS.gold);
  P.text(doc, en, L + 8, y + 3, { size: 9.5, bold: true, color: COLORS.navy, width: W / 2, lineBreak: false });
  if (ar) P.text(doc, ar, L + W / 2, y + 1, { size: 9, color: COLORS.navy, width: W / 2, align: 'right', lineBreak: false });
  return y + 18;
}

function totalsBox(doc, y, { gross, deductions, net, currency }) {
  const L = doc.page.margins.left; const W = doc.page.width - L - doc.page.margins.right;
  if (y + 74 > doc.page.height - doc.page.margins.bottom - 14) { doc.addPage(); y = doc.page.margins.top + 4; }
  const bw = 290; const x = L + W - bw;
  const row = (en, ar, val, yy, opts = {}) => {
    const h = opts.fill ? 20 : 17;
    if (opts.fill) doc.rect(x, yy, bw, h).fill(opts.fill);
    else doc.rect(x, yy, bw, h).lineWidth(0.4).strokeColor(COLORS.grid).stroke();
    P.text(doc, en, x + 6, yy, { size: opts.size || 8, bold: opts.bold, color: opts.color, width: bw * 0.42, height: h, valign: 'middle', lineBreak: false });
    P.text(doc, ar, x + bw * 0.36, yy, { size: (opts.size || 8) - 0.5, color: opts.arColor || opts.color || COLORS.muted, width: bw * 0.31, height: h, valign: 'middle', align: 'right', lineBreak: false });
    P.text(doc, val, x + bw * 0.68, yy, { size: opts.size || 8, bold: opts.bold, color: opts.valColor || opts.color, width: bw * 0.32 - 6, height: h, valign: 'middle', align: 'right', lineBreak: false });
  };
  row('Total earnings and additions', 'إجمالي المستحقات والإضافات', money(gross, currency), y);
  row('Total deductions', 'إجمالي الحسومات', n(deductions) ? `-${money(deductions, currency)}` : money(0, currency), y + 17, { valColor: n(deductions) ? COLORS.red : undefined });
  row(`NET AMOUNT DUE (${currency})`, 'صافي المبلغ المستحق', money(net, currency), y + 34, { fill: COLORS.navy, color: COLORS.white, arColor: '#E9DDBE', bold: true, size: 9.5 });
  P.text(doc, amountInWords(n(net), currency), L, y + 58, { size: 7.5, color: COLORS.muted, width: W, align: 'right', lineBreak: false });
  return y + 72;
}

function lineDesc(l, rate, hide = new Set()) {
  let s = LINE_LABEL[l.line_type] || l.line_type;
  if (l.line_type === 'Work') s = l.unit === 'day' ? 'Regular work (days)' : 'Regular hours (not overtime)';
  if (l.line_type === 'Standby' && rate) s += ` @ ${n(rate.standby_billable_pct)}%`;
  if (l.line_type === 'Breakdown' && rate) s += ` @ ${n(rate.breakdown_billable_pct)}%`;
  if (l.line_type === 'Overtime' && rate && rate.billing_mode !== 'Monthly') s += ` (> ${n(rate.overtime_threshold_hours ?? rate.standard_hours_per_day)} h/shift)`;
  if (l.line_type === 'Overtime' && rate && rate.billing_mode === 'Monthly') s += ' (hours above the monthly hours due)';
  if (l.line_type === 'MinimumTopUp' && rate) s += ` (${n(rate.min_billable_hours_per_day)} h/day)`;
  if (l.note && !hide.has('notes')) s += ` - ${l.note}`;
  return s;
}

function rateSummary(r) {
  if (!r) return '';
  if (r.billing_mode === 'DNR') {
    const items = (r.dnr_rates || []).map((x) => `${x.item_name} per ${UNIT_TEXT[x.unit] || x.unit}`);
    return ['Per-unit billing (DNR): each delivery note = quantity x agreed unit price', ...items, 'fuel issued by us is deducted'].join(' | ');
  }
  if (r.billing_mode === 'Monthly') {
    const parts = [`Monthly ${fmt.num(r.monthly_rate)}`, `${n(r.standard_hours_per_day)} h per working day`,
      'hourly price = monthly / working days of the month / hours per day (unless an exception is typed for the month)',
      'each working day is due its hours: missing hours deducted, extra hours paid as overtime or used to cover missing hours',
      n(r.overtime_enabled) === 0 && r.overtime_enabled !== undefined && r.overtime_enabled !== null ? 'overtime not paid'
        : `overtime${r.overtime_scope === 'OffDays' ? ' only for hours worked on days off (after covering missing hours)' : ''} ${r.overtime_rate !== null && r.overtime_rate !== undefined ? `at ${fmt.num(r.overtime_rate)}/h` : 'at the hourly price'}`,
      'standby: hours given per day by the accountant', `breakdown ${n(r.breakdown_billable_pct)}%`, `breaks ${r.break_policy === 'Paid' ? 'paid' : 'deducted'}`];
    return parts.join(' | ');
  }
  const price = r.billing_mode === 'Hourly' ? `${fmt.num(r.hourly_rate)}/h` : `${fmt.num(r.daily_rate)}/day`;
  const parts = [`${r.billing_mode} ${price}`, `std ${n(r.standard_hours_per_day)} h/day`];
  if (r.min_billable_hours_per_day !== null && r.min_billable_hours_per_day !== undefined) parts.push(`min ${n(r.min_billable_hours_per_day)} h/day`);
  if (n(r.overtime_enabled)) parts.push(`OT > ${n(r.overtime_threshold_hours ?? r.standard_hours_per_day)} h at ${r.overtime_rate !== null && r.overtime_rate !== undefined ? fmt.num(r.overtime_rate) : `x${n(r.overtime_multiplier)}`}`);
  parts.push(`standby ${n(r.standby_billable_pct)}%`, `breakdown ${n(r.breakdown_billable_pct)}%`, `breaks ${r.break_policy === 'Paid' ? 'paid' : 'deducted'}`);
  if (r.billing_mode === 'Daily') parts.push(`2nd shift ${n(r.second_shift_pct)}%`);
  parts.push(`fuel: ${r.fuel_policy}`);
  return parts.join(' | ');
}

/** Monthly machines: how the hours due were computed (one row per month). */
function drawMonthlyCalc(doc, y, it, cur) {
  const mc = (it.rate && it.rate.monthly_calc) || it.monthly_calc;
  if (!mc || !mc.length) return y;
  y = sectionTitle(doc, y, 'Monthly hours', 'احتساب الساعات الشهرية');
  y = P.table(doc, {
    y, rowHeight: 15, headHeight: 26, fontSize: 7, onNewPage: () => doc.page.margins.top + 4,
    columns: [
      { key: 'm', en: 'Month', ar: 'الشهر', width: 50 }, { key: 'wd', en: 'Divided by', ar: 'القسمة على', width: 52 },
      { key: 'dep', en: 'Deployed', ar: 'أيام التخصيص', width: 52 }, { key: 'hol', en: 'Holidays', ar: 'عطل رسمية', width: 44 },
      { key: 'hpd', en: 'H per day', ar: 'ساعات اليوم', width: 46 }, { key: 'req', en: 'Hours due', ar: 'الساعات المطلوبة', width: 56 },
      { key: 'done', en: 'Hours done', ar: 'الساعات المنفذة', width: 56 }, { key: 'hp', en: 'Hourly price', ar: 'سعر الساعة', width: 60, align: 'right' },
      { key: 'res', en: 'Result', ar: 'النتيجة', width: 131, align: 'left' },
    ],
    rows: mc.map((x) => ({
      // D: typed for the month (manual), fixed on the card, or the calendar working days (terms of 11 Oct 2026)
      m: x.month, wd: `${x.divisor ?? x.working_days}${x.divisor_source && x.divisor_source !== 'calendar' ? ' (typed)' : ''}`,
      dep: x.deployed_working_days, hol: x.holiday_days || '', hpd: fmt.num(x.hours_per_day), req: fmt.num(x.required_hours),
      done: fmt.num(x.billable_hours), hp: `${fmt.num(x.hourly_price, 3)}${x.hourly_source === 'manual' ? ' (manual)' : ''}`,
      res: monthlyResult(x),
      _color: x.missing_hours > 0 || x.absence_deducted_hours > 0 ? COLORS.red : undefined,
    })),
  }) + 6;
  // the days behind the result, so the vendor can check them against the signed sheet
  for (const x of mc) {
    const text = monthlyDaysText(x);
    if (!text) continue;
    P.text(doc, `${x.month} day by day (${fmt.num(x.hours_per_day)} h due per working day): ${text}`, doc.page.margins.left, y, { size: 6.8, color: COLORS.muted, width: doc.page.width - 48 });
    y = doc.y + 4;
  }
  return y;
}

/**
 * Result column of a month (rules of 12 Oct 2026): what is deducted (breakdown, absent days, days below the hours due)
 * and what the extra hours did (covered missing hours, overtime, or kept unpaid).
 */
function monthlyResult(x) {
  const part = x.part ? ' (this part of the month)' : '';
  const out = [];
  if (x.breakdown_deducted_hours) out.push(`breakdown -${fmt.num(x.breakdown_deducted_hours)} h`);
  if (x.absence_deducted_hours) out.push(`absent ${x.absent_days} day(s) -${fmt.num(x.absence_deducted_hours)} h`);
  if (x.missing_hours) out.push(`days below the hours due -${fmt.num(x.missing_hours)} h`);
  if (x.offset_hours) out.push(`extra hours covering missing hours +${fmt.num(x.offset_hours)} h`);
  if (x.overtime_hours) {
    const price = x.overtime_price ?? x.hourly_price;
    out.push(`overtime ${fmt.num(x.overtime_hours)} h x ${fmt.num(price, 2)}`);
  }
  if (x.unpaid_extra_hours > 0) out.push(`${fmt.num(x.unpaid_extra_hours)} extra h not paid (overtime off)`);
  return `${out.length ? out.join('; ') : 'hours complete'}${part}`;
}

/** Days of the month that are not a plain full day (missing, extra, breakdown, absent, worked on a day off). */
function monthlyDaysText(x) {
  const KIND = { absent: 'absent', short: 'below', extra: 'extra', off: 'day off worked', breakdown: 'breakdown' };
  return (x.days || []).filter((d) => d.date).map((d) => {
    const v = d.kind === 'absent' ? `-${fmt.num(d.missing)} h` : d.kind === 'off' || d.kind === 'extra' ? `+${fmt.num(d.extra)} h`
      : d.kind === 'breakdown' ? `-${fmt.num(d.breakdown_deducted)} h${d.missing ? `, -${fmt.num(d.missing)} h` : ''}${d.extra ? `, +${fmt.num(d.extra)} h` : ''}` : `-${fmt.num(d.missing)} h`;
    return `${fmt.date(d.date).slice(0, 5)} ${KIND[d.kind] || d.kind} ${v}`;
  }).join('  |  ');
}

/** Monthly machine at several sites: its cost split between the sites by the hours each got. */
function drawSiteAllocation(doc, y, it, cur) {
  const sa = (it.rate && it.rate.site_allocation) || it.site_allocation;
  if (!sa || !sa.length) return y;
  y = sectionTitle(doc, y, 'Cost by site', 'توزيع الكلفة على المواقع');
  return P.table(doc, {
    y, rowHeight: 15, headHeight: 26, fontSize: 7, onNewPage: () => doc.page.margins.top + 4,
    columns: [
      { key: 'site', en: 'Site', ar: 'الموقع', width: 120 }, { key: 'h', en: 'Hours', ar: 'الساعات', width: 80, align: 'right' },
      { key: 'pct', en: 'Share', ar: 'النسبة', width: 80, align: 'right' }, { key: 'amt', en: `Cost (${cur})`, ar: 'الكلفة', width: 120, align: 'right' },
    ],
    rows: sa.map((a) => ({ site: a.site_code || `#${a.site_id}`, h: fmt.num(a.hours), pct: `${fmt.num(a.share_pct)}%`, amt: fmt.num((a.amount_cents ?? Math.round(n(a.amount) * 100)) / 100) })),
  }) + 6;
}

/** Adds site codes to the cost-by-site split of each item. */
async function withSiteCodes(conn, items) {
  const ids = [...new Set(items.flatMap((i) => ((i.rate && i.rate.site_allocation) || i.site_allocation || []).map((a) => a.site_id)))];
  if (!ids.length) return items;
  const [rows] = await conn.query('SELECT site_id, site_code FROM sites WHERE site_id IN (?)', [ids]);
  const code = Object.fromEntries(rows.map((r) => [r.site_id, r.site_code]));
  for (const i of items) {
    const sa = (i.rate && i.rate.site_allocation) || i.site_allocation;
    if (sa) i.site_allocation = sa.map((a) => ({ ...a, site_code: code[a.site_id] }));
    if (i.rate && i.rate.site_allocation) i.rate = { ...i.rate, site_allocation: i.site_allocation };
  }
  return items;
}

// --------------------------------------------------------------- data shaping
/** Normalized statement model from a batch detail. */
async function modelFromBatch(conn, detail) {
  const [rows] = await conn.query(
    `SELECT s.*, i.equipment_id, i.site_id FROM eq_payroll_attendance_snapshot s JOIN eq_payroll_items i ON i.eq_item_id = s.eq_item_id
     WHERE s.eq_batch_id = ? ORDER BY s.record_date`, [detail.eq_batch_id]);
  const [[scope]] = await conn.query(
    `SELECT vd.vendor_name AS scope_vendor_name, e.equipment_code AS scope_equipment_code, s.site_code AS scope_site_code
     FROM eq_payroll_batches b LEFT JOIN eq_vendors vd ON vd.vendor_id = b.scope_vendor_id LEFT JOIN eq_equipment e ON e.equipment_id = b.scope_equipment_id
     LEFT JOIN sites s ON s.site_id = b.scope_site_id WHERE b.eq_batch_id = ?`, [detail.eq_batch_id]);
  const items = detail.items.map((i) => ({
    ...i, rate: i.rate_snapshot, fuel_diff: i.rate_snapshot && i.rate_snapshot.fuel_diff, rows: rows.filter((r) => r.eq_item_id === i.eq_item_id),
    lines: i.lines.map((l) => ({ ...l, quantity: n(l.quantity), unit_price: n(l.unit_price), amount: n(l.amount) })),
  }));
  return { batch: { ...detail, ...scope }, items: await withSiteCodes(conn, items) };
}

/** Same model from a provisional calculation (no batch). */
async function modelFromCalc(conn, { kind, scope, items }) {
  const eqIds = [...new Set(items.map((i) => i.equipment_id))];
  const [eqs] = await conn.query('SELECT e.equipment_id, e.equipment_code, e.machine_label, e.plate_number, t.type_name FROM eq_equipment e JOIN eq_types t ON t.type_id = e.type_id WHERE e.equipment_id IN (?)', [eqIds]);
  const [vds] = await conn.query('SELECT vendor_id, vendor_name, vendor_code FROM eq_vendors WHERE vendor_id IN (?)', [[...new Set(items.map((i) => i.vendor_id))]]);
  const [sts] = await conn.query('SELECT site_id, site_code, site_name FROM sites WHERE site_id IN (?)', [[...new Set(items.map((i) => i.site_id))]]);
  const by = (arr, k) => Object.fromEntries(arr.map((x) => [x[k], x]));
  const E = by(eqs, 'equipment_id'); const V = by(vds, 'vendor_id'); const S = by(sts, 'site_id');
  const h = (m) => (n(m) / 60).toFixed(2);
  const out = items.map((i) => ({
    equipment_id: i.equipment_id, equipment_code: E[i.equipment_id].equipment_code, machine_label: E[i.equipment_id].machine_label || null, type_name: E[i.equipment_id].type_name,
    vendor_id: i.vendor_id, vendor_name: V[i.vendor_id].vendor_name, vendor_code: V[i.vendor_id].vendor_code,
    site_id: i.site_id, site_code: S[i.site_id].site_code, site_name: S[i.site_id].site_name, billing_mode: i.billing_mode,
    rate: i.rate_snapshot, fuel_diff: i.fuel_diff || null, monthly_calc: i.monthly_calc || null, site_allocation: i.site_allocation || null, plate_number: E[i.equipment_id].plate_number, days_recorded: i.days_recorded, worked_days: i.worked_days,
    work_hours: h(i.work_minutes), overtime_hours: h(i.overtime_minutes), standby_hours: h(i.standby_minutes), breakdown_hours: h(i.breakdown_minutes), topup_hours: h(i.topup_minutes),
    gross_amount: i.gross_cents / 100, deductions_amount: i.deductions_cents / 100, net_amount: i.net_cents / 100,
    lines: i.lines.map((l) => ({ line_type: l.line_type, quantity: l.quantity, unit: l.unit, unit_price: l.unit_price_exact ?? l.unit_price_cents / 100, amount: l.amount_cents / 100, note: l.note || null, source_table: l.source_table, source_id: l.source_id })),
    rows: i.per_row.map((p) => ({ record_date: p.row.record_date, day_status: p.row.day_status, check_in_time: p.row.check_in_time, check_out_time: p.row.check_out_time, operator_name: p.row.operator_name, not_approved: p.row.status !== undefined && p.row.status !== 'Approved', work_minutes: p.work, overtime_minutes: p.ot, standby_minutes: p.standby, breakdown_minutes: p.breakdown, topup_minutes: p.topup, meter_start: p.row.meter_start, meter_end: p.row.meter_end, sheet_row_no: p.row.sheet_row_no, paper_status: p.row.paper_status })),
  }));
  const sum = (k) => out.reduce((a, i) => a + n(i[k]), 0);
  const batch = {
    provisional: true, eq_batch_id: null, version_number: null, start_date: scope.start_date, end_date: scope.end_date, currency: items[0].currency,
    total_gross: sum('gross_amount'), total_deductions: sum('deductions_amount'), total_net: sum('net_amount'), total_equipment: eqIds.length,
    scope_vendor_name: kind === 'vendor' ? out[0].vendor_name : null, scope_equipment_code: kind === 'machine' ? out[0].equipment_code : null,
  };
  return { batch, items: await withSiteCodes(conn, out) };
}

// 016: the machine's fixed number inside its vendor + type ("Excavator #3"), shown next to its code everywhere
// 16 Nov 2026: an item of a Day / Night card says its shift next to the machine (a machine with two shift cards = two items)
const shiftTag = (it) => { const s = (it.rate && it.rate.shift_type) || it.shift_type; return s ? ` (${s})` : ''; };
const mlabel = (it) => `${it.machine_label || it.type_name || ''}${shiftTag(it)}`;
/** Short form for narrow detail columns: "EQ-0012 #3" (the full label is in the machine summary / header). */
const mshort = (it) => { const k = /#\d+$/.exec(it.machine_label || ''); return `${k ? `${it.equipment_code} ${k[0]}` : it.equipment_code}${shiftTag(it)}`; };

// --------------------------------------------------------------- D2 machine invoice / statement
const fuelDiffOf = (it) => it.lines.filter((l) => l.line_type === 'FuelPriceDifference').reduce((a, l) => a + n(l.amount), 0);

function drawMachine(doc, ctx, b, items) {
  const hide = ctx.hide || new Set();
  const first = items[0];
  const cur = b.currency;
  const final = isFinal(b);
  const numbers = [...new Set(items.map((i) => i.invoice_no).filter(Boolean))].join(', ');
  let y = P.header(doc, {
    title: final ? 'MACHINE RENTAL INVOICE' : 'MACHINE RENTAL STATEMENT',
    titleAr: final ? 'فاتورة استئجار آلية' : 'كشف حساب استئجار آلية',
    subtitle: ctx.company,
    right: numberBlock(doc, b, final ? numbers : null, cur),
  });
  y = P.infoGrid(doc, [
    { label: 'Machine', labelAr: 'الآلية', value: `${first.equipment_code} | ${mlabel(first)}${first.plate_number ? ` | ${first.plate_number}` : ''}` },
    { label: 'Lessor (vendor)', labelAr: 'الجهة المؤجرة', value: `${first.vendor_name}${first.vendor_code ? ` (${first.vendor_code})` : ''}` },
    { label: 'Billing period', labelAr: 'فترة المطالبة', value: `${fmt.date(b.start_date)} - ${fmt.date(b.end_date)}` },
    { label: 'Contract', labelAr: 'رقم العقد', value: (first.rate && first.rate.contract_number) || first.contract_number || '-' },
  ], y, 2);
  for (const it of items) {
    y = sectionTitle(doc, y, `${it.site_code} - ${it.site_name || ''} | ${it.billing_mode} billing`, 'شروط التسعير');
    if (!hide.has('terms')) {
      P.text(doc, rateSummary(it.rate), doc.page.margins.left, y, { size: 7.2, color: COLORS.muted, width: doc.page.width - 48 });
      y = doc.y + 4;
    }
    if (!hide.has('monthly')) y = drawMonthlyCalc(doc, y, it, cur);
    if (!hide.has('sites')) y = drawSiteAllocation(doc, y, it, cur);
    if (it.billing_mode === 'DNR') {
      y = drawDeliveryNotes(doc, y, it, cur);
      y = drawLines(doc, y + 2, [{ ...it, lines: it.lines.filter((l) => l.line_type !== 'DeliveryNote') }], cur, false, hide);
      y = totalsBox(doc, y + 4, { gross: it.gross_amount, deductions: it.deductions_amount, net: it.net_amount, currency: cur });
      continue;
    }
    // each day: regular hours and overtime apart (work_minutes holds both), with a total row under the days.
    // A monthly machine has no overtime per day: its overtime is the extra hours of the month (Monthly hours table)
    const monthly = it.billing_mode === 'Monthly';
    const rows = it.rows.map((r) => {
      const h = F.rowMinutes(r);
      return {
        date: fmt.dayDate(r.record_date), status: `${r.day_status}${r.not_approved ? ' *' : ''}`, op: r.operator_name || '', in: fmt.time(r.check_in_time), out: fmt.time(r.check_out_time),
        work: fmt.hours(monthly ? h.total : h.regular), ot: h.overtime ? fmt.hours(h.overtime) : '', sb: n(r.standby_minutes) ? fmt.hours(r.standby_minutes) : '',
        bd: n(r.breakdown_minutes) ? fmt.hours(r.breakdown_minutes) : '', tu: n(r.topup_minutes) ? fmt.hours(r.topup_minutes) : '',
        meter: r.meter_start !== null && r.meter_end !== null && r.meter_start !== undefined ? fmt.num(n(r.meter_end) - n(r.meter_start), 1) : '',
        row: r.sheet_row_no, paper: r.paper_status,
      };
    });
    const sumMin = (f) => it.rows.reduce((a, r) => a + f(r), 0);
    rows.push({
      date: 'Total', work: fmt.hours(sumMin((r) => (monthly ? F.rowMinutes(r).total : F.rowMinutes(r).regular))), ot: fmt.hours(sumMin((r) => F.rowMinutes(r).overtime)),
      sb: fmt.hours(sumMin((r) => n(r.standby_minutes))), bd: fmt.hours(sumMin((r) => n(r.breakdown_minutes))), tu: fmt.hours(sumMin((r) => n(r.topup_minutes))),
      _bold: true, _fill: COLORS.soft,
    });
    if (!hide.has('days')) {
      // columns hidden on request give their width to the date / status columns
      const cols = [
        { key: 'date', en: 'Date', ar: 'التاريخ', width: 50 }, { key: 'status', en: 'Status', ar: 'الحالة', width: 48 },
        ...(hide.has('operator') ? [] : [{ key: 'op', en: 'Operator', ar: 'المشغل', width: 70, align: 'left' }]),
        { key: 'in', en: 'Start', ar: 'البدء', width: 30 },
        { key: 'out', en: 'End', ar: 'الانتهاء', width: 30 },
        ...(monthly ? [{ key: 'work', en: 'Work h', ar: 'ساعات العمل', width: 34, bold: true }]
          : [{ key: 'work', en: 'Regular h', ar: 'ساعات عادية', width: 34, bold: true }, { key: 'ot', en: 'OT h', ar: 'إضافي', width: 30 }]),
        { key: 'sb', en: 'Standby h', ar: 'انتظار', width: 36 },
        { key: 'bd', en: 'Breakdown h', ar: 'أعطال', width: 36 }, { key: 'tu', en: 'Min. top-up', ar: 'حد أدنى', width: 34 },
        { key: 'meter', en: 'Meter diff', ar: 'فرق العداد', width: 34 },
        ...(hide.has('paper') ? [] : [{ key: 'row', en: 'Sheet row', ar: 'السطر', width: 28 }, { key: 'paper', en: 'Paper', ar: 'الورقة', width: 37 }]),
      ];
      const spare = doc.page.width - doc.page.margins.left - doc.page.margins.right - cols.reduce((a, c) => a + c.width, 0);
      if (spare > 0) { cols[0].width += Math.floor(spare / 2); cols[1].width += spare - Math.floor(spare / 2); }
      y = P.table(doc, { y, rows, rowHeight: 15, headHeight: 24, fontSize: 7, columns: cols, onNewPage: () => doc.page.margins.top + 4 });
      y += 6;
    }
    y = drawLines(doc, y, [it], cur, false, hide);
    y = totalsBox(doc, y + 4, { gross: it.gross_amount, deductions: it.deductions_amount, net: it.net_amount, currency: cur });
    if (fuelDiffOf(it)) {
      P.text(doc, `Includes a fuel price difference of ${money(fuelDiffOf(it), cur)} ${cur}, detailed in the attached statement${it.fuel_invoice_no ? ` ${it.fuel_invoice_no}` : ''}.`,
        doc.page.margins.left, y, { size: 7, color: COLORS.muted, width: doc.page.width - 48 });
      y = doc.y + 4;
    }
  }
  if (items.length > 1) {
    const sum = (k) => items.reduce((a, i) => a + n(i[k]), 0);
    y = sectionTitle(doc, y, 'Machine total', 'إجمالي الآلية');
    y = totalsBox(doc, y, { gross: sum('gross_amount'), deductions: sum('deductions_amount'), net: sum('net_amount'), currency: cur });
  }
  const sg = ctx.sign;
  signatureRow(doc, y + 6, [[`Prepared by (${sg.preparedEn})`, `إعداد: ${sg.preparedAr}`], ['Reviewed by', 'تدقيق'], [`Approved by (${sg.approverEn})`, `اعتماد: ${sg.approverAr}`]]);
}

/** DNR item: one row per delivery note (from the frozen snapshot of the batch, or from the lines of a provisional statement). */
function drawDeliveryNotes(doc, y, it, cur) {
  const fromSnap = (it.rate && it.rate.delivery_notes) || null;
  const notes = fromSnap || it.lines.filter((l) => l.line_type === 'DeliveryNote').map((l) => ({ dn_number: '', note_date: '', item_name: l.note, unit: l.unit, quantity: l.quantity, unit_price: l.unit_price, amount: l.amount }));
  y = sectionTitle(doc, y, `Delivery notes (${notes.length})`, 'سجل إشعارات التسليم');
  const rows = notes.map((dn) => ({
    no: dn.dn_number, date: dn.note_date ? fmt.date(dn.note_date) : '', item: `${dn.item_name || ''}${dn.material ? ` (${dn.material})` : ''}`,
    route: dn.from_location || dn.to_location ? `${dn.from_location || '?'} > ${dn.to_location || '?'}` : '',
    qty: fmt.num(dn.quantity, 3).replace(/\.?0+$/, (m) => (m.startsWith('.') ? '' : m)), unit: UNIT_TEXT[dn.unit] || dn.unit,
    price: fmt.num(dn.unit_price, 3), amount: money(dn.amount, cur),
  }));
  const sum = notes.reduce((a, dn) => a + n(dn.amount), 0);
  rows.push({ no: 'Total', amount: money(sum, cur), _bold: true, _fill: COLORS.soft });
  return P.table(doc, {
    y, rows, rowHeight: 15, headHeight: 24, fontSize: 7, onNewPage: () => doc.page.margins.top + 4,
    columns: [
      { key: 'no', en: 'DN no.', ar: 'رقم الإشعار', width: 58 }, { key: 'date', en: 'Date', ar: 'التاريخ', width: 52 },
      { key: 'item', en: 'Item', ar: 'البند', width: 140, align: 'left' }, { key: 'route', en: 'From > to', ar: 'من الى', width: 92, align: 'left' },
      { key: 'qty', en: 'Qty', ar: 'الكمية', width: 40 }, { key: 'unit', en: 'Unit', ar: 'الوحدة', width: 34 },
      { key: 'price', en: 'Unit price', ar: 'سعر الوحدة', width: 56, align: 'right' }, { key: 'amount', en: `Amount (${cur})`, ar: 'المبلغ', width: 75, align: 'right', bold: true },
    ],
  }) + 6;
}

function drawLines(doc, y, items, cur, withMachine = true, hide = new Set()) {
  const rows = [];
  for (const it of items) {
    for (const l of it.lines) {
      // regular time (hours / days / monthly base as days x price of a day) and overtime are separate lines, each with
      // its quantity, price and amount; the other lines follow, then the totals
      const d = F.displayLine(l, it);
      rows.push({
        m: mshort(it), desc: hide.has('reasons') && l.line_type === 'Adjustment' ? `Adjustment: ${String(l.note || '').split(':')[0]}` : lineDesc(l, it.rate, hide), qty: fmt.num(d.quantity, d.unit === 'day' || d.unit === 'month' ? 3 : 2).replace(/\.?0+$/, (m) => (m.startsWith('.') ? '' : m)),
        unit: UNIT_TEXT[d.unit] || d.unit, price: fmt.num(d.unit_price, d.decimals), amount: money(l.amount, cur),
        _color: n(l.amount) < 0 ? COLORS.red : undefined,
      });
    }
  }
  const cols = [
    ...(withMachine ? [{ key: 'm', en: 'Machine', ar: 'الآلية', width: 60 }] : []),
    { key: 'desc', en: 'Description', ar: 'البيان', width: withMachine ? 250 : 310, align: 'left' }, { key: 'qty', en: 'Qty', ar: 'الكمية', width: 50 },
    { key: 'unit', en: 'Unit', ar: 'الوحدة', width: 40 }, { key: 'price', en: 'Unit price', ar: 'سعر الوحدة', width: 70, align: 'right' },
    { key: 'amount', en: `Amount (${cur})`, ar: 'المبلغ', width: 77, align: 'right', bold: true },
  ];
  return P.table(doc, { y, rows, columns: cols, rowHeight: 15, headHeight: 24, fontSize: 7.2, onNewPage: () => doc.page.margins.top + 4 }) + 4;
}

// --------------------------------------------------------------- D3 vendor invoice / statement
function drawVendor(doc, ctx, b, items) {
  const hide = ctx.hide || new Set();
  const cur = b.currency;
  const v = items[0];
  const final = isFinal(b);
  let y = P.header(doc, {
    title: final ? 'VENDOR INVOICE - RENTED EQUIPMENT' : 'VENDOR STATEMENT - RENTED EQUIPMENT',
    titleAr: final ? 'فاتورة مستحقات الجهة المؤجرة' : 'كشف مستحقات الجهة المؤجرة',
    subtitle: ctx.company,
    right: numberBlock(doc, b, final ? v.vendor_invoice_no : null, cur),
  });
  y = P.infoGrid(doc, [
    { label: 'Lessor (vendor)', labelAr: 'الجهة المؤجرة', value: `${v.vendor_name}${v.vendor_code ? ` (${v.vendor_code})` : ''}${v.vendor_type === 'Individual' && v.vendor_national_id ? ` | ID ${v.vendor_national_id}` : ''}` },
    { label: 'Contract / LPO', labelAr: 'العقود', value: [...new Set(items.map((i) => (i.rate && i.rate.contract_number) || i.contract_number).filter(Boolean))].join(', ') || '-' },
    { label: 'Billing period', labelAr: 'فترة المطالبة', value: `${fmt.date(b.start_date)} - ${fmt.date(b.end_date)}` },
    { label: 'Issued', labelAr: 'تاريخ الإصدار', value: final && b.finalized_at ? fmt.date(String(b.finalized_at).slice(0, 10)) : (b.unapproved_rows ? `${b.unapproved_rows} attendance row(s) NOT APPROVED yet` : `${ctx.printedAt} (draft)`) },
  ], y, 4);
  // project / site(s): once for the whole statement (15 Oct 2026, from section A of the payment certificate)
  const sites = [...new Map(items.map((i) => [i.site_code, [i.site_code, i.site_name, i.project_name].filter(Boolean).join(' - ')])).values()];
  // the project / site takes three quarters of the row, the currency the last quarter in a dark box (easy to see)
  {
    const L = doc.page.margins.left; const W = doc.page.width - L - doc.page.margins.right;
    const yy = y - 6; const cw = W * 0.75; const ch = 26;
    const site = sites.join('  |  ') || '-';
    doc.rect(L, yy, cw, ch).lineWidth(0.5).strokeColor(COLORS.grid).stroke();
    P.text(doc, sites.length > 1 ? 'Projects / sites' : 'Project / site', L + 4, yy + 3, { size: 6.5, color: COLORS.muted, width: cw / 2, lineBreak: false });
    P.text(doc, 'المشروع / الموقع', L + cw / 2, yy + 1, { size: 6.5, color: COLORS.muted, width: cw / 2 - 4, align: 'right', lineBreak: false });
    P.text(doc, site, L + 4, yy + 12, { size: 8.5, bold: true, width: cw - 8, height: ch - 12, lineBreak: false });
    doc.rect(L + cw, yy, W - cw, ch).fill(COLORS.navy);
    P.text(doc, 'Currency', L + cw + 6, yy + 3, { size: 6.5, color: '#E9DDBE', width: 60, lineBreak: false });
    P.text(doc, 'العملة', L + cw + 6, yy + 1, { size: 6.5, color: '#E9DDBE', width: W - cw - 12, align: 'right', lineBreak: false });
    P.text(doc, cur, L + cw, yy + 9, { size: 13, bold: true, color: COLORS.gold, width: W - cw, height: ch - 9, align: 'center', lineBreak: false });
    y = yy + ch + 6;
  }
  // 15 Oct 2026 (landscape): ONE table for the machines - the regular time and the overtime each with its quantity,
  // rate and amount (what the "Invoice lines" table used to show), then the other columns and the net. Only what does
  // not fit in a column is detailed under it (other additions / deductions, several prices, fuel, adjustments).
  const L = doc.page.margins.left; const W = doc.page.width - L - doc.page.margins.right;
  const newPage = () => doc.page.margins.top + 4;
  const fit = (cols) => { const t = cols.reduce((a, c) => a + c.width, 0); let used = 0; return cols.map((c, i) => { const w = i === cols.length - 1 ? W - used : Math.floor((c.width * W) / t); used += w; return { ...c, width: w }; }); };
  const qtyText = (q, unit) => `${fmt.num(q, 3).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')}${unit ? ` ${UNIT_TEXT[unit] || unit}` : ''}`;
  /** Regular or overtime lines of a machine as one cell group: qty, rate, amount (several rates -> detailed below). */
  const group = (it, types) => {
    const ls = it.lines.filter((l) => types.includes(l.line_type)).map((l) => ({ l, d: F.displayLine(l, it) }));
    if (!ls.length) return { qty: '-', rate: '-', amt: '-', amount: 0, mixed: false, units: [] };
    const prices = [...new Set(ls.map((x) => x.d.unit_price.toFixed(6)))];
    const units = [...new Set(ls.map((x) => x.d.unit))];
    const amount = ls.reduce((a, x) => a + n(x.l.amount), 0);
    const q = ls.reduce((a, x) => a + n(x.d.quantity), 0);
    const mixed = prices.length > 1 || units.length > 1;
    return { qty: mixed ? 'see below' : qtyText(q, units[0]), rate: mixed ? `${prices.length} rates` : fmt.num(ls[0].d.unit_price, ls[0].d.decimals), amt: money(amount, cur), amount, mixed, units, q };
  };
  y = sectionTitle(doc, y, '1. Machines and amounts', 'الآليات والمبالغ');
  const detail = []; // lines shown one by one under the table
  const g = items.map((it) => {
    const reg = group(it, F.REGULAR_LINES); const ot = group(it, ['Overtime']);
    for (const l of it.lines) {
      const isReg = F.REGULAR_LINES.includes(l.line_type); const isOt = l.line_type === 'Overtime';
      if ((isReg && reg.mixed) || (isOt && ot.mixed) || (!isReg && !isOt && !F.SPECIAL_LINES.includes(l.line_type))) detail.push({ it, l });
    }
    return { reg, ot };
  });
  // 4 Nov 2026 (display only, amounts and net are the stored ones, as in the "All invoiced" report): Regular amount =
  // everything the calculation gives for the work (regular lines, minus missing hours / absence / breakdown, plus
  // standby, top-up...), OT, Fuel and Fuel diff. apart, Additions / Deductions = only the adjustments typed in the system.
  const cols = (it) => {
    const a = F.amountSplit(it.lines);
    const adj = it.lines.filter((l) => l.line_type === 'Adjustment').map((l) => Math.round(n(l.amount) * 100));
    const add = adj.filter((x) => x > 0).reduce((s1, x) => s1 + x, 0) / 100;
    const ded = adj.filter((x) => x < 0).reduce((s1, x) => s1 + x, 0) / 100;
    const regular = Math.round((n(it.net_amount) - a.overtime - a.fuel - a.fuelDiff - add - ded) * 100) / 100;
    return { regular, overtime: a.overtime, fuel: a.fuel, fuelDiff: a.fuelDiff, add, ded };
  };
  // 15 Nov 2026 (display only): a monthly machine shows in "Regular hours" the NET hours paid (hours of the base -
  // absence / shortfall / breakdown + offset) x the hourly price, so qty x rate = the regular amount. The base is
  // stored as a fraction of a month: its hours = fraction x divisor x hours per day. When the lines can not be put in
  // hours at ONE hourly price matching the amount (typed hourly price, several months at different prices, lines in
  // days...), the cell stays as before.
  const monthlyHours = (it, regAmt) => {
    if (it.billing_mode !== 'Monthly') return null;
    const calc = F.monthlyCalcOf(it);
    const ls = it.lines.filter((l) => !['Overtime', ...F.SPECIAL_LINES].includes(l.line_type));
    let hours = 0; const prices = [];
    for (const l of ls) {
      const qty = n(l.quantity);
      if (l.line_type === 'MonthlyBase') {
        const m = /^(\d{4}-\d{2})/.exec(String(l.note || ''));
        const c = calc.find((x) => m && x.month === m[1]);
        const D = c ? n(c.divisor ?? c.working_days) : 0;
        const hpd = n((c && c.hours_per_day) ?? (it.rate && it.rate.standard_hours_per_day));
        if (!D || !hpd) return null;
        hours += (Math.round(qty * D * 100) / 100) * hpd; // the fraction is stored with 4 decimals: back to whole base days
        if (qty) prices.push(n(l.unit_price) / D / hpd);
      } else if (l.unit === 'h') {
        const sign = n(l.unit_price) < 0 || (!n(l.unit_price) && n(l.amount) < 0) ? -1 : 1;
        hours += sign * qty;
        if (n(l.unit_price)) prices.push(Math.abs(n(l.unit_price)));
      } else if (qty || n(l.amount)) return null;
    }
    if (!prices.length) return null;
    const H = prices[0];
    if (prices.some((p) => Math.abs(p - H) > 0.006)) return null;
    hours = Math.round(hours * 100) / 100;
    if (Math.abs(hours * H - regAmt) > 0.05) return null;
    return { qty: qtyText(hours, 'h'), rate: fmt.num(H, 2), amt: money(regAmt, cur), amount: regAmt, mixed: false, units: ['h'], q: hours };
  };
  g.forEach((x, i) => { const h = monthlyHours(items[i], cols(items[i]).regular); if (h) x.reg = h; });
  const rows = items.map((it, i) => {
    const a = cols(it); const { reg, ot } = g[i];
    const dnr = it.billing_mode === 'DNR';
    return {
      no: i + 1, m: `${it.equipment_code}\n${mlabel(it)}`, site: it.site_code, bill: dnr ? `DNR (${it.lines.filter((l) => l.line_type === 'DeliveryNote').length})` : it.billing_mode, days: it.worked_days,
      rq: reg.qty, rr: reg.rate, ra: money(a.regular, cur), oq: ot.qty, or: ot.rate, oa: ot.amt,
      fuel: a.fuel ? money(a.fuel, cur) : '-', fd: a.fuelDiff ? money(a.fuelDiff, cur) : '-',
      add: a.add ? money(a.add, cur) : '-', ded: a.ded ? money(a.ded, cur) : '-', net: money(it.net_amount, cur),
      _color: n(it.net_amount) < 0 ? COLORS.red : undefined,
    };
  });
  const tot = (f) => items.reduce((a, it) => a + f(it), 0);
  const ta = (k) => tot((it) => cols(it)[k]);
  // a quantity total only when every machine counts in the same unit (hours with hours)
  const qTotal = (k) => { const gs = g.map((x) => x[k]).filter((x) => x.units.length); const u = [...new Set(gs.flatMap((x) => x.units))]; return gs.length && u.length === 1 && !gs.some((x) => x.mixed) ? qtyText(gs.reduce((a, x) => a + x.q, 0), u[0]) : ''; };
  rows.push({ m: 'Totals', rq: qTotal('reg'), ra: money(ta('regular'), cur), oq: qTotal('ot'), oa: money(ta('overtime'), cur),
    fuel: money(ta('fuel'), cur), fd: money(ta('fuelDiff'), cur), add: money(ta('add'), cur), ded: money(ta('ded'), cur),
    net: money(tot((i) => n(i.net_amount)), cur), _bold: true, _fill: COLORS.soft, _height: 18 });
  const REG = '#EFE7D3'; const OT = '#F7F2E6'; // light bands so the regular / overtime groups read together
  y = P.table(doc, {
    y, rows: rows.map((r) => (r._fill ? r : { ...r, _height: 20 })), rowHeight: 20, headHeight: 34, fontSize: 7.2, onNewPage: newPage,
    columns: fit([
      { key: 'no', en: '#', ar: '', width: 16 }, { key: 'm', en: 'Machine', ar: 'الآلية', width: 96, align: 'left', wrap: true },
      { key: 'site', en: 'Site', ar: 'الموقع', width: 34 }, { key: 'bill', en: 'Billing', ar: 'الأساس', width: 40 }, { key: 'days', en: 'Shifts', ar: 'الشفتات', width: 32 },
      { key: 'rq', en: 'Regular hours', ar: 'الساعات العادية', width: 48 }, { key: 'rr', en: 'Regular hour rate', ar: 'السعر العادي', width: 46, align: 'right' },
      { key: 'ra', en: 'Regular amount', ar: 'المبلغ العادي', width: 60, align: 'right', bold: true },
      { key: 'oq', en: 'OT hours', ar: 'ساعات الإضافي', width: 44 }, { key: 'or', en: 'OT hour rate', ar: 'سعر الإضافي', width: 44, align: 'right' },
      { key: 'oa', en: 'OT hour amount', ar: 'مبلغ الإضافي', width: 56, align: 'right', bold: true },
      { key: 'fuel', en: 'Fuel', ar: 'محروقات', width: 46, align: 'right' }, { key: 'fd', en: 'Fuel diff.', ar: 'فرق محروقات', width: 48, align: 'right' },
      { key: 'add', en: 'Additions', ar: 'إضافات', width: 48, align: 'right' }, { key: 'ded', en: 'Deductions', ar: 'حسومات', width: 50, align: 'right' },
      { key: 'net', en: `Net (${cur})`, ar: 'الصافي', width: 64, align: 'right', bold: true },
    ]),
  });
  let sec = 2;
  if (detail.length) {
    y = sectionTitle(doc, y + 6, `${sec++}. Detail of the regular amount (lines of the calculation)`, 'تفاصيل المبلغ العادي');
    y = P.table(doc, {
      y, rowHeight: 15, headHeight: 24, fontSize: 7.2, onNewPage: newPage,
      columns: fit([{ key: 'm', en: 'Machine', ar: 'الآلية', width: 70 }, { key: 'desc', en: 'Description', ar: 'البيان', width: 330, align: 'left' }, { key: 'qty', en: 'Qty', ar: 'الكمية', width: 60 },
        { key: 'price', en: 'Unit price', ar: 'سعر الوحدة', width: 70, align: 'right' }, { key: 'amount', en: `Amount (${cur})`, ar: 'المبلغ', width: 80, align: 'right', bold: true }]),
      rows: detail.map(({ it, l }) => {
        const d = F.displayLine(l, it);
        return { m: mshort(it), desc: lineDesc(l, it.rate, hide), qty: qtyText(d.quantity, d.unit), price: fmt.num(d.unit_price, d.decimals), amount: money(l.amount, cur), _color: n(l.amount) < 0 ? COLORS.red : undefined };
      }),
    }) + 4;
  }
  const fdItems = items.filter((it) => fuelDiffOf(it));
  if (fdItems.length) {
    y = sectionTitle(doc, y + 4, `${sec++}. Fuel price difference (attached statements)`, 'فروقات أسعار المحروقات');
    y = P.table(doc, { y, rowHeight: 15, headHeight: 24, fontSize: 7.2, onNewPage: newPage,
      columns: fit([{ key: 'm', en: 'Machine', ar: 'الآلية', width: 90 }, { key: 'no', en: 'Statement no.', ar: 'رقم البيان', width: 110 },
        { key: 'l', en: 'Litres', ar: 'الليترات', width: 80 }, { key: 'note', en: 'Basis', ar: 'الأساس', width: 170, align: 'left' }, { key: 'amount', en: 'Amount', ar: 'المبلغ', width: 97, align: 'right' }]),
      rows: fdItems.map((it) => {
        const ls = it.lines.filter((l) => l.line_type === 'FuelPriceDifference');
        return { m: mshort(it), no: it.fuel_invoice_no || (final ? '-' : 'draft'), l: fmt.num(ls.reduce((a, l) => a + n(l.quantity), 0)),
          note: 'Working hours x L/h x (national - base price)', amount: money(fuelDiffOf(it), cur) };
      }) }) + 4;
  }
  const fuelLines = items.flatMap((it) => it.lines.filter((l) => l.line_type === 'Fuel').map((l) => ({ ...l, m: mshort(it), site: it.site_code })));
  if (fuelLines.length) {
    y = sectionTitle(doc, y + 4, `${sec++}. Fuel supplied by the company`, 'المحروقات المسلمة من الشركة');
    y = P.table(doc, { y, rowHeight: 15, headHeight: 24, fontSize: 7.2, onNewPage: newPage,
      columns: fit([{ key: 'm', en: 'Machine', ar: 'الآلية', width: 70 }, { key: 'site', en: 'Site', ar: 'الموقع', width: 50 }, { key: 'note', en: 'Date / receipt', ar: 'التاريخ والإيصال', width: 150, align: 'left' },
        { key: 'qty', en: 'Litres', ar: 'الليترات', width: 60 }, { key: 'price', en: 'Price/L', ar: 'سعر الليتر', width: 70, align: 'right' }, { key: 'amount', en: 'Amount', ar: 'المبلغ', width: 147, align: 'right' }]),
      rows: fuelLines.map((l) => ({ m: l.m, site: l.site, note: l.note || '', qty: fmt.num(l.quantity), price: fmt.num(l.unit_price, 3), amount: money(l.amount, cur), _color: COLORS.red })) }) + 4;
  }
  const adjLines = items.flatMap((it) => it.lines.filter((l) => l.line_type === 'Adjustment').map((l) => ({ ...l, m: mshort(it) })));
  if (adjLines.length) {
    y = sectionTitle(doc, y + 4, `${sec++}. Adjustments`, 'التسويات');
    y = P.table(doc, { y, rowHeight: 15, headHeight: 24, fontSize: 7.2, onNewPage: newPage,
      columns: fit([{ key: 'm', en: 'Machine', ar: 'الآلية', width: 70 }, { key: 'note', en: 'Type: reason', ar: 'النوع والسبب', width: 380, align: 'left' }, { key: 'amount', en: 'Amount', ar: 'المبلغ', width: 97, align: 'right' }]),
      rows: adjLines.map((l) => ({ m: l.m, note: hide.has('reasons') ? String(l.note || '').split(':')[0] : l.note || '', amount: money(l.amount, cur), _color: n(l.amount) < 0 ? COLORS.red : undefined })) }) + 4;
  }
  const sum = (k) => items.reduce((a, i) => a + n(i[k]), 0);
  // the totals on the right, the lessor's receipt on the left of them (same height)
  let ty = y + 6;
  if (ty + 74 > doc.page.height - doc.page.margins.bottom - 14) { doc.addPage(); ty = doc.page.margins.top + 4; }
  drawReceipt(doc, L, ty, W - 290 - 20);
  // deductions in the box = what is deducted from the vendor in the system: fuel issued and adjustments "Deduct from
  // vendor" (and a negative fuel difference); earnings = the rest. Earnings - deductions = the stored net.
  const dedBox = -tot((it) => { const a = cols(it); return Math.min(0, a.fuel) + a.ded + Math.min(0, a.fuelDiff); });
  const netBox = sum('net_amount');
  y = totalsBox(doc, ty, { gross: Math.round((netBox + dedBox) * 100) / 100, deductions: Math.round(dedBox * 100) / 100, net: netBox, currency: cur });
  const approvalNote = b.provisional && b.unapproved_rows
    ? `Includes ${b.unapproved_rows} attendance row(s) NOT approved yet: amounts may change after approval`
    : `Only approved attendance rows are included${ctx.requirePaper ? ', matched with the signed monthly timesheets' : ''}`;
  P.text(doc, `${approvalNote}. Machine invoices: ${[...new Set(items.map((i) => i.invoice_no).filter(Boolean))].join(', ') || '-'}.`,
    doc.page.margins.left, y, { size: 6.8, color: COLORS.muted, width: doc.page.width - 48 });
  drawAuthorisation(doc, doc.y + 6, ctx.sign, items, sec);
}

/** Signatures of the vendor statement: the six roles of the payment certificate (once; the lessor's receipt is next to the totals). */
function drawAuthorisation(doc, y, sg, items, sec) {
  const L = doc.page.margins.left; const W = doc.page.width - L - doc.page.margins.right;
  if (y + 18 + 24 + 6 * 17 + 4 > doc.page.height - doc.page.margins.bottom - 18) { doc.addPage(); y = doc.page.margins.top + 4; }
  y = sectionTitle(doc, y, `${sec}. Authorisation (segregation of duties)`, 'الاعتمادات');
  const sites = [...new Set(items.map((i) => i.site_code).filter(Boolean))].join(', ');
  const roles = [
    [`Prepared by - ${sg.preparedEn}`, 'Compiles the timesheets and this statement'],
    ['Verified by - Plant & Equipment Manager', 'Hours, rate, machine, breakdowns'],
    [`Certified by - ${sg.approverEn}`, `Work done on site${sites.includes(',') ? 's' : ''} ${sites}`.trim()],
    ['Checked by - Cost Control / QS', 'Cost code, budget, contract terms'],
    ['Reviewed by - Accounts Payable', 'Invoice, deductions, taxes, duplicates'],
    ['Approved for payment - Finance Manager', 'Final release per authority matrix'],
  ];
  y = P.table(doc, {
    y, rowHeight: 17, headHeight: 22, fontSize: 7.2, zebra: false,
    // widths in parts of the page width (portrait or landscape)
    columns: [[20, '#', '', 'no'], [165, 'Role', 'الصفة', 'role'], [150, 'Responsibility', 'المسؤولية', 'resp'], [80, 'Name', 'الاسم', 'name'], [80, 'Signature', 'التوقيع', 'sig'], [52, 'Date', 'التاريخ', 'date']]
      .map(([w, en, ar, key]) => ({ key, en, ar, width: Math.floor((w * W) / 547), align: key === 'role' || key === 'resp' ? 'left' : undefined, color: key === 'resp' ? COLORS.muted : undefined })),
    rows: roles.map(([role, resp], i) => ({ no: i + 1, role, resp })),
  });
  return y + 6;
}

/** The lessor's receipt of the net amount: a box with the statement (EN / AR) and name, signature, date. */
function drawReceipt(doc, x, y, w) {
  const h = 70;
  doc.rect(x, y, w, h).lineWidth(0.5).strokeColor(COLORS.grid).stroke();
  doc.rect(x, y, 3, h).fill(COLORS.gold);
  P.text(doc, 'Received by (Lessor)', x + 9, y + 5, { size: 8, bold: true, color: COLORS.navy, width: w / 2, lineBreak: false });
  P.text(doc, 'استلام الجهة المؤجرة', x + w / 2, y + 3, { size: 8, color: COLORS.navy, width: w / 2 - 6, align: 'right', lineBreak: false });
  P.text(doc, 'I confirm receipt of the net amount stated in this statement in full settlement.', x + 9, y + 18, { size: 7, color: COLORS.muted, width: w * 0.6, lineBreak: false });
  P.text(doc, 'أقر باستلام صافي المبلغ المذكور أعلاه', x + w * 0.55, y + 16, { size: 7, color: COLORS.muted, width: w * 0.45 - 6, align: 'right', lineBreak: false });
  const cw = (w - 18) / 3;
  ['Name', 'Signature', 'Date'].forEach((t, i) => {
    const xx = x + 9 + i * cw;
    P.text(doc, `${t}:`, xx, y + 46, { size: 7.5, width: 48, lineBreak: false });
    doc.moveTo(xx + (t === 'Signature' ? 44 : 28), y + 55).lineTo(xx + cw - 10, y + 55).lineWidth(0.6).strokeColor('#888').stroke();
  });
  return y + h;
}

// --------------------------------------------------------------- D5 fuel price difference statement
function drawFuelDiff(doc, ctx, b, it) {
  const cur = b.currency;
  const final = isFinal(b);
  const fd = it.fuel_diff || { days: [], terms: [] };
  let y = P.header(doc, {
    title: 'FUEL PRICE DIFFERENCE STATEMENT', titleAr: 'بيان فروقات أسعار المحروقات', subtitle: ctx.company,
    right: numberBlock(doc, b, final ? it.fuel_invoice_no : null, cur),
  });
  const terms = fd.terms || [];
  y = P.infoGrid(doc, [
    { label: 'Machine', labelAr: 'الآلية', value: `${it.equipment_code} | ${mlabel(it)}` },
    { label: 'Lessor (vendor)', labelAr: 'الجهة المؤجرة', value: it.vendor_name },
    { label: 'Billing period', labelAr: 'فترة المطالبة', value: `${fmt.date(b.start_date)} - ${fmt.date(b.end_date)}` },
    { label: 'Attached to invoice', labelAr: 'ملحق بالفاتورة', value: it.invoice_no || (final ? '-' : 'draft') },
    { label: 'Site', labelAr: 'الموقع', value: `${it.site_code} ${it.site_name || ''}` },
    { label: 'Base fuel price', labelAr: 'السعر الأساسي', value: terms.map((t) => `${fmt.num(t.base_price_per_liter, 3)} from ${fmt.date(t.effective_from)}`).join(' | ') || '-' },
    { label: 'Consumption', labelAr: 'الاستهلاك التقديري', value: terms.map((t) => `${fmt.num(t.liters_per_hour, 2)} L/h`).join(' | ') || '-' },
    { label: 'Currency', labelAr: 'العملة', value: cur },
  ], y, 4);
  P.text(doc, 'Compensation for the increase of the official fuel price: (official price - base price) x litres per working hour x working hours (normal + overtime).', doc.page.margins.left, y, { size: 7.2, color: COLORS.muted, width: doc.page.width - 48 });
  P.text(doc, 'تعويض عن ارتفاع سعر المحروقات الرسمي، ويحسب بضرب الفرق بين السعر الرسمي والسعر الأساسي باستهلاك الآلية في الساعة وبعدد ساعات العمل العادية والإضافية', doc.page.margins.left, doc.y + 2, { size: 7.5, color: COLORS.muted, width: doc.page.width - 48, align: 'right' });
  y = doc.y + 6;
  const days = fd.days || [];
  const split = (d) => (d.regular_hours !== undefined ? { reg: n(d.regular_hours), ot: n(d.overtime_hours) } : null);
  const rows = days.map((d) => ({
    date: fmt.dayDate(d.record_date), reg: split(d) ? fmt.num(split(d).reg) : '-', ot: split(d) && split(d).ot ? fmt.num(split(d).ot) : '-', h: fmt.num(d.hours), lph: fmt.num(d.liters_per_hour), l: fmt.num(d.liters),
    np: fmt.num(d.national_price, 3), bp: fmt.num(d.base_price, 3), diff: fmt.num(d.diff, 3), amount: money(d.amount, cur), _color: n(d.amount) < 0 ? COLORS.red : undefined,
  }));
  const tot = (k) => days.reduce((a, d) => a + n(d[k]), 0);
  rows.push({ date: 'Total', reg: fmt.num(tot('regular_hours')), ot: fmt.num(tot('overtime_hours')), h: fmt.num(tot('hours')), l: fmt.num(tot('liters')), amount: money(fuelDiffOf(it), cur), _bold: true, _fill: COLORS.soft });
  y = P.table(doc, {
    y, rows, rowHeight: 15, headHeight: 26, fontSize: 7.2, onNewPage: () => doc.page.margins.top + 4,
    columns: [
      { key: 'date', en: 'Date', ar: 'التاريخ', width: 56 }, { key: 'reg', en: 'Regular h', ar: 'ساعات عادية', width: 40 },
      { key: 'ot', en: 'OT h', ar: 'إضافي', width: 34 }, { key: 'h', en: 'Total h', ar: 'مجموع الساعات', width: 40 },
      { key: 'lph', en: 'L per hour', ar: 'ليتر لكل ساعة', width: 50 }, { key: 'l', en: 'Litres', ar: 'الليترات', width: 54 },
      { key: 'np', en: 'Official price', ar: 'السعر الرسمي', width: 64, align: 'right' }, { key: 'bp', en: 'Base price', ar: 'السعر الأساسي', width: 64, align: 'right' },
      { key: 'diff', en: 'Difference/L', ar: 'الفرق لليتر', width: 58, align: 'right' }, { key: 'amount', en: `Amount (${cur})`, ar: 'المبلغ', width: 87, align: 'right', bold: true },
    ],
  });
  y += 8;
  const L = doc.page.margins.left; const W = doc.page.width - L - doc.page.margins.right;
  doc.rect(L + W - 290, y, 290, 22).fill(COLORS.navy);
  P.text(doc, `FUEL DIFFERENCE DUE (${cur})`, L + W - 284, y, { size: 9, bold: true, color: COLORS.white, width: 150, height: 22, valign: 'middle', lineBreak: false });
  P.text(doc, money(fuelDiffOf(it), cur), L + W - 140, y, { size: 9.5, bold: true, color: COLORS.white, width: 134, height: 22, valign: 'middle', align: 'right', lineBreak: false });
  y += 30;
  P.text(doc, 'This amount is already included in the machine invoice above; this statement explains it and is not paid separately.', L, y, { size: 6.8, color: COLORS.muted, width: W });
  const sg = ctx.sign;
  signatureRow(doc, doc.y + 10, [[`Prepared by (${sg.preparedEn})`, `إعداد: ${sg.preparedAr}`], [`Approved by (${sg.approverEn})`, `اعتماد: ${sg.approverAr}`], ['Acknowledged by the lessor', 'إقرار ممثل الجهة المؤجرة']]);
}

// --------------------------------------------------------------- D4 summary
function drawSummary(doc, ctx, b, items) {
  const cur = b.currency;
  let y = P.header(doc, { title: 'RENTED EQUIPMENT INVOICES SUMMARY', titleAr: 'ملخص مستحقات الآليات المستأجرة', subtitle: ctx.company, right: numberBlock(doc, b, null, cur, true) });
  y = P.infoGrid(doc, [
    { label: 'Batch', labelAr: 'رقم الدفعة', value: b.provisional ? 'Provisional' : `#${b.eq_batch_id} | v${b.version_number}` },
    { label: 'Status', labelAr: 'الحالة', value: statusText(b) },
    { label: 'Billing period', labelAr: 'فترة المطالبة', value: `${fmt.date(b.start_date)} - ${fmt.date(b.end_date)}` },
    { label: 'Scope', labelAr: 'نطاق الكشف', value: scopeText(b) },
    { label: 'Machines', labelAr: 'عدد الآليات', value: String(new Set(items.map((i) => i.equipment_id)).size) },
    { label: 'Lessors', labelAr: 'الجهات المؤجرة', value: String(new Set(items.map((i) => i.vendor_id)).size) },
    { label: 'Regular / OT hours', labelAr: 'ساعات عادية / إضافي', value: `${fmt.num(items.reduce((a, i) => a + F.hoursSplit(i).regular, 0))} / ${fmt.num(items.reduce((a, i) => a + F.hoursSplit(i).overtime, 0))}` },
    { label: `Net (${cur})`, labelAr: 'صافي المستحق', value: money(items.reduce((a, i) => a + n(i.net_amount), 0), cur) },
  ], y, 4);
  const rows = [];
  const totalsOf = (its) => {
    const s = (k) => its.reduce((a, i) => a + n(i[k]), 0);
    const h = (k) => its.reduce((a, i) => a + F.hoursSplit(i)[k], 0);
    const am = (k) => its.reduce((a, i) => a + F.amountSplit(i.lines)[k], 0);
    return { reg: fmt.num(h('regular')), regA: money(am('regular'), cur), ot: fmt.num(h('overtime')), otA: money(am('overtime'), cur),
      fd: money(its.reduce((a, i) => a + fuelDiffOf(i), 0), cur), gross: money(s('gross_amount'), cur), ded: money(s('deductions_amount'), cur), net: money(s('net_amount'), cur) };
  };
  const vendors = [...new Set(items.map((i) => i.vendor_id))];
  for (const vid of vendors) {
    const its = items.filter((i) => i.vendor_id === vid);
    rows.push({ v: `${its[0].vendor_name}${its[0].vendor_invoice_no ? `  [${its[0].vendor_invoice_no}]` : ''}`, _bold: true, _fill: COLORS.band });
    for (const it of its) {
      const h = F.hoursSplit(it); const a = F.amountSplit(it.lines);
      rows.push({ m: `${it.equipment_code} ${mlabel(it)}`, inv: it.invoice_no || '', site: it.site_code, bill: it.billing_mode, days: it.worked_days,
        reg: fmt.num(h.regular), regA: money(a.regular, cur), ot: fmt.num(h.overtime), otA: money(a.overtime, cur),
        fd: fuelDiffOf(it) ? money(fuelDiffOf(it), cur) : '', gross: money(it.gross_amount, cur), ded: money(it.deductions_amount, cur), net: money(it.net_amount, cur) });
    }
    rows.push({ m: 'Lessor subtotal', ...totalsOf(its), _bold: true, _fill: COLORS.soft });
  }
  rows.push({ v: 'GRAND TOTAL', ...totalsOf(items), _bold: true, _fill: COLORS.bandStrong });
  P.table(doc, {
    y, rows, rowHeight: 15, headHeight: 26, fontSize: 7.2, zebra: false, onNewPage: () => doc.page.margins.top + 4,
    columns: [
      { key: 'v', en: 'Lessor', ar: 'الجهة المؤجرة', width: 110, align: 'left' }, { key: 'm', en: 'Machine', ar: 'الآلية', width: 90, align: 'left' },
      { key: 'inv', en: 'Invoice no.', ar: 'رقم الفاتورة', width: 64 }, { key: 'site', en: 'Site', ar: 'الموقع', width: 38 }, { key: 'bill', en: 'Billing', ar: 'الأساس', width: 44 },
      { key: 'days', en: 'Shifts', ar: 'الشفتات', width: 30 }, { key: 'reg', en: 'Regular h', ar: 'ساعات عادية', width: 40 }, { key: 'regA', en: 'Regular amt', ar: 'مبلغ العادي', width: 60, align: 'right' },
      { key: 'ot', en: 'OT h', ar: 'إضافي', width: 34 }, { key: 'otA', en: 'OT amt', ar: 'مبلغ الإضافي', width: 54, align: 'right' },
      { key: 'fd', en: 'Fuel diff.', ar: 'فرق محروقات', width: 48, align: 'right' },
      { key: 'gross', en: 'Gross', ar: 'الإجمالي', width: 64, align: 'right' }, { key: 'ded', en: 'Deductions', ar: 'الحسومات', width: 57, align: 'right' },
      { key: 'net', en: 'Net', ar: 'الصافي', width: 61, align: 'right', bold: true },
    ],
  });
}

// --------------------------------------------------------------- entry points
async function render(conn, model, opts, user) {
  const ctx = { company: await settings.getString('company_name'), printedAt: businessNow().slice(0, 16), printedBy: user.full_name, requirePaper: await settings.getBool('eq_payroll_requires_paper_match'),
    hide: opts.hide || new Set(), sign: await F.signatories() };
  const { batch: b } = model;
  const items = model.items;
  const landscape = opts.view === 'summary' || opts.view === 'vendor'; // 15 Oct 2026: the vendor statement is landscape
  const doc = P.createDoc({ layout: landscape ? 'landscape' : 'portrait', info: { Title: `Equipment invoice ${opts.view}` } });
  let fileName;
  const tag = b.provisional ? `provisional-${b.start_date}_${b.end_date}` : `batch-${b.eq_batch_id}-v${b.version_number}`;
  if (opts.view === 'machine') {
    const ids = opts.equipmentId ? [opts.equipmentId] : [...new Set(items.map((i) => i.equipment_id))];
    ids.forEach((id, k) => { if (k) doc.addPage(); drawMachine(doc, ctx, b, items.filter((i) => i.equipment_id === id)); });
    const one = opts.equipmentId ? items.find((i) => i.equipment_id === opts.equipmentId) : null;
    fileName = `${one && one.invoice_no ? one.invoice_no : `machine-statement-${one ? one.equipment_code : 'all'}-${tag}`}.pdf`;
  } else if (opts.view === 'vendor') {
    const vids = opts.vendorId ? [opts.vendorId] : [...new Set(items.map((i) => i.vendor_id))];
    vids.forEach((vid, k) => { if (k) doc.addPage(); drawVendor(doc, ctx, b, items.filter((i) => i.vendor_id === vid)); });
    const one = opts.vendorId ? items.find((i) => i.vendor_id === opts.vendorId) : null;
    fileName = `${one && one.vendor_invoice_no ? one.vendor_invoice_no : `vendor-statement-${one ? one.vendor_code : 'all'}-${tag}`}.pdf`;
  } else if (opts.view === 'fueldiff') {
    const fdItems = items.filter((i) => fuelDiffOf(i) && (!opts.equipmentId || i.equipment_id === opts.equipmentId) && (!opts.vendorId || i.vendor_id === opts.vendorId));
    if (!fdItems.length) throw require('../../utils/AppError').notFound('Fuel price difference in this batch');
    fdItems.forEach((it, k) => { if (k) doc.addPage(); drawFuelDiff(doc, ctx, b, it); });
    fileName = `${fdItems.length === 1 && fdItems[0].fuel_invoice_no ? fdItems[0].fuel_invoice_no : `fuel-difference-${tag}`}.pdf`;
  } else {
    drawSummary(doc, ctx, b, items);
    fileName = `equipment-invoices-summary-${tag}.pdf`;
  }
  if (b.provisional && b.unapproved_rows) watermark(doc, 'PROVISIONAL - INCLUDES ROWS NOT APPROVED');
  else if (b.provisional) watermark(doc, 'PROVISIONAL - NOT AN INVOICE');
  else if (b.status === 'Voided' || b.status === 'Replaced') watermark(doc, 'CANCELLED');
  else if (b.status === 'Superseded') watermark(doc, 'OLD CALCULATION - NOT VALID');
  else if (!b.is_finalized) watermark(doc, 'DRAFT - NOT FINAL');
  const unapprovedNote = b.provisional && b.unapproved_rows ? ` | * ${b.unapproved_rows} attendance row(s) not approved yet` : '';
  P.footers(doc, `${ctx.company} | Equipment Flow | printed ${ctx.printedAt} by ${ctx.printedBy}${unapprovedNote}`);
  return { buffer: await P.toBuffer(doc), fileName: fileName.replace(/[^A-Za-z0-9._-]/g, '_') };
}

async function batchPdf(conn, detail, opts, user) {
  const model = await modelFromBatch(conn, detail);
  if (opts.view === 'machine' && opts.equipmentId && !model.items.some((i) => i.equipment_id === opts.equipmentId)) throw require('../../utils/AppError').notFound('Machine in this batch');
  if (opts.view === 'vendor' && opts.vendorId && !model.items.some((i) => i.vendor_id === opts.vendorId)) throw require('../../utils/AppError').notFound('Vendor in this batch');
  if (opts.view === 'fueldiff' && opts.equipmentId && !model.items.some((i) => i.equipment_id === opts.equipmentId)) throw require('../../utils/AppError').notFound('Machine in this batch');
  if (!model.items.length) throw require('../../utils/AppError').notFound('Batch items');
  return render(conn, model, opts, user);
}

async function provisionalPdf(conn, calc, user) {
  const model = await modelFromCalc(conn, calc);
  model.batch.unapproved_rows = calc.unapproved || 0;
  return render(conn, model, { view: calc.kind === 'machine' ? 'machine' : 'vendor', hide: calc.hide }, user);
}

// --------------------------------------------------------------- Excel
async function batchXlsx(conn, detail) {
  const { batch: b, items } = await modelFromBatch(conn, detail);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Equipment Flow';
  const head = (ws, cols) => {
    ws.columns = cols;
    const r = ws.getRow(1);
    r.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    r.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF3B3B3B' } };
    r.alignment = { vertical: 'middle', wrapText: true };
    r.height = 28;
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
  };
  const moneyFmt = b.currency === 'SYP' ? '#,##0' : '#,##0.00';

  const s = wb.addWorksheet('Summary');
  s.addRows([
    ['Equipment invoice batch', `#${b.eq_batch_id} v${b.version_number}`], ['Status', statusText(b)], ['Period', `${b.start_date} to ${b.end_date}`],
    ['Scope', scopeText(b)], ['Currency', b.currency], ['Machines', Number(b.total_equipment)], ['Gross', n(b.total_gross)], ['Deductions', n(b.total_deductions)], ['Net', n(b.total_net)], [],
    ['Vendor', 'Machines', 'Regular h', 'Regular hour amount', 'OT h', 'OT hour amount', 'Gross', 'Deductions', 'Net'],
  ]);
  s.getColumn(1).width = 28; s.getColumn(2).width = 40;
  for (let c = 3; c <= 9; c += 1) s.getColumn(c).width = 16;
  for (const r of [7, 8, 9]) s.getCell(`B${r}`).numFmt = moneyFmt;
  s.getRow(11).font = { bold: true };
  for (const vid of [...new Set(items.map((i) => i.vendor_id))]) {
    const its = items.filter((i) => i.vendor_id === vid);
    const sumH = (k) => Math.round(its.reduce((a, i) => a + F.hoursSplit(i)[k], 0) * 100) / 100;
    const sumA = (k) => its.reduce((a, i) => a + F.amountSplit(i.lines)[k], 0);
    const row = s.addRow([its[0].vendor_name, new Set(its.map((i) => i.equipment_id)).size, sumH('regular'), sumA('regular'), sumH('overtime'), sumA('overtime'),
      its.reduce((a, i) => a + n(i.gross_amount), 0), its.reduce((a, i) => a + n(i.deductions_amount), 0), its.reduce((a, i) => a + n(i.net_amount), 0)]);
    [4, 6, 7, 8, 9].forEach((c) => { row.getCell(c).numFmt = moneyFmt; });
  }

  const m = wb.addWorksheet('Machines');
  // regular time and overtime apart (hours and money), the other lines, then gross / deductions / net
  head(m, [
    { header: 'Vendor', key: 'vendor', width: 26 }, { header: 'Machine', key: 'code', width: 12 }, { header: 'Type / no.', key: 'type', width: 18 },
    { header: 'Site', key: 'site', width: 8 }, { header: 'Billing', key: 'mode', width: 10 }, { header: 'Rows', key: 'rows', width: 7 },
    { header: 'Worked shifts', key: 'days', width: 9 }, { header: 'Regular h', key: 'reg', width: 10 }, { header: 'Regular hour amount', key: 'regA', width: 14 },
    { header: 'OT h', key: 'ot', width: 8 }, { header: 'OT hour amount', key: 'otA', width: 14 }, { header: 'Total work h', key: 'work', width: 10 },
    { header: 'Standby h', key: 'sb', width: 9 }, { header: 'Breakdown h', key: 'bd', width: 10 }, { header: 'Top-up h', key: 'tu', width: 9 },
    { header: 'Other additions', key: 'oth', width: 14 }, { header: 'Other deductions', key: 'odd', width: 14 }, { header: 'Fuel issued', key: 'fuel', width: 13 },
    { header: 'Adjustments', key: 'adj', width: 13 }, { header: 'Fuel price diff.', key: 'fd', width: 14 },
    { header: 'Gross', key: 'gross', width: 14 }, { header: 'Deductions', key: 'ded', width: 14 }, { header: 'Net', key: 'net', width: 14 },
    { header: 'Invoice no.', key: 'inv', width: 16 }, { header: 'Fuel diff. no.', key: 'finv', width: 16 },
  ]);
  const moneyKeys = ['regA', 'otA', 'oth', 'odd', 'fuel', 'adj', 'fd', 'gross', 'ded', 'net'];
  for (const i of items) {
    const hs = F.hoursSplit(i); const a = F.amountSplit(i.lines);
    const r = m.addRow({ vendor: i.vendor_name, code: i.equipment_code, type: mlabel(i), site: i.site_code, mode: i.billing_mode, rows: i.days_recorded, days: i.worked_days,
      reg: hs.regular, regA: a.regular, ot: hs.overtime, otA: a.overtime, work: hs.total, sb: n(i.standby_hours), bd: n(i.breakdown_hours), tu: n(i.topup_hours),
      oth: a.otherAdd, odd: a.otherDed, fuel: a.fuel, adj: a.adjustments, fd: a.fuelDiff, gross: n(i.gross_amount), ded: n(i.deductions_amount), net: n(i.net_amount),
      inv: i.invoice_no || '', finv: i.fuel_invoice_no || '' });
    moneyKeys.forEach((k) => { r.getCell(k).numFmt = moneyFmt; });
  }
  const sumOf = (k) => { const L = m.getColumn(k).letter; return { formula: `SUM(${L}2:${L}${items.length + 1})` }; };
  const sumKeys = ['reg', 'ot', 'work', 'sb', 'bd', 'tu', ...moneyKeys];
  const totalRow = m.addRow({ vendor: 'TOTAL', ...Object.fromEntries(sumKeys.map((k) => [k, sumOf(k)])) });
  totalRow.font = { bold: true };
  moneyKeys.forEach((k) => { totalRow.getCell(k).numFmt = moneyFmt; });

  const l = wb.addWorksheet('Lines');
  head(l, [{ header: 'Machine', key: 'm', width: 12 }, { header: 'Site', key: 's', width: 8 }, { header: 'Line', key: 't', width: 22 }, { header: 'Description', key: 'd', width: 50 },
    { header: 'Qty', key: 'q', width: 10 }, { header: 'Unit', key: 'u', width: 7 }, { header: 'Unit price', key: 'p', width: 12 }, { header: 'Amount', key: 'a', width: 14 }]);
  for (const i of items) for (const ln of i.lines) {
    const d = F.displayLine(ln, i);
    const r = l.addRow({ m: mshort(i), s: i.site_code, t: ln.line_type, d: lineDesc(ln, i.rate), q: d.quantity, u: d.unit, p: d.unit_price, a: n(ln.amount) });
    r.getCell('p').numFmt = d.decimals === 3 ? '#,##0.000' : '#,##0.00';
    r.getCell('a').numFmt = moneyFmt;
  }

  const rw = wb.addWorksheet('Rows');
  head(rw, [{ header: 'Machine', key: 'm', width: 12 }, { header: 'Site', key: 's', width: 8 }, { header: 'Date', key: 'd', width: 12 }, { header: 'Status', key: 'st', width: 11 },
    { header: 'Operator', key: 'o', width: 20 }, { header: 'In', key: 'i', width: 17 }, { header: 'Out', key: 'x', width: 17 }, { header: 'Regular h', key: 'w', width: 9 },
    { header: 'OT h', key: 'ot', width: 7 }, { header: 'Total work h', key: 'tw', width: 9 }, { header: 'Standby h', key: 'sb', width: 9 }, { header: 'Breakdown h', key: 'bd', width: 10 }, { header: 'Break h', key: 'br', width: 8 },
    { header: 'Top-up h', key: 'tu', width: 8 }, { header: 'Meter start', key: 'ms', width: 11 }, { header: 'Meter end', key: 'me', width: 11 }, { header: 'Sheet row', key: 'r', width: 8 }, { header: 'Paper', key: 'p', width: 9 }]);
  const h = (x) => Math.round(n(x) / 60 * 100) / 100;
  for (const i of items) for (const r of i.rows) {
    // a monthly machine has no overtime per day (its overtime is the extra hours of the month, see Lines): only the total
    const mm = F.rowMinutes(r); const mo = i.billing_mode === 'Monthly';
    rw.addRow({ m: mshort(i), s: i.site_code, d: r.record_date, st: r.day_status, o: r.operator_name, i: r.check_in_time, x: r.check_out_time,
      w: mo ? null : h(mm.regular), ot: mo ? null : h(mm.overtime), tw: h(mm.total),
      sb: h(r.standby_minutes), bd: h(r.breakdown_minutes), br: h(r.break_minutes), tu: h(r.topup_minutes), ms: r.meter_start === null ? null : n(r.meter_start), me: r.meter_end === null ? null : n(r.meter_end), r: r.sheet_row_no, p: r.paper_status });
  }

  const fa = wb.addWorksheet('Fuel & Adjustments');
  head(fa, [{ header: 'Machine', key: 'm', width: 12 }, { header: 'Kind', key: 'k', width: 12 }, { header: 'Details', key: 'd', width: 50 }, { header: 'Qty', key: 'q', width: 10 }, { header: 'Unit price', key: 'p', width: 12 }, { header: 'Amount', key: 'a', width: 14 }]);
  for (const i of items) for (const ln of i.lines.filter((x) => x.line_type === 'Fuel' || x.line_type === 'Adjustment' || x.line_type === 'FuelPriceDifference')) {
    const r = fa.addRow({ m: mshort(i), k: ln.line_type, d: ln.note, q: n(ln.quantity), p: n(ln.unit_price), a: n(ln.amount) });
    r.getCell('a').numFmt = moneyFmt;
  }
  const fdDays = items.flatMap((i) => ((i.fuel_diff && i.fuel_diff.days) || []).map((d) => ({ ...d, m: i.equipment_code, s: i.site_code, no: i.fuel_invoice_no })));
  if (fdDays.length) {
    const f = wb.addWorksheet('Fuel difference');
    head(f, [{ header: 'Machine', key: 'm', width: 12 }, { header: 'Site', key: 's', width: 8 }, { header: 'Statement no.', key: 'no', width: 16 }, { header: 'Date', key: 'd', width: 12 },
      { header: 'Regular h', key: 'rh', width: 10 }, { header: 'OT h', key: 'oh', width: 8 }, { header: 'Total h', key: 'h', width: 10 }, { header: 'L per hour', key: 'lph', width: 10 }, { header: 'Litres', key: 'l', width: 10 },
      { header: 'Official price', key: 'np', width: 12 }, { header: 'Base price', key: 'bp', width: 12 }, { header: 'Diff / L', key: 'df', width: 10 }, { header: 'Amount', key: 'a', width: 14 }]);
    for (const d of fdDays) {
      const r = f.addRow({ m: d.m, s: d.s, no: d.no || '', d: d.record_date, rh: d.regular_hours ?? null, oh: d.overtime_hours ?? null, h: d.hours, lph: d.liters_per_hour, l: d.liters, np: d.national_price, bp: d.base_price, df: d.diff, a: d.amount });
      r.getCell('a').numFmt = moneyFmt;
    }
  }
  const dnRows = items.filter((i) => i.billing_mode === 'DNR').flatMap((i) => ((i.rate && i.rate.delivery_notes) || []).map((dn) => ({ ...dn, m: i.equipment_code, s: i.site_code, v: i.vendor_name })));
  if (dnRows.length) {
    const dw = wb.addWorksheet('Delivery notes');
    head(dw, [{ header: 'Vendor', key: 'v', width: 24 }, { header: 'Machine', key: 'm', width: 12 }, { header: 'Site', key: 's', width: 8 }, { header: 'DN no.', key: 'no', width: 14 },
      { header: 'Date', key: 'd', width: 12 }, { header: 'Item', key: 'it', width: 30 }, { header: 'Material', key: 'mat', width: 16 }, { header: 'From', key: 'f', width: 16 },
      { header: 'To', key: 't', width: 16 }, { header: 'Qty', key: 'q', width: 9 }, { header: 'Unit', key: 'u', width: 7 }, { header: 'Unit price', key: 'p', width: 12 }, { header: 'Amount', key: 'a', width: 14 }]);
    for (const dn of dnRows) {
      const r = dw.addRow({ v: dn.v, m: dn.m, s: dn.s, no: dn.dn_number, d: dn.note_date, it: dn.item_name, mat: dn.material || '', f: dn.from_location || '', t: dn.to_location || '',
        q: n(dn.quantity), u: UNIT_TEXT[dn.unit] || dn.unit, p: n(dn.unit_price), a: n(dn.amount) });
      r.getCell('a').numFmt = moneyFmt;
    }
  }
  if ((detail.invoices || []).length) {
    const inv = wb.addWorksheet('Invoice numbers');
    head(inv, [{ header: 'Number', key: 'no', width: 18 }, { header: 'Kind', key: 'k', width: 12 }, { header: 'Vendor', key: 'v', width: 26 }, { header: 'Machine', key: 'm', width: 12 },
      { header: 'Amount', key: 'a', width: 14 }, { header: 'Currency', key: 'c', width: 9 }, { header: 'Issued', key: 'i', width: 18 }]);
    const vname = Object.fromEntries(items.map((i) => [i.vendor_id, i.vendor_name]));
    const mcode = Object.fromEntries(items.map((i) => [i.equipment_id, mshort(i)]));
    for (const x of detail.invoices) {
      const r = inv.addRow({ no: x.invoice_no, k: `${{ Vendor: 'Vendor invoice', Machine: 'Machine invoice', FuelDiff: 'Fuel difference', DebitNote: 'Debit note', CreditNote: 'Credit note' }[x.kind] || x.kind}${x.cancelled ? ' (cancelled)' : ''}`, v: vname[x.vendor_id], m: x.equipment_id ? mcode[x.equipment_id] : '', a: n(x.amount), c: x.currency, i: x.issued_at });
      r.getCell('a').numFmt = moneyFmt;
    }
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = { batchPdf, provisionalPdf, batchXlsx, amountInWords, lineDesc, LINE_LABEL, hideOptions, HIDE_KEYS, monthlyResult, monthlyDaysText };