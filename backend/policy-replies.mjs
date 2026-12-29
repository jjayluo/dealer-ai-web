import { formatUsd } from './shared.mjs';

export const OUT_THE_DOOR_ZIP = '91731';
export const isSupportedOtdZip = zip => zip === OUT_THE_DOOR_ZIP;

export const DEALERSHIP = {
  address: '3490 Valley Blvd, San Gabriel, CA',
  hours: 'We open every day from 10 - 6pm.',
  warranty: 'We may be able to offer an optional three-month dealership warranty for $700 covering the engine, transmission, and battery. I’ll check with my sales manager whether it’s available for this vehicle and can walk you through the coverage.',
  cashDiscount: 200,
  otdZip: OUT_THE_DOOR_ZIP,
  otdTaxRate: 0.10,
  otdTitleFee: 50,
  otdRegistrationFee: 200,
  financeThreshold: 8000,
};

const roundMoney = value => Math.round(value * 100) / 100;
const miles = value => Number.isFinite(Number(value)) ? Number(value).toLocaleString('en-US') : null;
const dateLabel = value => {
  if (!value) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) ? date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : null;
};

export function estimateOutTheDoor({ price, cashDiscount = 0, zip = OUT_THE_DOOR_ZIP } = {}) {
  if (!isSupportedOtdZip(zip) || price === null || price === undefined || price === '' || !Number.isFinite(Number(price)) || Number(price) < 0) return null;
  const vehiclePrice = roundMoney(Number(price));
  const discount = roundMoney(Math.min(vehiclePrice, Math.max(0, Number(cashDiscount) || 0)));
  const discountedPrice = roundMoney(vehiclePrice - discount);
  const tax = roundMoney(discountedPrice * DEALERSHIP.otdTaxRate);
  const total = roundMoney(discountedPrice + tax + DEALERSHIP.otdTitleFee + DEALERSHIP.otdRegistrationFee);
  return {
    zip,
    vehicle_price: vehiclePrice,
    cash_discount: discount,
    discounted_price: discountedPrice,
    tax,
    title: DEALERSHIP.otdTitleFee,
    registration: DEALERSHIP.otdRegistrationFee,
    total,
    test_only: true,
    disclaimer: 'Test estimate only. Final rates and fees must be confirmed by sales.',
  };
}

export function mileageReply(facts, testMode) {
  const notes = [];
  if (facts.mileage_conflict) {
    notes.push('Mileage records conflict or need verification.');
    return { text: 'The mileage records need verification; I’ll check the odometer for you before your visit.', notes };
  }
  const source = facts.mileage_source?.trim();
  const reading = source?.toUpperCase() === 'CARFAX' ? 'The last mileage reported on CARFAX' : 'The mileage on record';
  if (testMode && facts.test_current_mileage !== null && facts.test_current_mileage !== undefined && Number.isFinite(Number(facts.test_current_mileage))) {
    const current = Number(facts.test_current_mileage);
    const parts = [`The current mileage on file is ${miles(current)} miles.`];
    if (facts.mileage !== null && facts.mileage !== undefined && Number.isFinite(Number(facts.mileage))) {
      const reported = dateLabel(facts.mileage_reported_at);
      parts.push(`${reading} was ${miles(facts.mileage)} miles${reported ? ` as of ${reported}` : ''}.`);
    }
    notes.push(`Test-only current mileage used (${miles(current)}). Recorded mileage remains ${facts.mileage !== null && facts.mileage !== undefined && Number.isFinite(Number(facts.mileage)) ? `${miles(facts.mileage)} miles${dateLabel(facts.mileage_reported_at) ? ` as of ${dateLabel(facts.mileage_reported_at)}` : ''}` : 'not available'}. Do not send this draft outside the test environment.`);
    notes.push('Staff must confirm the current odometer before a customer relies on it.');
    return { text: parts.join(' '), notes };
  }
  if (facts.mileage !== null && facts.mileage !== undefined && Number.isFinite(Number(facts.mileage))) {
    const reported = dateLabel(facts.mileage_reported_at);
    notes.push(`Mileage source: ${source || 'unknown'}${reported ? `; reading date ${reported}` : '; reading date not reported'}.`);
    notes.push('Staff must confirm the current odometer; the recorded mileage may have changed.');
    return {
      text: reported
        ? `${reading} was ${miles(facts.mileage)} miles as of ${reported}. I’ll confirm the current reading before your visit.`
        : `${reading} was ${miles(facts.mileage)} miles; the reading date is not reported. I’ll confirm the current reading before your visit.`,
      notes,
    };
  }
  notes.push('No verified mileage reading is on file.');
  return { text: 'I don’t have a verified current mileage reading; I’ll check the odometer for you before your visit.', notes };
}

export function availabilityReply(facts) {
  const status = facts.availability;
  if (status === 'available') return 'It’s currently listed as available. I’ll confirm it for you.';
  if (status === 'sold') return 'It’s currently marked as sold. Let me know if you’d like to look at similar vehicles in stock.';
  if (status === 'pending' || status === 'reserved') return `It’s currently marked as ${status}, so I’ll confirm availability for you.`;
  return 'I’ll check availability for you.';
}

export function accidentAndTitleReply(facts) {
  const parts = [];
  const notes = [];
  if (facts.report_available) {
    parts.push('I can send you the CARFAX report on file.');
    if (facts.accident_count !== null && facts.accident_count !== undefined && Number.isFinite(Number(facts.accident_count))) {
      if (Number(facts.accident_count) === 0) {
        parts.push('The CARFAX report does not report any accidents.');
      } else {
        const summary = facts.accident_summary || `${miles(facts.accident_count)} reported accident/damage event${Number(facts.accident_count) === 1 ? '' : 's'}`;
        parts.push(`The CARFAX report shows: ${summary}.`);
      }
    } else {
      parts.push('I can review the accident history in the CARFAX report with you.');
      notes.push('Accident count is not structured; review the report before making a claim.');
    }
    notes.push('Accident history is based on the CARFAX report on file; do not claim independently verified history.');
  } else {
    parts.push('We don’t have a CARFAX report on file, but I’ll check the vehicle history for you.');
    notes.push('No CARFAX report on file; do not claim accident-free or clean-title status.');
  }
  if (facts.title_status) {
    if (/no title problems|no problem|clean/i.test(facts.title_status)) {
      parts.push(facts.report_available ? 'The CARFAX report shows no title problems.' : `Our title records show: ${facts.title_status}.`);
    } else parts.push(`The title record shows: ${facts.title_status}. I can review it with you.`);
  } else {
    parts.push('I can’t verify the title status from our records; I’ll check it for you.');
  }
  notes.push('Title status is separate from accident history; review both before replying.');
  return { text: parts.join(' '), notes };
}

export function financingReply(facts, question) {
  const price = facts.price_usd === null || facts.price_usd === undefined || facts.price_usd === '' ? null : Number(facts.price_usd);
  const downMatch = question.match(/\$?\s*([\d,]+)\s*(?:down|down payment)/i);
  const down = downMatch ? Number(downMatch[1].replaceAll(',', '')) : null;
  const notes = ['Do not promise approval, a specific APR, term, lease or monthly payment.'];
  if (!Number.isFinite(price)) return { text: 'I can review financing options with you and explain what may be available if you stop by.', notes };
  if (price < DEALERSHIP.financeThreshold) {
    return { text: 'We generally recommend paying in full, though I can go over financing options with you if you’d like.', notes };
  }
  return {
    text: `We offer financing. If you stop by, I can walk you through ${down === null ? 'your down payment options' : `what ${formatUsd(down)} down could look like`} and, with your permission, check your credit. We may have options for buyers with low credit or no SSN, subject to lender requirements and approval.`,
    notes,
  };
}

export function tradeInReply(question) {
  const trade = /\baccord\b/i.test(question) ? 'your Accord' : 'your vehicle';
  return `Yes, we take trade-ins. You can bring ${trade} by anytime we’re open and I can take a look and give you an estimate.`;
}

export function hybridBatteryReply(facts, question) {
  const notes = [];
  if (facts.inspection_conflict) {
    notes.push('Inspection and CARFAX records conflict; sales must review.');
    return { text: 'The inspection and CARFAX records conflict on the hybrid battery; I’ll check with my sales manager before I give you an answer.', notes };
  }
  if (facts.hybrid_battery_status === 'inspected_good') {
    const text = ['Our mechanic recently inspected the hybrid battery and noted it was in good condition.'];
    if (/\breplaced\b/i.test(question)) text.push('I don’t see a battery replacement record; I’ll check for you.');
    notes.push('Hybrid battery statement must be backed by the inspection record; verify before sending.');
    return { text: text.join(' '), notes };
  }
  if (facts.hybrid_battery_status === 'replaced') {
    notes.push('Replacement record required before making this claim.');
    return { text: 'Our records show the hybrid battery was replaced. I can review the service record with you.', notes };
  }
  if (facts.hybrid_battery_status === 'needs_attention') {
    notes.push('Hybrid battery needs attention; sales review required.');
    return { text: 'The hybrid battery needs attention; I can go over the details with you before a visit.', notes };
  }
  notes.push('No verified hybrid battery inspection or replacement record on file.');
  return { text: 'I don’t have a verified hybrid battery inspection or replacement record; I’ll check it for you before you visit.', notes };
}

export function smogAcReply(facts, asksSmog, asksAc) {
  const parts = [];
  const notes = [];
  if (facts.inspection_conflict) {
    return { text: 'The inspection records conflict. I’ll verify the inspection results before I answer.',
      notes: ['Resolve the conflicting inspection records before making a claim.'] };
  }
  if (asksSmog) {
    if (facts.smog_status === 'passed') parts.push('The vehicle passed smog.');
    else if (facts.smog_status === 'not_passed') { parts.push('The smog check is not passed; I can review it with you.'); notes.push('Smog not passed; sales review required.'); }
    else { parts.push('I don’t have a verified smog record; I’ll confirm it for you before you visit.'); notes.push('Smog status is not verified.'); }
    parts.push('If a $100 smog arrangement applies, I’ll confirm what it covers before quoting it.');
    notes.push('Sales must confirm the $100 smog arrangement coverage before quoting.');
  }
  if (asksAc) {
    if (facts.ac_status === 'works') parts.push('The A/C blows cold.');
    else if (facts.ac_status === 'not_working') { parts.push('The A/C needs attention; I can review it with you.'); notes.push('A/C issue recorded; sales review required.'); }
    else { parts.push('I don’t have a verified A/C record; I’ll confirm it for you before you visit.'); notes.push('A/C status is not verified.'); }
  }
  return { text: parts.join(' '), notes };
}

export function locationTestDriveReply(asksLocation, asksTestDrive, proposedTime) {
  const parts = [];
  if (asksLocation) parts.push(`We’re located at ${DEALERSHIP.address}.`);
  if (asksTestDrive && proposedTime) parts.push(`I’ll check ${proposedTime} and confirm the appointment with you.`);
  else if (asksTestDrive) parts.push('Let me know what time works for you, and I can confirm the appointment.');
  parts.push(DEALERSHIP.hours);
  return parts.join(' ');
}

export function bestPriceReply(cash) {
  const parts = ['There may be a little room on price. Come take a look at the car when it’s convenient, and I can work with you on my best price.'];
  if (cash) parts.push(`If you pay cash, we can offer ${formatUsd(DEALERSHIP.cashDiscount)} off. Anything beyond that would need sales approval.`);
  else parts.push('I’ll check with my sales manager about any discount beyond the approved cash offer.');
  return parts.join(' ');
}

export function otdReply(facts, cash, zip) {
  if (!isSupportedOtdZip(zip)) return {
    text: `I’ll verify taxes and fees for ZIP ${zip} before quoting an out-the-door total.`,
    notes: [`No approved estimate for ZIP ${zip}.`],
  };
  const notes = ['Test-only estimate; this is not a binding quote. Sales must confirm final rates and fees.'];
  const price = facts.price_usd === null || facts.price_usd === undefined || facts.price_usd === '' ? null : Number(facts.price_usd);
  if (!Number.isFinite(price)) {
    return { text: `I’ll prepare an itemized out-the-door estimate for ZIP ${OUT_THE_DOOR_ZIP}; final rates and fees must be confirmed.`, notes };
  }
  const estimate = estimateOutTheDoor({ price, cashDiscount: cash ? DEALERSHIP.cashDiscount : 0, zip });
  const lines = [
    `For ZIP ${estimate.zip}, this is a test estimate:`,
    `Vehicle price: ${formatUsd(estimate.vehicle_price)}`,
  ];
  if (estimate.cash_discount) lines.push(`Cash discount: -${formatUsd(estimate.cash_discount)}`, `Discounted vehicle price: ${formatUsd(estimate.discounted_price)}`);
  lines.push(
    `Estimated tax (10%): ${formatUsd(estimate.tax)}`,
    `Title: ${formatUsd(estimate.title)}`,
    `Registration: ${formatUsd(estimate.registration)}`,
    `Estimated out-the-door total: ${formatUsd(estimate.total)}`,
    'This is a test estimate only. I’ll confirm final rates and fees before this is final.',
  );
  return { text: lines.join('\n'), notes, estimate };
}
