// ----------------------------------------------------------------------------
//  חיבור לשירות האוטומציות של עגלות נטושות (שירות reminders נפרד ב-Railway).
//  השירות שולח את רצף התזכורות מאותו מספר וואטסאפ, אבל אין לו webhook — כל התשובות
//  של הלקוחות מגיעות לבוט הזה. לכן הבוט מדווח לו:
//    /api/stop         — לקוחה ענתה: לעצור את התזכורות שלה
//    /api/optout       — לקוחה כתבה "הסר": הסרה קבועה
//    /api/cart-context — איזו תזכורת נשלחה אליה, כדי שנועה תדע על מה היא עונה
//  נדרש REMINDERS_API_KEY (משתנה סביבה). בלעדיו כל הפונקציות פשוט לא עושות כלום.
//  שום קריאה לא חוסמת את הבוט: timeout קצר, ושגיאה רק נרשמת בלוג.
// ----------------------------------------------------------------------------
const BASE = (process.env.REMINDERS_URL || "https://reminders-production-05ab4a63.up.railway.app").replace(/\/$/, "");
const KEY = (process.env.REMINDERS_API_KEY || "").trim();
let warned = false;

function enabled() {
  if (KEY) return true;
  if (!warned) {
    warned = true;
    console.warn("ℹ️ REMINDERS_API_KEY לא מוגדר — הבוט לא מדווח לשירות התזכורות (עצירה/הסרה/הקשר עגלה).");
  }
  return false;
}

const mask = (p) => `***${String(p).slice(-4)}`;

async function call(path, { method = "GET", body } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch(BASE + path, {
      method,
      headers: { "x-api-key": KEY, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    if (!res.ok) {
      console.warn(`⚠️ שירות התזכורות החזיר ${res.status} עבור ${method} ${path.split("?")[0]}`);
      return null;
    }
    return await res.json().catch(() => null);
  } catch (err) {
    console.warn(`⚠️ קריאה לשירות התזכורות נכשלה (${path.split("?")[0]}): ${err.message}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** לקוחה כתבה לנו — עוצרים את התזכורות הפעילות שלה. לא ממתינים לתשובה. */
export function stopReminders(phone) {
  if (!enabled() || !phone) return;
  call("/api/stop", { method: "POST", body: { phone } }).then((r) => {
    if (r) console.log(`⏹️ תזכורות נעצרו עבור ${mask(phone)}`);
  });
}

/** לקוחה ביקשה הסרה — הסרה קבועה בשירות התזכורות. */
export async function optOutReminders(phone, reason = "הסר") {
  if (!enabled() || !phone) return null;
  return call("/api/optout", { method: "POST", body: { phone, reason: String(reason).slice(0, 100) } });
}

/** מחזיר את הקשר העגלה של הלקוחה (או null): firstName, recoveryUrl, lastReminderStep (1-3) וכו'. */
export async function getCartContext(phone) {
  if (!enabled() || !phone) return null;
  return call(`/api/cart-context?phone=${encodeURIComponent(phone)}`);
}
