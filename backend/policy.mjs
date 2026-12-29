import { formatUsd } from './shared.mjs';
import {
  DEALERSHIP,
  OUT_THE_DOOR_ZIP,
  accidentAndTitleReply,
  availabilityReply,
  bestPriceReply,
  estimateOutTheDoor,
  financingReply,
  hybridBatteryReply,
  isSupportedOtdZip,
  locationTestDriveReply,
  mileageReply,
  otdReply,
  smogAcReply,
  tradeInReply,
} from './policy-replies.mjs';

export { DEALERSHIP, OUT_THE_DOOR_ZIP, isSupportedOtdZip, estimateOutTheDoor };

const otdTopic = /out[- ]?the[- ]?door|\botd\b|total (?:price|cost)|after[- ]tax(?:es)?\b|\b(?:with|including|plus|before and after) (?:sales )?tax(?:es)?\b|\btax(?:es)? and fees\b|\bhow much (?:is|are|would) (?:the )?(?:sales )?tax(?:es)?\b|^\s*(?:sales )?tax(?:es)?[?.!\s]*$|estimated total|落地价|税后价|含税价|出门价|全包价/i;
const listedPriceTopic = /\bprice\b|\bhow much (?:is|for) (?:it|this|the car)\b|\b(?:what|how much) (?:does|would|will) (?:it|this(?: (?:car|vehicle))?|the (?:car|vehicle)) cost\b(?!\s+(?:to|per))|\bwhat(?:['’]s| is) the (?:asking\b|cost\b(?!\s+(?:of|to|for)))|\b(?:what|how much) are you asking(?:\s+for\s+(?:it|this|the car))?\s*(?:[?.!,]|$)|^\s*(?:asking|cost)\s*[?.!]*\s*$|多少钱|什么价|车价(?:是)?多少|售价(?:是)?多少|标价(?:是)?多少|^\s*(?:价格|售价|标价)[？?！!。\s]*$/i;
const visitTopic = /test[- ]?drive|come in|visit|appointment|试驾|到店|看车|约看|预约/i;
const slotPattern = /\b(?:(?:next |this )?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|today|tomorrow)(?:\s+(?:at\s+)?\d{1,2}(?::\d{2})?(?:\s*[ap]\.?m\.?)?)?\b|\b(?:at\s+\d{1,2}(?::\d{2})?(?:\s*[ap]m)?|\d{1,2}(?::\d{2})?\s*[ap]m)\b/i;

function cashPreference(text) {
  if (/\b(?:no|not|without|instead of|rather than|can't|cannot|won't|don['’]t)\s+(?:(?:be|pay|paying|use|using|have|in|with|any)\s+)*cash\b|不(?:付|用)?现金/i.test(text)) return false;
  if (/\bcash\s+(?:is(?:n['’]t| not)|won['’]t|is off)|\b(?:pay(?:ing)? by card|financ(?:e|ing))\s+(?:instead|rather)|不是现金|不用现金/i.test(text)) return false;
  if (/\bcash\b|现金/i.test(text)) return true;
  if (/\b(?:financing|finance it|pay by card)\b|贷款|分期|刷卡/i.test(text)) return false;
  return undefined;
}

function quoteZip(text) {
  return text.match(/\b(?:zip(?:\s*code)?\s*(?:is\s+|[:#]\s*)?|(?:for|in|to|otd))\s*(\d{5})\b/i)?.[1]
    ?? text.match(/^\s*(\d{5})(?:[?!.,\s]|$)/)?.[1];
}

export function policyReply({ vehicleFacts = {}, question = '', history = [], testMode = process.env.DEALER_AI_TEST_MODE === '1' } = {}) {
  const q = String(question || '').trim().toLowerCase();
  if (!q.trim()) return null;
  const facts = vehicleFacts || {};
  const draft = [];
  const notes = [];
  const intents = [];
  const adds = value => { if (value && !draft.includes(value)) draft.push(value); };
  const addNotes = values => { for (const note of values || []) if (note && !notes.includes(note)) notes.push(note); };

  const recent = history.slice(-8).toReversed();
  const buyers = recent.filter(turn => turn.direction === 'inbound').map(turn => turn.body);
  const followUp = /^(?:what about|how about|and\b|what if|instead\b|那)|^(?:if I (?:pay|use) cash|cash|现金)[?.!\s]*$/i.test(q) || /^\s*\d{5}\s*[?.!]?\s*$/.test(q);
  const previousTopic = recent.find(turn => otdTopic.test(turn.body) || listedPriceTopic.test(turn.body) || visitTopic.test(turn.body));
  const explicitCash = cashPreference(q);
  const cash = explicitCash ?? (followUp && buyers.map(cashPreference).find(value => value !== undefined)) ?? false;
  const zip = quoteZip(q) ?? ((followUp || otdTopic.test(q)) ? buyers.map(quoteZip).find(Boolean) : undefined) ?? OUT_THE_DOOR_ZIP;
  const asksOtd = otdTopic.test(q) || new RegExp(`\\b${OUT_THE_DOOR_ZIP}\\b`).test(q) || (followUp && otdTopic.test(previousTopic?.body || ''));
  if (asksOtd) {
    intents.push('out_the_door');
    const result = otdReply(facts, cash, zip);
    adds(result.text); addNotes(result.notes);
  }
  const asksRegistration = /(registration|上牌|注册|登记)/i.test(q) && /(own|myself|handle|self|自己|本人|自行)/i.test(q);
  const asksFinancing = /(financ|loan|credit|down payment|apr|monthly payment|贷款|分期|融资|月供|首付|利率|车贷|信用)/i.test(q);
  const asksTrade = /(trade[- ]?in|置换|以旧换新|旧车抵扣)/i.test(q);
  const asksHybrid = /(hybrid battery|混动电池|动力电池|电池健康|电池状态)/i.test(q);
  const asksSmog = /(smog|尾气|排放)/i.test(q);
  const asksAc = /(a\/c|air condition|air conditioning|空调|制冷)/i.test(q);
  const asksWarranty = /(warranty|保修|质保)/i.test(q);
  const asksLocation = /(where|located|location|address|在哪|哪里|地址|位置|怎么去)/i.test(q);
  const time = question.match(slotPattern)?.[0];
  const asksTestDrive = visitTopic.test(q) || (time && visitTopic.test(previousTopic?.body || ''));
  const proposedTime = time || (followUp && asksTestDrive ? buyers.map(text => text.match(slotPattern)?.[0]).find(Boolean) : null);
  const asksBestPrice = /\b(?:best price|negotiable|discounts?|deal)\b/i.test(q) || /(?:最低价|优惠|便宜|讲价|砍价|折扣|少点)/i.test(q) || (cash && followUp && !asksOtd);
  if (!asksOtd && !asksBestPrice && listedPriceTopic.test(q)) {
    intents.push('listed_price');
    adds(Number.isFinite(facts.price_usd) ? `The listed price is ${formatUsd(facts.price_usd)} before taxes and fees.` : 'I’ll confirm the listed price for you.');
  }

  if (asksRegistration) {
    intents.push('registration');
    adds('Our dealership normally handles title and registration. I can ask my manager whether there’s any flexibility for your purchase.');
  }
  if (asksFinancing) {
    intents.push('financing');
    const result = financingReply(facts, q);
    adds(result.text); addNotes(result.notes);
  }
  if (asksTrade) {
    intents.push('trade_in');
    adds(tradeInReply(q));
  }
  if (asksHybrid) {
    intents.push('hybrid_battery');
    const result = hybridBatteryReply(facts, q);
    adds(result.text); addNotes(result.notes);
  }
  if (asksSmog || asksAc) {
    intents.push('smog_ac');
    const result = smogAcReply(facts, asksSmog, asksAc);
    adds(result.text); addNotes(result.notes);
  }
  if (asksWarranty) {
    intents.push('warranty');
    adds(DEALERSHIP.warranty);
    addNotes(['Sales manager must confirm warranty availability and coverage before it is promised.']);
  }
  if (asksTestDrive && facts.availability === 'sold') {
    intents.push('availability');
    adds(availabilityReply(facts));
    addNotes(['This vehicle is sold. Do not offer a test drive for it.']);
    if (asksLocation) adds(locationTestDriveReply(true, false));
  } else if (asksLocation || asksTestDrive) {
    intents.push('location_test_drive');
    adds(locationTestDriveReply(asksLocation, asksTestDrive, proposedTime));
    addNotes(['Sales must confirm the appointment time; do not mark a test drive as booked.']);
  }
  if (asksBestPrice && !asksOtd) {
    intents.push('best_price');
    adds(bestPriceReply(cash));
    if (cash && Number.isFinite(facts.price_usd)) {
      const quote = estimateOutTheDoor({ price: facts.price_usd, cashDiscount: DEALERSHIP.cashDiscount });
      adds(`The discounted vehicle price is ${formatUsd(quote.discounted_price)} before taxes and fees.`);
    }
    addNotes(['Only the approved $200 cash offer may be offered in a draft; anything beyond goes to sales.']);
  }

  const asksAvailability = /(still available|available|in stock|still have|still there|还在吗|还在不在|还在售|还在卖|有没有在卖|在不在卖|在卖吗|可售|在售|现车|有货|卖了吗|有没有车)/i.test(q);
  if (asksAvailability) {
    intents.push('availability');
    adds(availabilityReply(facts));
    addNotes(['Staff must verify current availability before the customer travels.']);
  }

  const asksVin = /(\bvin\b|车架号|车架号码)/i.test(q);
  const asksMiles = /(mile|miles|mileage|odometer|里程|公里|跑了多少|多少迈|开了多少)/i.test(q);
  if (asksVin || asksMiles) {
    intents.push('vin_mileage');
    if (asksVin) adds(facts.vin ? `The VIN on file is ${facts.vin}.` : 'I don’t have a VIN on file; I’ll confirm it for you.');
    if (asksMiles) {
      const result = mileageReply(facts, testMode);
      adds(result.text); addNotes(result.notes);
    }
  }

  const asksHistory = /(carfax|accident|damage|title|history|clean title|事故|碰撞|损伤|维修|保养|维护|召回|产权|车主|报告|历史|记录)/i.test(q);
  if (asksHistory) {
    intents.push('history_title');
    const result = accidentAndTitleReply(facts);
    adds(result.text); addNotes(result.notes);
  }

  if (!intents.length) return null;
  addNotes(['Review this draft before sending.']);
  return {
    draft: draft.join('\n\n').slice(0, 4000),
    verification_notes: notes,
    provider: 'policy',
    model: 'dealership-policy',
    intents,
  };
}
