// מודול WhatsApp Cloud API — שליחה וקבלה של הודעות מול Meta Graph API.

const GRAPH_VERSION = "v21.0";

/**
 * שולח הודעת טקסט ללקוח דרך WhatsApp Cloud API.
 * @param {string} to - מספר הטלפון של הלקוח בפורמט בינלאומי (למשל 9725...)
 * @param {string} text - תוכן ההודעה
 */
export async function sendWhatsAppMessage(to, text) {
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const token = process.env.WHATSAPP_TOKEN;

  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "text",
      text: { body: text },
    }),
  });

  if (!res.ok) {
    const errBody = await res.text();
    console.error("שגיאה בשליחת הודעת וואטסאפ:", res.status, errBody);
    throw new Error(`WhatsApp API error: ${res.status}`);
  }

  return res.json();
}

/**
 * שולח הודעת תבנית (template) מאושרת — הדרך היחידה ליזום שיחה מחוץ לחלון 24 השעות.
 * @param {string} to - מספר הטלפון בפורמט בינלאומי ללא פלוס (972...)
 * @param {string} templateName - שם התבנית כפי שאושרה ב-WhatsApp Manager
 * @param {string[]} bodyParams - ערכי המשתנים {{1}}, {{2}}... בגוף התבנית
 * @param {string} [language] - קוד שפה של התבנית
 */
export async function sendWhatsAppTemplate(to, templateName, bodyParams, language = "he") {
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const token = process.env.WHATSAPP_TOKEN;

  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "template",
      template: {
        name: templateName,
        language: { code: language },
        components: [
          {
            type: "body",
            parameters: bodyParams.map((text) => ({ type: "text", text })),
          },
        ],
      },
    }),
  });

  if (!res.ok) {
    const errBody = await res.text();
    console.error("שגיאה בשליחת תבנית וואטסאפ:", res.status, errBody);
    const err = new Error(`WhatsApp template error: ${res.status}`);
    err.status = res.status;
    throw err;
  }

  return res.json();
}

/**
 * מחלץ מה-webhook את עדכוני הסטטוס של הודעות שיצאו מאיתנו (sent / delivered / read / failed).
 * @returns {Array<{id:string,status:string,recipient:string|null,errors:Array|undefined,pricing:object|undefined}>}
 */
export function parseStatuses(body) {
  const out = [];
  try {
    for (const entry of body?.entry ?? []) {
      for (const change of entry?.changes ?? []) {
        for (const s of change?.value?.statuses ?? []) {
          out.push({
            id: s.id,
            status: s.status,
            recipient: s.recipient_id ?? null,
            errors: s.errors,
            pricing: s.pricing,
          });
        }
      }
    }
  } catch (err) {
    console.error("שגיאה בפענוח עדכון סטטוס:", err);
  }
  return out;
}

/**
 * מפענח את גוף ה-webhook הנכנס מ-Meta ומחזיר את ההודעה הראשונה (אם קיימת).
 * מחזיר null אם זה לא אירוע הודעה (למשל עדכון סטטוס "נמסר/נקרא").
 * @returns {{ from: string, text: string|null, type: string, name: string|null, phoneNumberId: string|null } | null}
 */
export function parseIncomingMessage(body) {
  try {
    const entry = body.entry?.[0];
    const change = entry?.changes?.[0];
    const value = change?.value;
    const message = value?.messages?.[0];

    if (!message) return null; // עדכון סטטוס או אירוע אחר — לא הודעה

    const contactName = value?.contacts?.[0]?.profile?.name ?? null;

    return {
      from: message.from,
      type: message.type,
      // רק הודעות טקסט מכילות תוכן; לשאר (תמונה/סטיקר/אודיו) נחזיר null
      text: message.type === "text" ? message.text?.body ?? null : null,
      name: contactName,
      // מזהה המספר העסקי שקיבל את ההודעה (כדי שנדע לאיזה מספר לענות / להתעלם)
      phoneNumberId: value?.metadata?.phone_number_id ?? null,
    };
  } catch (err) {
    console.error("שגיאה בפענוח הודעה נכנסת:", err);
    return null;
  }
}
