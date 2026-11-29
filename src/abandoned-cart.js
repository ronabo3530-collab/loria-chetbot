// ----------------------------------------------------------------------------
//  שחזור עגלות נטושות 🛒 — נועה פונה בוואטסאפ ללקוחות שהשאירו טלפון ולא סיימו הזמנה.
//
//  איך זה עובד:
//   1. כל כמה דקות שואלים את Shopify (Admin GraphQL) מה הצ'קאאוטים הנטושים האחרונים.
//   2. מי שעברה שעה מהנטישה (ABANDONED_CART_DELAY_MIN), השאיר טלפון ולא קנה — נשלחת לו
//      הודעת תבנית (template) מאושרת של Meta, כי זו הדרך היחידה ליזום שיחה.
//   3. מזריעים את ההודעה להיסטוריית השיחה, כך שכשהלקוח עונה — נועה יודעת על מה מדובר
//      וממשיך את השיחה כרגיל (חלון 24 שעות).
//
//  שליחה אמיתית כברירת מחדל. לכיבוי (מצב בדיקה שרק רושם ללוג): ABANDONED_CART_LIVE=false.
//  ⚠️ זיכרון השליחות נשמר בקובץ; בפריסה מחדש ב-Railway הקובץ נמחק, ולכן שולחים רק
//  לעגלות שנטשו בחלון זמן קצר (עד MAX_AGE_MIN) כדי לא לשלוח כפול/ישן.
// ----------------------------------------------------------------------------
import fs from "node:fs";
import { sendWhatsAppTemplate } from "./whatsapp.js";
import { saveTurn, hasHistory } from "./conversations.js";
import { logToSheet } from "./sheets.js";
import { trackSend } from "./delivery.js";

const SHOP = process.env.SHOPIFY_STORE_DOMAIN;
const CLIENT_ID = (process.env.SHOPIFY_CLIENT_ID || "").trim();
const CLIENT_SECRET = (process.env.SHOPIFY_CLIENT_SECRET || "").trim();
const API_VERSION = "2025-10";

const DELAY_MIN = Number(process.env.ABANDONED_CART_DELAY_MIN) || 60; // מתי לשלוח (דקות מהנטישה)
const MAX_AGE_MIN = Number(process.env.ABANDONED_CART_MAX_AGE_MIN) || 180; // אחרי זה כבר לא שולחים
const POLL_MS = 5 * 60 * 1000;
const DRY_RUN = String(process.env.ABANDONED_CART_LIVE ?? "true").toLowerCase() === "false";
const STATE_FILE = process.env.ABANDONED_CART_STATE_FILE || "./abandoned-state.json";

// נוסחי התבניות כפי שהוגשו ל-Meta — משמשים להזרעת היסטוריית השיחה. חייבים להתאים לתבניות.
const renderUrgent = (name, url) =>
  `היי ${name}, זה נועה מ-MILOA 👋\n\n` +
  `שמתי לב שהשארת בעגלה את החזייה המייצבת של miloa ולא סיימת את ההזמנה.\n\n` +
  `רציתי להגיד לך שהמבצע הולך להיגמר בקרוב, ואחריו המחיר יעלה משמעותית (מ-₪169 ל-₪239 לחזייה). כדאי להשלים את ההזמנה עכשיו ולהישאר עם המחיר המוזל ⏰\n\n` +
  `ויש 30 יום ניסיון, אז אפשר להחליף או להחזיר בקלות אם זה לא מתאים.\n\n` +
  `להשלמת ההזמנה:\n${url}\n\n` +
  `אם יש לך שאלה על כל דבר, אני כאן 🙏`;

const renderPlain = (name, url) =>
  `היי ${name}, זה נועה מ-MILOA 👋\n\n` +
  `שמתי לב שהשארת בעגלה את חזיית miloa ולא סיימת את ההזמנה.\n\n` +
  `אם יש לך שאלה על המידה, הבד או ההחזרות, אשמח לעזור כאן בוואטסאפ 🙂 ויש 30 יום ניסיון, אז אפשר להחליף או להחזיר אם זה לא מתאים.\n\n` +
  `להשלמת ההזמנה:\n${url}\n\n` +
  `אני כאן לכל שאלה 🙏`;

// התבנית הראשונה ברצף התזכורות החדש של MILOA (miloa_checkout_reminder_1).
const renderReminder1 = (name, url) =>
  `היי ${name}, זה נועה מ-MILOA 👋\n\n` +
  `שמתי לב שהשארת בעגלה את החזייה המייצבת של miloa ולא סיימת את ההזמנה.\n\n` +
  `להשלמת ההזמנה:\n${url}\n\n` +
  `אם יש לך שאלה על כל דבר, אני כאן 🙏`;

// סדר עדיפויות: הנוסח עם הדחיפות, ואם התבנית עדיין לא מאושרת ב-Meta (שגיאה 404) —
// התבנית הרגילה המאושרת. כך ברגע שהתבנית החדשה מאושרת הבוט עובר אליה לבד.
const TEMPLATES = [
  { name: process.env.ABANDONED_CART_TEMPLATE || "miloa_checkout_reminder_1", render: renderReminder1 },
  { name: "bra_cart_urgent_v2", render: renderUrgent },
  { name: "bra_cart_recovery", render: renderPlain },
];

export const FALLBACK_NAME = "יקרה";

/** שולחת את תזכורת העגלה, ומזריעה את השיחה. מחזירה {template, text}. */
export async function sendCartReminder(phone, name, url) {
  let lastErr;
  for (const t of TEMPLATES) {
    try {
      const apiRes = await sendWhatsAppTemplate(phone, t.name, [name, url]);
      trackSend(apiRes, phone, t.name);
      const text = t.render(name, url);
      saveTurn(
        phone,
        "[הודעת מערכת: הלקוחה נטשה עגלה באתר. נשלחה לה הודעת תזכורת בוואטסאפ עם קישור להשלמת ההזמנה.]",
        text
      );
      logToSheet({ name, phone, userMessage: "[תזכורת עגלה נטושה]", botReply: text });
      return { template: t.name, text };
    } catch (err) {
      lastErr = err;
      if (err.status !== 404) throw err; // fallback רק כשהתבנית לא קיימת / לא מאושרת
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
//  זיכרון שליחות (כדי לא לשלוח פעמיים לאותה עגלה / לאותו מספר)
// ---------------------------------------------------------------------------
export const sentCheckouts = new Set();
export const sentPhones = new Map(); // phone -> timestamp של השליחה האחרונה

try {
  const saved = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  (saved.checkouts ?? []).forEach((id) => sentCheckouts.add(id));
  Object.entries(saved.phones ?? {}).forEach(([p, t]) => sentPhones.set(p, t));
} catch {
  // אין קובץ עדיין — מתחילים נקי
}

export function persistState() {
  try {
    const cutoff = Date.now() - 48 * 60 * 60 * 1000;
    for (const [p, t] of sentPhones) if (t < cutoff) sentPhones.delete(p);
    fs.writeFileSync(
      STATE_FILE,
      JSON.stringify({ checkouts: [...sentCheckouts].slice(-500), phones: Object.fromEntries(sentPhones) })
    );
  } catch (err) {
    console.error("שגיאה בשמירת מצב עגלות נטושות:", err.message);
  }
}

// ---------------------------------------------------------------------------
//  Shopify
// ---------------------------------------------------------------------------
let cachedToken = null;
let tokenExpiresAt = 0;

async function getShopifyToken() {
  if (cachedToken && Date.now() < tokenExpiresAt - 60 * 60 * 1000) return cachedToken;
  const res = await fetch(`https://${SHOP}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    }),
  });
  if (!res.ok) throw new Error(`Shopify token error: ${res.status}`);
  const data = await res.json();
  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + (data.expires_in ?? 86400) * 1000;
  return cachedToken;
}

export async function shopifyGraphQL(query, variables = {}) {
  const token = await getShopifyToken();
  const res = await fetch(`https://${SHOP}/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`Shopify GraphQL error: ${res.status}`);
  const json = await res.json();
  if (json.errors) throw new Error(`Shopify GraphQL: ${JSON.stringify(json.errors).slice(0, 300)}`);
  return json.data;
}

const CHECKOUTS_QUERY = `{
  abandonedCheckouts(first: 50, reverse: true) {
    edges { node {
      id createdAt completedAt abandonedCheckoutUrl
      lineItems(first: 10) { edges { node { title } } }
      customer { firstName email phone }
      billingAddress { firstName phone }
      shippingAddress { firstName phone }
    } }
  }
}`;

const ORDERS_QUERY = `query($q: String!) { orders(first: 1, query: $q) { edges { node { id } } } }`;

const BUYERS_QUERY = `query($after: String) {
  orders(first: 250, after: $after) {
    pageInfo { hasNextPage endCursor }
    edges { node {
      email phone
      customer { email phone }
      shippingAddress { phone }
      billingAddress { phone }
    } }
  }
}`;

// כל מי שהזמין (לפי טלפון/מייל) — כדי לא לשלוח "השלם הזמנה" למי שכבר קנה, גם בצ'קאאוט אחר.
// ⚠️ ההרשאה read_orders מחזירה הזמנות מ-60 הימים האחרונים בלבד.
let buyersCache = null;
export async function fetchBuyers() {
  if (buyersCache && Date.now() - buyersCache.at < 10 * 60 * 1000) return buyersCache;
  const phones = new Set();
  const emails = new Set();
  let after = null;
  do {
    const data = await shopifyGraphQL(BUYERS_QUERY, { after });
    for (const { node } of data.orders.edges) {
      [node.phone, node.customer?.phone, node.shippingAddress?.phone, node.billingAddress?.phone]
        .map(normalizePhone)
        .filter(Boolean)
        .forEach((p) => phones.add(p));
      [node.email, node.customer?.email].filter(Boolean).forEach((e) => emails.add(e.toLowerCase()));
    }
    const pi = data.orders.pageInfo;
    after = pi.hasNextPage ? pi.endCursor : null;
  } while (after);
  buyersCache = { at: Date.now(), phones, emails };
  return buyersCache;
}

export async function hasBought(phone, email) {
  const b = await fetchBuyers();
  return b.phones.has(phone) || (email ? b.emails.has(email.toLowerCase()) : false);
}

export async function hasOrderedSince(email, sinceIso) {
  if (!email) return false;
  const data = await shopifyGraphQL(ORDERS_QUERY, { q: `email:${email} created_at:>=${sinceIso}` });
  return data.orders.edges.length > 0;
}

// ---------------------------------------------------------------------------
//  עזרים
// ---------------------------------------------------------------------------
// ממיר טלפון (05X..., +972..., 972...) לפורמט של וואטסאפ: 972XXXXXXXXX. מחזיר null אם לא תקין.
export function normalizePhone(raw) {
  if (!raw) return null;
  let digits = String(raw).replace(/[^\d]/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("972")) {
    // 9720...? מסירים 0 מיותר אחרי הקידומת
    if (digits[3] === "0") digits = "972" + digits.slice(4);
  } else if (digits.startsWith("0")) {
    digits = "972" + digits.slice(1);
  } else if (digits.length === 9 && digits.startsWith("5")) {
    digits = "972" + digits;
  } else if (!String(raw).trim().startsWith("+")) {
    return null; // לא ברור איזה מדינה — לא מנחשים
  }
  return digits.length >= 10 && digits.length <= 15 ? digits : null;
}

export function pickContact(node) {
  const phone = [node.customer?.phone, node.shippingAddress?.phone, node.billingAddress?.phone]
    .map(normalizePhone)
    // בישראל וואטסאפ רץ על סלולרי (05X, 12 ספרות עם 972). קווי (02/03/04/08/09) לא יקבלו — מדלגים.
    .find((p) => p && (!p.startsWith("972") || /^9725\d{8}$/.test(p)));
  const firstName = (node.customer?.firstName || node.shippingAddress?.firstName || node.billingAddress?.firstName || "")
    .replace(/[\r\n\t]+/g, " ")
    .trim();
  return { phone, firstName, email: node.customer?.email ?? null };
}

// שולחים רק לעגלות שיש בהן את החזייה (בחנות יש גם מוצר ישן של סד נגד נחירות).
const PRODUCT_KEYWORD = process.env.CART_PRODUCT_KEYWORD || "חזיית";
export function hasProduct(node) {
  return (node.lineItems?.edges ?? []).some((e) => (e.node?.title || "").includes(PRODUCT_KEYWORD));
}

// ---------------------------------------------------------------------------
//  הסריקה
// ---------------------------------------------------------------------------
async function scanOnce() {
  const data = await shopifyGraphQL(CHECKOUTS_QUERY);
  const now = Date.now();
  let candidates = 0;

  for (const { node } of data.abandonedCheckouts.edges) {
    if (node.completedAt || sentCheckouts.has(node.id) || !node.abandonedCheckoutUrl || !hasProduct(node)) continue;

    const ageMin = (now - new Date(node.createdAt).getTime()) / 60000;
    if (ageMin < DELAY_MIN || ageMin >= MAX_AGE_MIN) continue;

    const { phone, firstName, email } = pickContact(node);
    if (!phone) continue;

    candidates++;
    // לא כותבים לאותו מספר פעמיים ביממה, ולא מפריעים למי שכבר משוחחת עם נועה.
    const lastSent = sentPhones.get(phone);
    if (hasHistory(phone) || (lastSent && now - lastSent < 24 * 60 * 60 * 1000)) {
      sentCheckouts.add(node.id);
      continue;
    }
    // אם כבר הזמין (בצ'קאאוט אחר) מאז — לא צריך תזכורת.
    if ((await hasBought(phone, email)) || (await hasOrderedSince(email, node.createdAt))) {
      sentCheckouts.add(node.id);
      continue;
    }

    const name = firstName || FALLBACK_NAME;

    if (DRY_RUN) {
      // ללא מספר מלא בלוג — פרטיות
      console.log(`🧪 [DRY RUN] הייתי שולח תזכורת עגלה ל-***${phone.slice(-4)} (${name}), גיל עגלה ${Math.round(ageMin)} דק'`);
      continue; // לא מסמנים כנשלח, כדי שיופיע שוב בסריקה הבאה בבדיקה
    }

    sentCheckouts.add(node.id);
    sentPhones.set(phone, now);
    persistState();
    try {
      const { template } = await sendCartReminder(phone, name, node.abandonedCheckoutUrl);
      console.log(`🛒 נשלחה תזכורת עגלה נטושה ל-***${phone.slice(-4)} (${template})`);
    } catch (err) {
      console.error(`❌ כשל בשליחת תזכורת עגלה ל-***${phone.slice(-4)}:`, err.message);
    }
  }

  if (DRY_RUN) console.log(`🧪 [DRY RUN] סריקת עגלות נטושות הסתיימה — ${candidates} מועמדות בחלון הזמן`);
}

export function startAbandonedCartRecovery() {
  if (!SHOP || !CLIENT_ID || !CLIENT_SECRET) {
    console.log("ℹ️ שחזור עגלות נטושות כבוי (חסרים משתני Shopify)");
    return;
  }
  console.log(
    `🛒 שחזור עגלות נטושות פעיל — ${DRY_RUN ? "מצב בדיקה (DRY RUN, לא שולח)" : "מצב חי"}, ` +
      `שליחה אחרי ${DELAY_MIN} דק', תבנית: ${TEMPLATES[0].name}`
  );

  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await scanOnce();
    } catch (err) {
      console.error("שגיאה בסריקת עגלות נטושות:", err.message);
    } finally {
      running = false;
    }
  };

  setTimeout(tick, 30 * 1000);
  setInterval(tick, POLL_MS);
}
