// ----------------------------------------------------------------------------
//  שחזור עגלות נטושות 🛒 — נועה פונה בוואטסאפ ללקוחות שהשאירו טלפון ולא סיימו הזמנה.
//
//  איך זה עובד — רצף של 3 תזכורות:
//   1. כל כמה דקות שואלים את Shopify (Admin GraphQL) מה הצ'קאאוטים הנטושים האחרונים.
//   2. לכל עגלה (עם טלפון, עם החזייה, שלא הושלמה ושהלקוחה לא קנתה):
//        תזכורת 1 — שעה מהנטישה   (miloa_checkout_reminder_1)
//        תזכורת 2 — 24 שעות       (miloa_checkout_reminder_2, דחיפות + מחיר שעולה)
//        תזכורת 3 — 48 שעות       (miloa_checkout_reminder_3, 10% הנחה נוספת, קוד miloa10)
//      כל אחת היא הודעת תבנית (template) מאושרת של Meta — הדרך היחידה ליזום שיחה.
//   3. הרצף נעצר מיד כשהלקוחה עונה, קונה, או משלימה את ההזמנה.
//   4. מזריעים כל הודעה להיסטוריית השיחה, כך שכשהלקוחה עונה — נועה יודעת על מה מדובר.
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
const MAX_AGE_MIN = Number(process.env.ABANDONED_CART_MAX_AGE_MIN) || 14 * 60; // אחרי זה כבר לא שולחים תזכורת 1
const POLL_MS = 5 * 60 * 1000;
const DRY_RUN = String(process.env.ABANDONED_CART_LIVE ?? "true").toLowerCase() === "false";
const STATE_FILE = process.env.ABANDONED_CART_STATE_FILE || "./abandoned-state.json";

// ---------------------------------------------------------------------------
//  שעות שליחה: לא שולחים הודעות שיווק בלילה ובשבת (שעון ישראל).
//  א׳–ה׳ 09:00–21:00, ו׳ 09:00–13:00, שבת — לא. כבוי עם ABANDONED_CART_QUIET_HOURS=off.
// ---------------------------------------------------------------------------
export function inSendWindow(nowMs = Date.now()) {
  if (String(process.env.ABANDONED_CART_QUIET_HOURS || "").toLowerCase() === "off") return true;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Jerusalem",
    weekday: "short",
    hour: "numeric",
    hourCycle: "h23",
  }).formatToParts(new Date(nowMs));
  const day = parts.find((x) => x.type === "weekday")?.value;
  const hour = Number(parts.find((x) => x.type === "hour")?.value);
  if (day === "Sat") return false;
  if (day === "Fri") return hour >= 9 && hour < 13;
  return hour >= 9 && hour < 21;
}

// בקשת הסרה מרשימת התפוצה ("הסר", "stop"...). הודעה קצרה בלבד, כדי לא לזהות בטעות שאלה רגילה.
export function isOptOutRequest(text) {
  const t = String(text || "").trim().toLowerCase().replace(/[.!"'״׳]/g, "");
  if (t.length > 25) return false;
  return /(^|\s)(הסר|הסירי|הסירו|תסיר|תסירי|הסרה|הפסק|הפסיקי|תפסיקו|תפסיקי|stop|unsubscribe|remove)(\s|$)/.test(t);
}

// נוסחי התבניות כפי שהוגשו ל-Meta — משמשים להזרעת היסטוריית השיחה. חייבים להתאים לתבניות.
const renderReminder1 = (name, url) =>
  `היי ${name}, זה נועה מ-MILOA 👋\n\n` +
  `שמתי לב שהשארת בעגלה את החזייה המייצבת של miloa ולא סיימת את ההזמנה.\n\n` +
  `להשלמת ההזמנה:\n${url}\n\n` +
  `אם יש לך שאלה על כל דבר, אני כאן 🙏`;

const renderReminder2 = (name, url) =>
  `דחוף ${name}!\n\n` +
  `רציתי להגיד לך שהמבצע על החזייה המייצבת הולך להיגמר בקרוב ⏳ ואחריו המחיר יעלה משמעותית (מ-₪169 ל-₪239 לחזייה). ` +
  `כדאי להשלים את ההזמנה עכשיו ולהישאר עם המחיר המוזל ⏰\n\n` +
  `אז תצטרפי למעל 12,000 ישראליות מרוצות ותנסי אותה.\n\n` +
  `ויש 30 יום ניסיון, אז אם זה לא מתאים לך את תקבלי את כל כספך בחזרה.\n\n` +
  `להשלמת ההזמנה:\n${url}\n\n` +
  `אם יש לך שאלה על כל דבר, אני כאן 🙏`;

const renderReminder3 = (_name, url) =>
  `קיבלת 10% הנחה נוספים! 🎁\n\n` +
  `רק רציתי לתת לך מתנה ממני: 10% הנחה נוספים, על ה-30% הנחה שכבר יש.\n\n` +
  `אבל רק מעדכנת, הקוד תקף ל-12 שעות וההנחה נגמרת בעוד 24 שעות! ⏰\n\n` +
  `קוד: miloa10\n\n` +
  `קישור להזמנה שלי:\n${url}\n\n` +
  `אז תמהרי כדי לא לפספס!\n\n` +
  `אם יש לך עוד שאלות, אני כאן 🙏`;

const MIN = (envName, def) => Number(process.env[envName]) || def;

// שלבי הרצף. minAge = מתי (בדקות מהנטישה) שולחים; window = כמה זמן אחרי זה עדיין מותר לשלוח.
// שימו לב: בתבנית 3 יש משתנה אחד בלבד (הקישור), בשתיים הראשונות שניים (שם, קישור).
const STAGES = [
  {
    n: 1,
    template: process.env.ABANDONED_CART_TEMPLATE || "miloa_checkout_reminder_1",
    minAge: DELAY_MIN,
    window: MAX_AGE_MIN - DELAY_MIN,
    params: (name, url) => [name, url],
    render: renderReminder1,
    seed: "[הודעת מערכת: הלקוחה נטשה עגלה באתר. נשלחה לה הודעת תזכורת בוואטסאפ עם קישור להשלמת ההזמנה.]",
  },
  {
    n: 2,
    template: "miloa_checkout_reminder_2",
    minAge: MIN("ABANDONED_CART_STAGE2_MIN", 24 * 60),
    window: 36 * 60, // חלון רחב: מאפשר לחכות לסוף שבת / לילה
    params: (name, url) => [name, url],
    render: renderReminder2,
    seed: "[הודעת מערכת: הלקוחה לא השלימה את ההזמנה. נשלחה לה תזכורת שנייה בוואטסאפ: המבצע עומד להסתיים והמחיר יעלה.]",
  },
  {
    n: 3,
    template: "miloa_checkout_reminder_3",
    minAge: MIN("ABANDONED_CART_STAGE3_MIN", 48 * 60),
    window: 48 * 60,
    params: (_name, url) => [url],
    render: renderReminder3,
    seed: "[הודעת מערכת: הלקוחה עדיין לא השלימה את ההזמנה. נשלחה לה תזכורת שלישית בוואטסאפ עם 10% הנחה נוספת בקוד miloa10, בתוקף ל-12 שעות.]",
  },
];

export const FALLBACK_NAME = "יקרה";

/**
 * הזרעת הקשר לשיחה כשהתזכורת נשלחה על ידי שירות האוטומציות החיצוני (לא על ידי הבוט):
 * מחזיר {user, bot} שמתארים לנועה איזו הודעה נשלחה ללקוחה, או null אם אין.
 */
export function reminderSeed(step, name, url) {
  const stage = STAGES.find((x) => x.n === Number(step));
  if (!stage) return null;
  return { user: stage.seed, bot: stage.render(name || FALLBACK_NAME, url || "") };
}

/** שולחת תזכורת עגלה (שלב 1-3), ומזריעה את השיחה. מחזירה {template, text}. */
export async function sendCartReminder(phone, name, url, stageNo = 1) {
  const stage = STAGES.find((x) => x.n === stageNo);
  if (!stage) throw new Error(`שלב תזכורת לא קיים: ${stageNo}`);
  const apiRes = await sendWhatsAppTemplate(phone, stage.template, stage.params(name, url));
  trackSend(apiRes, phone, stage.template, `cart-${stage.n}`);
  const text = stage.render(name, url);
  saveTurn(phone, stage.seed, text);
  logToSheet({ name, phone, userMessage: `[תזכורת עגלה נטושה ${stage.n}/${STAGES.length}]`, botReply: text });
  return { template: stage.template, text };
}

// ---------------------------------------------------------------------------
//  זיכרון שליחות (כדי לא לשלוח פעמיים, ולדעת באיזה שלב של הרצף כל עגלה נמצאת)
//   sentCheckouts — עגלות שסיימנו איתן (סיום הרצף / קנתה / התעלמנו)
//   carts         — checkoutId -> { phone, stage: כמה תזכורות כבר נשלחו, at }
//   repliedPhones — מי שענתה לנו: לא שולחים לה עוד תזכורות
//   sentPhones    — phone -> זמן השליחה האחרונה
// ---------------------------------------------------------------------------
export const sentCheckouts = new Set();
export const sentPhones = new Map();
export const carts = new Map();
export const repliedPhones = new Set();
export const optedOut = new Set(); // ביקשו הסרה — לא שולחים להן הודעות שיווק לעולם
const BOOT_AT = Date.now();
let FRESH_STATE = false; // true = אין קובץ מצב (פריסה חדשה): לא יודעים למי כבר שלחנו

try {
  const saved = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  (saved.checkouts ?? []).forEach((id) => sentCheckouts.add(id));
  Object.entries(saved.phones ?? {}).forEach(([p, t]) => sentPhones.set(p, t));
  Object.entries(saved.carts ?? {}).forEach(([id, c]) => carts.set(id, c));
  (saved.replied ?? []).forEach((p) => repliedPhones.add(p));
  (saved.optedOut ?? []).forEach((p) => optedOut.add(p));
} catch {
  FRESH_STATE = true; // אין קובץ — מתחילים נקי, ובזהירות (ראו scanOnce)
}

export function persistState() {
  try {
    const cutoff = Date.now() - 6 * 24 * 60 * 60 * 1000;
    for (const [p, t] of sentPhones) if (t < cutoff) sentPhones.delete(p);
    for (const [id, c] of carts) if (c.at < cutoff) carts.delete(id);
    fs.writeFileSync(
      STATE_FILE,
      JSON.stringify({
        checkouts: [...sentCheckouts].slice(-1000),
        phones: Object.fromEntries(sentPhones),
        carts: Object.fromEntries(carts),
        replied: [...repliedPhones].slice(-2000),
        optedOut: [...optedOut],
      })
    );
  } catch (err) {
    console.error("שגיאה בשמירת מצב עגלות נטושות:", err.message);
  }
}

/** לקוחה ביקשה הסרה — נשמר לצמיתות. */
export function optOut(phone) {
  if (!phone) return;
  optedOut.add(phone);
  persistState();
}

/** לקוחה כתבה לנו — עוצרים את שאר התזכורות שלה. */
export function markCustomerReplied(phone) {
  if (!phone || repliedPhones.has(phone)) return;
  repliedPhones.add(phone);
  persistState();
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
  abandonedCheckouts(first: 100, reverse: true) {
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
export async function fetchBuyers(fresh = false) {
  if (!fresh && buyersCache && Date.now() - buyersCache.at < 10 * 60 * 1000) return buyersCache;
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

export async function hasBought(phone, email, fresh = false) {
  const b = await fetchBuyers(fresh);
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
    .replace(/\s+/g, " ") // ווטסאפ לא מקבלת שורות חדשות/טאבים/רווחים כפולים בפרמטר
    .trim()
    .slice(0, 30);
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
export async function scanOnce() {
  const now = Date.now();
  // בלילה ובשבת לא שולחים (בבדיקה DRY RUN כן סורקים, רק לוג).
  if (!DRY_RUN && !inSendWindow(now)) return;
  const data = await shopifyGraphQL(CHECKOUTS_QUERY);
  let candidates = 0;

  for (const { node } of data.abandonedCheckouts.edges) {
    if (node.completedAt || sentCheckouts.has(node.id) || !node.abandonedCheckoutUrl || !hasProduct(node)) continue;

    const ageMin = (now - new Date(node.createdAt).getTime()) / 60000;
    const rec = carts.get(node.id);
    let idx = rec?.stage ?? 0; // כמה תזכורות כבר נשלחו = האינדקס של התזכורת הבאה

    // מדלגים על שלבים שהחלון שלהם כבר נסגר (רק אם הרצף כבר התחיל; בלי רשומה לא מנחשים).
    while (idx < STAGES.length && ageMin >= STAGES[idx].minAge + STAGES[idx].window) {
      if (!rec) break;
      idx++;
    }
    if (idx >= STAGES.length) {
      sentCheckouts.add(node.id);
      continue;
    }
    const stage = STAGES[idx];
    if (!rec && ageMin >= stage.minAge + stage.window) {
      sentCheckouts.add(node.id); // עגלה ישנה בלי היסטוריית שליחה — לא שולחים (מניעת כפילויות)
      continue;
    }
    if (ageMin < stage.minAge) continue; // עוד לא הגיע הזמן

    const { phone, firstName, email } = pickContact(node);
    if (!phone) continue;

    candidates++;
    // לא ממשיכים ברצף למי שענתה לנו או ביקשה הסרה.
    if (repliedPhones.has(phone) || optedOut.has(phone)) {
      sentCheckouts.add(node.id);
      continue;
    }
    const lastSent = sentPhones.get(phone);
    if (stage.n === 1) {
      // פריסה חדשה (אין קובץ מצב): עגלה שכבר הייתה בת שעה+ כשהשרת עלה — ייתכן שהתזכורת כבר נשלחה
      // מהמופע הקודם ואנחנו לא יודעים. מעדיפים לדלג מאשר לשלוח כפול.
      if (FRESH_STATE && new Date(node.createdAt).getTime() <= BOOT_AT - DELAY_MIN * 60000) {
        sentCheckouts.add(node.id);
        continue;
      }
      // לא כותבים לאותו מספר פעמיים ביממה, ולא מפריעים למי שכבר משוחחת עם נועה.
      if (hasHistory(phone) || (lastSent && now - lastSent < 24 * 60 * 60 * 1000)) {
        sentCheckouts.add(node.id);
        continue;
      }
    } else if ((lastSent && now - lastSent < 12 * 60 * 60 * 1000) || (rec && now - rec.at < 12 * 60 * 60 * 1000)) {
      continue; // כבר כתבנו למספר הזה לאחרונה (למשל עגלה כפולה) — מנסים שוב בסריקה הבאה
    }
    // אם כבר הזמין (בצ'קאאוט אחר) מאז — לא צריך תזכורת.
    // בתזכורות 2 ו-3 בודקים מול Shopify בלי מטמון — כדי שגם מי שקנתה לפני דקות לא תקבל עוד הודעה.
    if ((await hasBought(phone, email, stage.n > 1)) || (await hasOrderedSince(email, node.createdAt))) {
      sentCheckouts.add(node.id);
      continue;
    }

    const name = firstName || FALLBACK_NAME;

    if (DRY_RUN) {
      // ללא מספר מלא בלוג — פרטיות
      console.log(
        `🧪 [DRY RUN] הייתי שולח תזכורת ${stage.n}/${STAGES.length} ל-***${phone.slice(-4)} (${name}), גיל עגלה ${Math.round(ageMin)} דק'`
      );
      continue;
    }

    try {
      const { template } = await sendCartReminder(phone, name, node.abandonedCheckoutUrl, stage.n);
      carts.set(node.id, { phone, stage: stage.n, at: now });
      if (stage.n >= STAGES.length) sentCheckouts.add(node.id);
      sentPhones.set(phone, now);
      persistState();
      console.log(`🛒 נשלחה תזכורת ${stage.n}/${STAGES.length} ל-***${phone.slice(-4)} (${template})`);
    } catch (err) {
      console.error(`❌ כשל בשליחת תזכורת ${stage.n} ל-***${phone.slice(-4)}:`, err.message);
      if (err.status !== 404) {
        // שגיאה אחרת (מספר לא תקין וכו') — לא מנסים שוב ושוב.
        sentCheckouts.add(node.id);
        persistState();
      }
      // 404 = התבנית עוד לא מאושרת ב-Meta: לא מסמנים, כדי שינסה שוב כשתאושר (בתוך החלון).
    }
  }

  if (DRY_RUN) console.log(`🧪 [DRY RUN] סריקת עגלות נטושות הסתיימה — ${candidates} מועמדות בחלון הזמן`);
}

export function startAbandonedCartRecovery() {
  if (!SHOP || !CLIENT_ID || !CLIENT_SECRET) {
    console.log("ℹ️ שחזור עגלות נטושות כבוי (חסרים משתני Shopify)");
    return;
  }
  if (DRY_RUN) {
    // ABANDONED_CART_LIVE=false: התזכורות נשלחות כעת משירות האוטומציות הנפרד, והבוט לא שולח בעצמו.
    console.log("🛒 שליחת תזכורות עגלה מהבוט כבויה (ABANDONED_CART_LIVE=false) — האוטומציה החיצונית אחראית על השליחה.");
    return;
  }
  console.log(
    `🛒 שחזור עגלות נטושות פעיל — ${DRY_RUN ? "מצב בדיקה (DRY RUN, לא שולח)" : "מצב חי"}, ` +
      `רצף: ${STAGES.map((x) => `${x.template}@${x.minAge}ד'`).join(" → ")}`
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
