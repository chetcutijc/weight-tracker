// analyze-meal: takes a meal photo OR a typed description, returns an itemised calorie/macro estimate from Claude.
// Secrets: ANTHROPIC_API_KEY (required), ALLOWED_EMAILS (optional, comma-separated), MEAL_MODEL (optional)
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const MODEL = Deno.env.get("MEAL_MODEL") ?? "claude-sonnet-5-5";
const MAX_B64 = 7_000_000; // ~5 MB image

const TOOL = {
  name: "log_meal",
  description: "Record the identified meal with per-item portion and nutrition estimates.",
  input_schema: {
    type: "object",
    properties: {
      is_food: { type: "boolean", description: "False if the photo/description is not food or drink." },
      name: { type: "string", description: "Short name for the whole meal, e.g. 'Chicken Caesar salad'." },
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            portion: { type: "string", description: "Human portion, e.g. '1 cup', '2 slices'." },
            grams: { type: "number" },
            calories: { type: "number" },
            protein_g: { type: "number" },
            carbs_g: { type: "number" },
            fat_g: { type: "number" },
          },
          required: ["name", "portion", "grams", "calories", "protein_g", "carbs_g", "fat_g"],
        },
      },
      confidence: { type: "string", enum: ["low", "medium", "high"] },
      notes: { type: "string", description: "Main uncertainties: hidden oil, sauce, portion size, etc." },
    },
    required: ["is_food", "name", "items", "confidence", "notes"],
  },
};

const PROMPT = `Identify this meal and estimate its nutrition.
- List each distinct component separately (include visible oils, dressings, sauces, drinks).
- Estimate grams from visual cues (plate ~26 cm, fork, hand, packaging). Be realistic, not optimistic: restaurant and home-cooked food usually contains more fat than it looks.
- Use standard nutrition values (USDA-style) for calories and macros.
- Confidence: "high" only for packaged/simple foods with clear portions; "low" if the portion or ingredients are hard to see.
- The user is in Malta; local dishes (pastizzi, ftira, ħobż biż-żejt, rabbit stew, timpana) are plausible.`;

const TEXT_PROMPT = `Estimate the nutrition of this meal from the user's description.
- Split it into distinct components; use the quantities and brands the user gives exactly.
- Where no quantity is given, assume one typical adult portion and say so in "portion".
- Use standard nutrition values (USDA-style; brand labels if a brand is named) for calories and macros.
- Count cooking oil/butter only if mentioned or clearly implied (e.g. "fried").
- Confidence: "high" when quantities are given (grams, counts, packaged items); "low" for vague descriptions.
- The user is in Malta; local dishes (pastizzi, ftira, ħobż biż-żejt, rabbit stew, timpana) are plausible.`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  // Require a real signed-in user (the anon key alone is not enough).
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!);
  const { data: { user }, error: authErr } = await sb.auth.getUser(token);
  if (authErr || !user) return json({ error: "Not signed in" }, 401);
  const allowed = (Deno.env.get("ALLOWED_EMAILS") ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (allowed.length && !allowed.includes((user.email ?? "").toLowerCase())) return json({ error: "Not allowed" }, 403);

  const apiKey = (Deno.env.get("ANTHROPIC_API_KEY") ?? "").trim().replace(/^["']|["']$/g, "");
  if (!apiKey) return json({ error: "ANTHROPIC_API_KEY secret is not set" }, 500);

  let body: { image_base64?: string; media_type?: string; hint?: string; description?: string };
  try { body = await req.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  const { image_base64, media_type = "image/jpeg", hint, description } = body;

  let content: unknown[];
  if (image_base64) {
    if (typeof image_base64 !== "string") return json({ error: "image_base64 must be a string" }, 400);
    if (image_base64.length > MAX_B64) return json({ error: "Image too large" }, 413);
    if (!["image/jpeg", "image/png", "image/webp"].includes(media_type)) return json({ error: "Unsupported image type" }, 400);
    const text = hint ? `${PROMPT}\n\nUser's note about this meal (trust it over the photo): ${String(hint).slice(0, 500)}` : PROMPT;
    content = [{ type: "image", source: { type: "base64", media_type, data: image_base64 } }, { type: "text", text }];
  } else if (typeof description === "string" && description.trim()) {
    content = [{ type: "text", text: `${TEXT_PROMPT}\n\nMeal: ${description.trim().slice(0, 1000)}` }];
  } else {
    return json({ error: "Send image_base64 or description" }, 400);
  }

  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 3000,
      tools: [TOOL],
      system: "Always answer by calling the log_meal tool exactly once. Never reply with plain text.",
      messages: [{
        role: "user",
        content,
      }],
    }),
  });
  if (!r.ok) {
    const detail = await r.text();
    console.error("Anthropic error", r.status, detail);
    return json({ error: `Claude API error ${r.status}` }, 502);
  }
  const out = await r.json();
  const call = (out.content ?? []).find((c: { type: string }) => c.type === "tool_use");
  let res = call?.input;
  if (!res) {
    // Fallback: the model answered in text; try to pull a JSON object out of it.
    const txt = (out.content ?? []).filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text).join("\n");
    const m = txt.match(/\{[\s\S]*\}/);
    try { res = m ? JSON.parse(m[0]) : null; } catch { res = null; }
    if (!res) { console.error("No structured result", txt.slice(0, 500)); return json({ error: "No structured result" }, 502); }
  }
  const sum = (k: string) => Math.round((res.items ?? []).reduce((a: number, i: Record<string, number>) => a + (Number(i[k]) || 0), 0) * 10) / 10;
  res.totals = {
    calories: Math.round(sum("calories")),
    protein_g: sum("protein_g"),
    carbs_g: sum("carbs_g"),
    fat_g: sum("fat_g"),
  };
  res.model = MODEL;
  return json(res);
});
