// ----------------------------------------------------------------------------
//  מעקב מסירה 📬 — Meta עונה "200 OK" כשהיא מקבלת בקשת שליחה, אבל אם ההודעה לא נמסרה
//  בפועל (המספר לא בוואטסאפ, מגבלת הודעות שיווק של Meta, חסימה וכו') זה מגיע רק אחר כך,
//  כעדכון סטטוס ל-webhook. כאן אנחנו מתעדים כל תזכורת שנשלחה ואת הסטטוס שלה, כדי שנדע
//  אם הלקוחות באמת קיבלו.
// ----------------------------------------------------------------------------
import { logToSheet } from "./sheets.js";

const MAX_TRACKED = 500;
const sends = new Map(); // wamid -> { phone, template, kind, at, status, error, events }

const mask = (phone) => `***${String(phone).slice(-4)}`;

/** רושם שליחת תבנית (תזכורת עגלה / שליחה חד-פעמית) ומחכה לעדכוני הסטטוס שלה. */
export function trackSend(apiResponse, phone, template, kind = "cart") {
  const id = apiResponse?.messages?.[0]?.id;
  const waId = apiResponse?.contacts?.[0]?.wa_id;
  if (!id) {
    console.warn(`⚠️ Meta לא החזירה מזהה הודעה עבור ${mask(phone)}:`, JSON.stringify(apiResponse));
    return;
  }
  if (waId && waId !== phone) {
    console.warn(`⚠️ המספר ${mask(phone)} נורמל על ידי Meta ל-${mask(waId)}`);
  }
  sends.set(id, { phone, template, kind, at: Date.now(), status: "accepted", error: null, events: [] });
  if (sends.size > MAX_TRACKED) sends.delete(sends.keys().next().value);
}

/** מטפל בעדכון סטטוס אחד מ-Meta (sent / delivered / read / failed). */
export function handleStatus(st) {
  const rec = sends.get(st.id);
  const tag = rec ? `[${rec.kind}]` : "[שיחה]";
  const who = mask(st.recipient || rec?.phone || "????");

  if (st.status === "failed") {
    const e = st.errors?.[0] ?? {};
    const detail = `${e.code ?? "?"} ${e.title ?? ""} ${e.error_data?.details ?? e.message ?? ""}`.trim();
    console.error(`❌ ${tag} המסירה ל-${who} נכשלה: ${detail}`);
    if (rec) {
      rec.status = "failed";
      rec.error = { code: e.code, title: e.title, details: e.error_data?.details ?? e.message };
      rec.events.push({ status: "failed", at: Date.now() });
      logToSheet({
        name: "",
        phone: rec.phone,
        userMessage: "[כשל במסירת תזכורת עגלה]",
        botReply: `קוד שגיאה ${e.code}: ${e.title ?? ""} — ${e.error_data?.details ?? e.message ?? ""}`,
      });
    }
    return;
  }

  console.log(`📬 ${tag} ${who} → ${st.status}${st.pricing?.category ? ` (${st.pricing.category})` : ""}`);
  if (rec) {
    // לא מורידים סטטוס "גבוה" לנמוך אם העדכונים הגיעו שלא לפי הסדר
    const rank = { accepted: 0, sent: 1, delivered: 2, read: 3 };
    if ((rank[st.status] ?? 0) >= (rank[rec.status] ?? 0) && rec.status !== "failed") rec.status = st.status;
    rec.events.push({ status: st.status, at: Date.now() });
  }
}

/** סיכום לבדיקה ידנית (נקודת קצה לניהול). בלי מספרים מלאים. */
export function deliverySummary() {
  const counts = {};
  const list = [...sends.values()].map((r) => {
    counts[r.status] = (counts[r.status] ?? 0) + 1;
    return {
      phone: mask(r.phone),
      kind: r.kind,
      template: r.template,
      minutesAgo: Math.round((Date.now() - r.at) / 60000),
      status: r.status,
      error: r.error,
    };
  });
  return { counts, list: list.reverse() };
}
