// read-bill: รับรูปถ่ายบิลรับซื้อของเก่า (เขียนด้วยมือ) แล้วให้ Claude อ่านเป็นรายการ
// ชื่อสินค้า / น้ำหนักสุทธิ / ราคาต่อกก. / ยอดเงินแต่ละบรรทัด
//
// ความปลอดภัย:
// - ANTHROPIC_API_KEY เก็บเป็น secret ของ Supabase เท่านั้น ไม่อยู่ในหน้าเว็บ
// - หน้าเว็บต้องส่งรหัสร้าน (header x-pos-code) ให้ตรงกับ secret POS_ACCESS_CODE
//   กันคนนอกที่เห็นโค้ดหน้าเว็บมาเรียกใช้จนเสียค่า AI
// - ผลลัพธ์เป็นแค่ "ข้อเสนอ" ให้พนักงานตรวจก่อนลงบิลเสมอ หน้าเว็บคำนวณยอดเงินเองอีกรอบ
import Anthropic from "npm:@anthropic-ai/sdk";

const ALLOWED_ORIGINS = new Set([
  "https://fgtt321456-cloud.github.io",
  "http://localhost:8744",
  "http://127.0.0.1:8744",
]);
const MEDIA_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_IMAGE_BASE64 = 7_000_000; // ราว 5 MB — หน้าเว็บย่อรูปก่อนส่งอยู่แล้ว
const MAX_PRICE_ITEMS = 200;

const client = new Anthropic(); // อ่าน ANTHROPIC_API_KEY จาก secret

const SYSTEM_PROMPT = `คุณช่วยร้านรับซื้อของเก่า (ขวด กระดาษ เหล็ก กระป๋อง ฯลฯ) อ่านบิลที่เขียนด้วยลายมือภาษาไทย
แต่ละบรรทัดของบิลมักมี: ชื่อสินค้า, น้ำหนัก (กก.), ราคาต่อกก. (บาท), ยอดเงิน — บางบรรทัดอาจเขียนไม่ครบ

กฎการอ่าน:
1. อ่านทุกบรรทัดที่เป็นรายการสินค้า เรียงจากบนลงล่าง ห้ามแต่งบรรทัดที่ไม่มีในรูปขึ้นมาเอง
2. ช่อง name ต้องเป็นชื่อที่สะกดตรงกับ "รายการราคาวันนี้" ที่ให้มาเท่านั้น
   - ถ้าบรรทัดเขียนชื่อไว้ ให้จับคู่กับชื่อในรายการที่ตรงที่สุด แล้วใส่ nameSource = "written"
   - ถ้าไม่ได้เขียนชื่อ หรืออ่านชื่อไม่ออก ให้เดาจากราคาต่อกก. ที่เขียนไว้เทียบกับราคาในรายการ แล้วใส่ nameSource = "guessed_from_price"
     ถ้ามีหลายสินค้าราคาเท่ากัน ให้เลือกตัวที่น่าจะเป็นที่สุด และเขียนชื่อสินค้าที่เป็นไปได้อื่นๆ ไว้ใน note
   - ถ้าเดาไม่ได้จริงๆ ให้ name = "" และ nameSource = "unknown"
3. netKg = น้ำหนักสุทธิ ถ้าบิลเขียนน้ำหนักรวมกับน้ำหนักหักไว้ ให้ใช้ ชั่งรวม − หัก
4. pricePerKg = ราคาต่อกก. ตามที่เขียนในบิล ถ้าบิลไม่ได้เขียนราคา ให้ใช้ราคาจากรายการราคาวันนี้ของสินค้านั้น
5. writtenTotal = ยอดเงินของบรรทัดตามที่เขียนในบิล ถ้าไม่ได้เขียนให้ใส่ 0
6. ตัวเลขที่อ่านไม่ออกให้ใส่ 0 และอธิบายใน note
7. readText = ข้อความดิบของบรรทัดนั้นตามที่เห็นในรูป (ไว้ให้พนักงานเทียบ)
8. note = สั้นๆ เป็นภาษาไทย เฉพาะเมื่อมีเรื่องที่พนักงานควรตรวจ เช่น ตัวเลขไม่ชัด หรือ น้ำหนัก × ราคา ไม่ตรงกับยอดที่เขียน; ถ้าไม่มีให้ใส่ ""
9. warnings = ข้อสังเกตของทั้งบิลเป็นภาษาไทย เช่น รูปเบลอ บิลถูกตัดขอบ ไม่ใช่รูปบิล`;

const RESULT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["items", "warnings"],
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "nameSource", "netKg", "pricePerKg", "writtenTotal", "readText", "note"],
        properties: {
          name: { type: "string" },
          nameSource: { type: "string", enum: ["written", "guessed_from_price", "unknown"] },
          netKg: { type: "number" },
          pricePerKg: { type: "number" },
          writtenTotal: { type: "number" },
          readText: { type: "string" },
          note: { type: "string" },
        },
      },
    },
    warnings: { type: "array", items: { type: "string" } },
  },
};

function corsHeaders(origin: string | null): Record<string, string> {
  const allow = origin && ALLOWED_ORIGINS.has(origin) ? origin : "https://fgtt321456-cloud.github.io";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-pos-code",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function json(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), "Content-Type": "application/json; charset=utf-8" },
  });
}

// เทียบรหัสร้านแบบเวลาคงที่ กันเดารหัสจากเวลาตอบกลับ
function sameSecret(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin");
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(origin) });
  if (req.method !== "POST") return json({ error: "ใช้ได้เฉพาะ POST" }, 405, origin);

  const expectedCode = Deno.env.get("POS_ACCESS_CODE") ?? "";
  if (!expectedCode) return json({ error: "ยังไม่ได้ตั้งรหัสร้าน (POS_ACCESS_CODE) ใน Supabase" }, 500, origin);
  if (!sameSecret(req.headers.get("x-pos-code") ?? "", expectedCode)) {
    return json({ error: "รหัสร้านไม่ถูกต้อง" }, 401, origin);
  }
  if (!Deno.env.get("ANTHROPIC_API_KEY")) {
    return json({ error: "ยังไม่ได้ใส่ ANTHROPIC_API_KEY ใน Supabase" }, 500, origin);
  }

  let body: { imageBase64?: unknown; mediaType?: unknown; priceList?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ error: "ข้อมูลที่ส่งมาไม่ใช่ JSON" }, 400, origin);
  }

  const image = typeof body.imageBase64 === "string" ? body.imageBase64 : "";
  const mediaType = typeof body.mediaType === "string" ? body.mediaType : "";
  if (!image || image.length > MAX_IMAGE_BASE64) return json({ error: "ไม่มีรูป หรือรูปใหญ่เกินไป" }, 400, origin);
  if (!MEDIA_TYPES.has(mediaType)) return json({ error: "รองรับเฉพาะรูป JPEG / PNG / WebP" }, 400, origin);

  const priceList = (Array.isArray(body.priceList) ? body.priceList : [])
    .slice(0, MAX_PRICE_ITEMS)
    .map((p) => ({
      name: String((p as { name?: unknown })?.name ?? "").slice(0, 80),
      price: Number((p as { price?: unknown })?.price) || 0,
    }))
    .filter((p) => p.name);
  if (!priceList.length) return json({ error: "ไม่มีรายการราคาวันนี้" }, 400, origin);

  const priceText = priceList.map((p) => `- ${p.name}: ${p.price} บาท/กก.`).join("\n");

  try {
    const response = await client.beta.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: {
        effort: "medium",
        format: { type: "json_schema", schema: RESULT_SCHEMA },
      },
      system: SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: mediaType, data: image } },
            { type: "text", text: `รายการราคาวันนี้ (ชื่อ: ราคารับซื้อต่อกก.)\n${priceText}\n\nอ่านบิลในรูปตามกฎ` },
          ],
        },
      ],
    });

    if (response.stop_reason === "refusal") {
      return json({ error: "AI ปฏิเสธการอ่านรูปนี้ ลองถ่ายใหม่ให้เห็นเฉพาะบิล" }, 422, origin);
    }
    if (response.stop_reason === "max_tokens") {
      return json({ error: "บิลยาวเกินไป ลองถ่ายทีละครึ่งใบ" }, 422, origin);
    }
    const text = response.content.find((b: { type: string }) => b.type === "text") as { text: string } | undefined;
    if (!text) return json({ error: "AI ไม่ได้ส่งผลลัพธ์กลับมา" }, 502, origin);

    const parsed = JSON.parse(text.text);
    return json({ ...parsed, model: response.model }, 200, origin);
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) {
      return json({ error: "API key ของ AI ไม่ถูกต้อง" }, 500, origin);
    } else if (err instanceof Anthropic.RateLimitError) {
      return json({ error: "AI ไม่ว่างชั่วคราว ลองใหม่ในอีกสักครู่" }, 503, origin);
    } else if (err instanceof Anthropic.APIError) {
      console.error("Anthropic API error", err.status, err.message);
      return json({ error: `AI ขัดข้อง (${err.status ?? "?"})` }, 502, origin);
    }
    console.error("read-bill failed", err);
    return json({ error: "อ่านบิลไม่สำเร็จ" }, 500, origin);
  }
});
