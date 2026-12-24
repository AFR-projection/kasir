import { Router } from "express";
import { z } from "zod";
import { config } from "../config";
import { pool } from "../db/pool";
import { currentUser, requireOwner } from "../lib/auth";
import { AppError, asyncHandler } from "../lib/http";
import { emitEvent } from "../lib/realtime";
import { decryptSecret, encryptSecret } from "../lib/secret-box";
import { getStore } from "../lib/store";

export const aiRouter = Router();
aiRouter.use(requireOwner);

interface AiSettingsRow {
  base_url: string | null;
  api_key_encrypted: string | null;
  model: string | null;
  updated_at: Date | string | null;
}

interface PreparedProvider {
  baseUrl: string;
  model: string;
  apiKey: string | null;
}

interface UpstreamMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface ChatMessageDto {
  role: "user" | "assistant";
  content: string;
}

const baseUrlField = z
  .string()
  .trim()
  .min(1, "Base URL wajib diisi.")
  .max(500, "Base URL maksimal 500 karakter.");

const modelField = z
  .string()
  .trim()
  .min(1, "Nama model wajib diisi.")
  .max(200, "Nama model maksimal 200 karakter.");

const settingsInputSchema = z.object({
  baseUrl: baseUrlField,
  model: modelField,
  apiKey: z.string().max(1000, "API key terlalu panjang.").optional(),
  clearApiKey: z.boolean().optional(),
});

const providerOverrideSchema = z.object({
  baseUrl: z.string().trim().max(500, "Base URL maksimal 500 karakter.").optional(),
  model: z.string().trim().max(200, "Nama model maksimal 200 karakter.").optional(),
  apiKey: z.string().max(1000, "API key terlalu panjang.").optional(),
});

const chatInputSchema = z.object({
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z
          .string()
          .trim()
          .min(1, "Pesan tidak boleh kosong.")
          .max(6000, "Pesan maksimal 6000 karakter."),
      }),
    )
    .min(1, "Pesan tidak boleh kosong.")
    .max(30, "Riwayat percakapan terlalu panjang. Mulai percakapan baru."),
});

function fieldError(field: string, message: string): AppError {
  return new AppError(400, message, { code: "VALIDATION_ERROR", details: { [field]: message } });
}

function normalizeBaseUrl(raw: string): string {
  let value = raw.trim();
  if (!value) throw fieldError("baseUrl", "Base URL wajib diisi.");
  if (value.length > 500) throw fieldError("baseUrl", "Base URL maksimal 500 karakter.");

  value = value.replace(/\/+$/, "");
  value = value.replace(/\/chat\/completions$/i, "");
  value = value.replace(/\/models$/i, "");
  value = value.replace(/\/+$/, "");

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw fieldError("baseUrl", "Format base URL tidak valid. Contoh: https://api.openai.com/v1");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw fieldError("baseUrl", "Base URL harus memakai http:// atau https://.");
  }
  if (url.username || url.password) {
    throw fieldError("baseUrl", "Base URL tidak boleh memuat username atau password.");
  }
  if (url.search || url.hash) {
    throw fieldError("baseUrl", "Base URL tidak boleh memuat query atau fragmen.");
  }
  return value;
}

async function getSettingsRow(): Promise<AiSettingsRow> {
  const selectSql =
    "SELECT base_url, api_key_encrypted, model, updated_at FROM ai_settings WHERE id = 1";
  const result = await pool.query<AiSettingsRow>(selectSql);
  if (result.rows[0]) return result.rows[0];

  await pool.query("INSERT INTO ai_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
  const retry = await pool.query<AiSettingsRow>(selectSql);
  return (
    retry.rows[0] ?? {
      base_url: null,
      api_key_encrypted: null,
      model: null,
      updated_at: null,
    }
  );
}

function keyHint(encrypted: string | null): string | null {
  if (!encrypted) return null;
  const key = decryptSecret(encrypted);
  if (!key) return null;
  return key.length <= 4 ? "••••" : `••••${key.slice(-4)}`;
}

function serializeSettings(row: AiSettingsRow) {
  const baseUrl = row.base_url ?? "";
  const model = row.model ?? "";
  return {
    baseUrl,
    model,
    hasApiKey: Boolean(row.api_key_encrypted),
    apiKeyHint: keyHint(row.api_key_encrypted),
    configured: Boolean(baseUrl && model),
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

function decryptStoredKey(encrypted: string | null): string | null {
  if (!encrypted) return null;
  const key = decryptSecret(encrypted);
  if (key === null) {
    throw new AppError(
      409,
      "API key tersimpan tidak dapat dibaca (kemungkinan rahasia server berubah). Masukkan ulang API key di pengaturan model.",
      { code: "AI_KEY_UNREADABLE" },
    );
  }
  return key;
}

function requireSavedProvider(row: AiSettingsRow): PreparedProvider {
  if (!row.base_url || !row.model) {
    throw new AppError(
      400,
      "Model AI belum diatur. Lengkapi base URL dan nama model di panel Konfigurasi Model.",
      { code: "AI_NOT_CONFIGURED" },
    );
  }
  return {
    baseUrl: normalizeBaseUrl(row.base_url),
    model: row.model,
    apiKey: decryptStoredKey(row.api_key_encrypted),
  };
}

/**
 * Menyiapkan konfigurasi dari override form (jika ada) atau pengaturan tersimpan.
 * API key tersimpan hanya dipakai bila base URL yang sama; ini mencegah key
 * terkirim ke host lain saat pengguna mengganti base URL sebelum menyimpan.
 * `apiKey: ""` berarti sengaja tanpa API key (mis. key tersimpan akan dihapus).
 */
function tryNormalizeBaseUrl(raw: string | null): string | null {
  if (!raw) return null;
  try {
    return normalizeBaseUrl(raw);
  } catch {
    return null;
  }
}

function resolveProvider(
  row: AiSettingsRow,
  overrides: { baseUrl?: string; model?: string; apiKey?: string },
  requireModel: boolean,
): PreparedProvider {
  const rawBaseUrl = overrides.baseUrl?.trim() || row.base_url?.trim() || "";
  if (!rawBaseUrl) throw fieldError("baseUrl", "Base URL wajib diisi.");
  const baseUrl = normalizeBaseUrl(rawBaseUrl);

  const model = overrides.model?.trim() || row.model?.trim() || "";
  if (requireModel && !model) throw fieldError("model", "Nama model wajib diisi.");

  let apiKey: string | null = null;
  if (overrides.apiKey !== undefined) {
    apiKey = overrides.apiKey.trim() || null;
  } else if (row.api_key_encrypted && row.base_url) {
    if (tryNormalizeBaseUrl(row.base_url) === baseUrl) {
      apiKey = decryptStoredKey(row.api_key_encrypted);
    }
  }

  return { baseUrl, model, apiKey };
}

function sanitizeDetail(text: string, apiKey: string | null): string {
  let value = text.replace(/\s+/g, " ").trim();
  if (apiKey) value = value.split(apiKey).join("[disembunyikan]");
  if (value.length > 280) value = `${value.slice(0, 277)}...`;
  return value;
}

function extractErrorMessage(payload: unknown): string {
  if (!payload) return "";
  if (typeof payload === "string") return payload;
  if (typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    const error = obj.error;
    if (typeof error === "string") return error;
    if (error && typeof error === "object") {
      const message = (error as Record<string, unknown>).message;
      if (typeof message === "string") return message;
    }
    if (typeof obj.message === "string") return obj.message;
    if (typeof obj.detail === "string") return obj.detail;
  }
  return "";
}

interface UpstreamResult {
  response: Response;
  payload: unknown;
  text: string;
}

async function fetchUpstream(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<UpstreamResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const text = await response.text();
    let payload: unknown = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }
    return { response, payload, text };
  } catch (error) {
    if (controller.signal.aborted) {
      throw new AppError(504, timeoutMessage, { code: "AI_UPSTREAM_TIMEOUT" });
    }
    console.error(
      "[ai] Gagal menghubungi penyedia model:",
      error instanceof Error ? error.message : "unknown error",
    );
    throw new AppError(
      502,
      "Tidak dapat terhubung ke penyedia model. Periksa base URL dan koneksi jaringan server.",
      { code: "AI_UPSTREAM_UNREACHABLE" },
    );
  } finally {
    clearTimeout(timer);
  }
}

function upstreamFailure(
  result: UpstreamResult,
  apiKey: string | null,
): AppError {
  const { response, payload, text } = result;
  const detail = sanitizeDetail(extractErrorMessage(payload) || text || response.statusText || "", apiKey);

  let message: string;
  if (response.status === 401 || response.status === 403) {
    message = `Akses ditolak penyedia model (${response.status}). Periksa API key dan akses ke model tersebut.`;
  } else if (response.status === 404) {
    message = "Endpoint penyedia model tidak ditemukan (404). Periksa base URL (biasanya berakhiran /v1).";
  } else if (response.status === 429) {
    message = "Kuota atau batas permintaan penyedia model tercapai (429). Coba lagi nanti atau ganti model/key.";
  } else if (response.status >= 500) {
    message = `Penyedia model sedang bermasalah (${response.status}). Coba lagi beberapa saat.`;
  } else {
    message = `Permintaan ditolak penyedia model (${response.status}).`;
  }
  if (detail) message += ` Detail: ${detail}`;

  return new AppError(502, message, { code: "AI_UPSTREAM_ERROR" });
}

function authHeaders(apiKey: string | null, includeJson = false): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (includeJson) headers["Content-Type"] = "application/json";
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return headers;
}

interface ChatCompletionPayload {
  model?: unknown;
  choices?: Array<{
    message?: { content?: unknown };
    text?: unknown;
  }>;
}

function extractAssistantContent(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const data = payload as ChatCompletionPayload;
  const choice = Array.isArray(data.choices) ? data.choices[0] : undefined;
  if (!choice) return "";

  const content = choice.message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const obj = part as Record<string, unknown>;
          if (typeof obj.text === "string") return obj.text;
          if (typeof obj.content === "string") return obj.content;
        }
        return "";
      })
      .join("")
      .trim();
  }
  if (typeof choice.text === "string") return choice.text.trim();
  return "";
}

async function requestChatCompletion(
  provider: PreparedProvider,
  messages: UpstreamMessage[],
  timeoutMs: number,
): Promise<{ content: string; model: string }> {
  const result = await fetchUpstream(
    `${provider.baseUrl}/chat/completions`,
    {
      method: "POST",
      headers: authHeaders(provider.apiKey, true),
      body: JSON.stringify({
        model: provider.model,
        messages,
        stream: false,
      }),
    },
    timeoutMs,
    "Model tidak merespons tepat waktu. Coba model lain atau ulangi beberapa saat lagi.",
  );

  if (!result.response.ok) throw upstreamFailure(result, provider.apiKey);

  const content = extractAssistantContent(result.payload);
  if (!content) {
    throw new AppError(
      502,
      "Penyedia model mengembalikan jawaban kosong. Pastikan model mendukung chat completion.",
      { code: "AI_EMPTY_RESPONSE" },
    );
  }

  const data = (result.payload ?? {}) as ChatCompletionPayload;
  const model = typeof data.model === "string" && data.model.trim() ? data.model : provider.model;
  return { content, model };
}

interface StoreContextMetricsRow {
  local_now: string;
  today_sales: number;
  today_transactions: number;
  month_sales: number;
  month_transactions: number;
  total_sales: number;
  total_transactions: number;
}

interface StoreContextDayRow {
  date: string;
  total: number;
  count: number;
}

interface StoreContextTopProductRow {
  product_name: string;
  unit: string;
  quantity: number;
  revenue: number;
}

interface StoreContextCategoryRow {
  category_name: string;
  revenue: number;
}

interface StoreContextLowStockRow {
  name: string;
  category_name: string;
  stock: number;
  min_stock: number;
  unit: string;
}

interface StoreContextProductStatsRow {
  active_products: number;
  low_stock_count: number;
  out_of_stock_count: number;
}

interface StoreContextSessionRow {
  status: "open" | "closed";
}

function formatRupiah(value: number): string {
  return `Rp ${Math.round(value).toLocaleString("id-ID")}`;
}

function formatQuantity(value: number): string {
  return value.toLocaleString("id-ID", { maximumFractionDigits: 3 });
}

async function buildStoreContext(): Promise<string> {
  const timezone = config.storeTimezone;
  const store = await getStore();

  const [metricsResult, daysResult, topProductsResult, categoriesResult, lowStockResult, statsResult, sessionResult] =
    await Promise.all([
      pool.query<StoreContextMetricsRow>(
        `SELECT to_char(NOW() AT TIME ZONE $1, 'YYYY-MM-DD HH24:MI') AS local_now,
                COALESCE(SUM(t.total) FILTER (
                  WHERE (t.created_at AT TIME ZONE $1)::date = (NOW() AT TIME ZONE $1)::date
                ), 0)::numeric AS today_sales,
                COUNT(*) FILTER (
                  WHERE (t.created_at AT TIME ZONE $1)::date = (NOW() AT TIME ZONE $1)::date
                )::int AS today_transactions,
                COALESCE(SUM(t.total) FILTER (
                  WHERE date_trunc('month', t.created_at AT TIME ZONE $1)
                      = date_trunc('month', NOW() AT TIME ZONE $1)
                ), 0)::numeric AS month_sales,
                COUNT(*) FILTER (
                  WHERE date_trunc('month', t.created_at AT TIME ZONE $1)
                      = date_trunc('month', NOW() AT TIME ZONE $1)
                )::int AS month_transactions,
                COALESCE(SUM(t.total), 0)::numeric AS total_sales,
                COUNT(*)::int AS total_transactions
         FROM transactions t
         WHERE t.status = 'completed'`,
        [timezone],
      ),
      pool.query<StoreContextDayRow>(
        `WITH days AS (
           SELECT generate_series(
             (NOW() AT TIME ZONE $1)::date - 6,
             (NOW() AT TIME ZONE $1)::date,
             '1 day'::interval
           )::date AS day
         )
         SELECT to_char(d.day, 'YYYY-MM-DD') AS date,
                COALESCE(SUM(t.total), 0)::numeric AS total,
                COUNT(t.id)::int AS count
         FROM days d
         LEFT JOIN transactions t
           ON (t.created_at AT TIME ZONE $1)::date = d.day
          AND t.status = 'completed'
         GROUP BY d.day
         ORDER BY d.day ASC`,
        [timezone],
      ),
      pool.query<StoreContextTopProductRow>(
        `SELECT ti.product_name, ti.unit,
                SUM(ti.quantity)::numeric AS quantity,
                SUM(ti.line_total)::numeric AS revenue
         FROM transaction_items ti
         JOIN transactions t ON t.id = ti.transaction_id
         WHERE t.status = 'completed'
           AND date_trunc('month', t.created_at AT TIME ZONE $1)
             = date_trunc('month', NOW() AT TIME ZONE $1)
         GROUP BY ti.product_name, ti.unit
         ORDER BY revenue DESC
         LIMIT 5`,
        [timezone],
      ),
      pool.query<StoreContextCategoryRow>(
        `SELECT COALESCE(c.name, ti.category_name) AS category_name,
                SUM(ti.line_total)::numeric AS revenue
         FROM transaction_items ti
         JOIN transactions t ON t.id = ti.transaction_id
         LEFT JOIN categories c ON c.id = ti.category_id
         WHERE t.status = 'completed'
           AND date_trunc('month', t.created_at AT TIME ZONE $1)
             = date_trunc('month', NOW() AT TIME ZONE $1)
         GROUP BY ti.category_id, COALESCE(c.name, ti.category_name)
         ORDER BY revenue DESC
         LIMIT 10`,
        [timezone],
      ),
      pool.query<StoreContextLowStockRow>(
        `SELECT p.name, c.name AS category_name, p.stock, p.min_stock, p.unit
         FROM products p
         JOIN categories c ON c.id = p.category_id
         WHERE p.deleted_at IS NULL AND p.is_active = TRUE AND p.stock <= p.min_stock
         ORDER BY (p.stock = 0) DESC, p.stock ASC, lower(p.name) ASC
         LIMIT 8`,
      ),
      pool.query<StoreContextProductStatsRow>(
        `SELECT COUNT(*) FILTER (WHERE is_active = TRUE)::int AS active_products,
                COUNT(*) FILTER (WHERE is_active = TRUE AND stock <= min_stock)::int AS low_stock_count,
                COUNT(*) FILTER (WHERE is_active = TRUE AND stock = 0)::int AS out_of_stock_count
         FROM products
         WHERE deleted_at IS NULL`,
      ),
      pool.query<StoreContextSessionRow>(
        "SELECT status FROM cash_sessions WHERE status = 'open' LIMIT 1",
      ),
    ]);

  const metrics = metricsResult.rows[0];
  const stats = statsResult.rows[0];
  const hasOpenSession = sessionResult.rows.length > 0;

  const lines: string[] = [
    `Data toko (snapshot per ${metrics.local_now} ${timezone}):`,
    `- Nama toko: ${store.storeName}`,
    `- Penjualan hari ini: ${formatRupiah(Number(metrics.today_sales))} dari ${metrics.today_transactions} transaksi selesai`,
    `- Penjualan bulan ini: ${formatRupiah(Number(metrics.month_sales))} dari ${metrics.month_transactions} transaksi selesai`,
    `- Total sepanjang waktu: ${formatRupiah(Number(metrics.total_sales))} dari ${metrics.total_transactions} transaksi selesai`,
    `- Produk aktif: ${stats?.active_products ?? 0} (stok menipis: ${stats?.low_stock_count ?? 0}, stok habis: ${stats?.out_of_stock_count ?? 0})`,
    `- Sesi kas: ${hasOpenSession ? "sedang terbuka" : "tidak ada sesi terbuka"}`,
  ];

  if (daysResult.rows.length > 0) {
    lines.push(
      `- Tren 7 hari terakhir: ${daysResult.rows
        .map(
          (row) =>
            `${row.date} ${formatRupiah(Number(row.total))} (${row.count} transaksi)`,
        )
        .join("; ")}`,
    );
  }

  if (categoriesResult.rows.length > 0) {
    lines.push(
      `- Pendapatan kategori bulan ini: ${categoriesResult.rows
        .map((row) => `${row.category_name} ${formatRupiah(Number(row.revenue))}`)
        .join("; ")}`,
    );
  }

  if (topProductsResult.rows.length > 0) {
    lines.push(
      `- Produk terlaris bulan ini: ${topProductsResult.rows
        .map(
          (row) =>
            `${row.product_name} ${formatQuantity(Number(row.quantity))} ${row.unit} (${formatRupiah(Number(row.revenue))})`,
        )
        .join("; ")}`,
    );
  }

  if (lowStockResult.rows.length > 0) {
    lines.push(
      `- Produk stok menipis: ${lowStockResult.rows
        .map(
          (row) =>
            `${row.name} (${row.category_name}) sisa ${formatQuantity(Number(row.stock))} ${row.unit}, minimum ${formatQuantity(Number(row.min_stock))} ${row.unit}`,
        )
        .join("; ")}`,
    );
  } else {
    lines.push("- Produk stok menipis: tidak ada");
  }

  return lines.join("\n");
}

aiRouter.get(
  "/settings",
  asyncHandler(async (_req, res) => {
    const row = await getSettingsRow();
    res.json({ settings: serializeSettings(row) });
  }),
);

aiRouter.put(
  "/settings",
  asyncHandler(async (req, res) => {
    const body = settingsInputSchema.parse(req.body);
    const baseUrl = normalizeBaseUrl(body.baseUrl);
    const user = currentUser(req);
    const row = await getSettingsRow();
    const baseUrlChanged = tryNormalizeBaseUrl(row.base_url) !== baseUrl;

    let encryptedKey = row.api_key_encrypted;
    let message = "Pengaturan model AI berhasil disimpan.";
    const providedKey = body.apiKey?.trim();
    if (providedKey) {
      encryptedKey = encryptSecret(providedKey);
    } else if (body.clearApiKey) {
      encryptedKey = null;
    } else if (baseUrlChanged && row.api_key_encrypted) {
      // Jangan pernah memindahkan API key penyedia lama ke host/base URL baru.
      encryptedKey = null;
      message =
        "Pengaturan model AI disimpan. API key lama dihapus karena base URL berubah; masukkan API key penyedia baru bila diperlukan.";
    }

    const result = await pool.query<AiSettingsRow>(
      `UPDATE ai_settings
       SET base_url = $1,
           model = $2,
           api_key_encrypted = $3,
           updated_by = $4,
           updated_at = NOW()
       WHERE id = 1
       RETURNING base_url, api_key_encrypted, model, updated_at`,
      [baseUrl, body.model, encryptedKey, user.id],
    );

    emitEvent("ai.settings.updated");
    res.json({
      settings: serializeSettings(result.rows[0]),
      message,
    });
  }),
);

function parseModelList(payload: unknown): string[] {
  let rawList: unknown[] = [];
  if (Array.isArray(payload)) {
    rawList = payload;
  } else if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.data)) rawList = obj.data;
    else if (Array.isArray(obj.models)) rawList = obj.models;
  }

  const ids = new Set<string>();
  for (const item of rawList) {
    if (typeof item === "string" && item.trim()) {
      ids.add(item.trim());
      continue;
    }
    if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const id = obj.id ?? obj.name ?? obj.model;
      if (typeof id === "string" && id.trim()) ids.add(id.trim());
    }
  }

  return [...ids].sort((a, b) => a.localeCompare(b)).slice(0, 500);
}

aiRouter.post(
  "/models",
  asyncHandler(async (req, res) => {
    const body = providerOverrideSchema.parse(req.body ?? {});
    const row = await getSettingsRow();
    const provider = resolveProvider(
      row,
      {
        baseUrl: body.baseUrl,
        apiKey: body.apiKey,
      },
      false,
    );

    const result = await fetchUpstream(
      `${provider.baseUrl}/models`,
      { method: "GET", headers: authHeaders(provider.apiKey) },
      15_000,
      "Penyedia model tidak merespons saat memuat daftar model.",
    );
    if (!result.response.ok) throw upstreamFailure(result, provider.apiKey);

    res.json({ models: parseModelList(result.payload), baseUrl: provider.baseUrl });
  }),
);

aiRouter.post(
  "/test",
  asyncHandler(async (req, res) => {
    const body = providerOverrideSchema.parse(req.body ?? {});
    const row = await getSettingsRow();
    const provider = resolveProvider(
      row,
      {
        baseUrl: body.baseUrl,
        model: body.model,
        apiKey: body.apiKey,
      },
      true,
    );

    const startedAt = Date.now();
    const response = await requestChatCompletion(
      provider,
      [{ role: "user", content: "Jawab dengan satu kata: OK" }],
      20_000,
    );

    res.json({
      ok: true,
      reply: response.content,
      model: response.model,
      latencyMs: Date.now() - startedAt,
    });
  }),
);

aiRouter.post(
  "/chat",
  asyncHandler(async (req, res) => {
    const body = chatInputSchema.parse(req.body);
    const row = await getSettingsRow();
    const provider = requireSavedProvider(row);
    const storeContext = await buildStoreContext();

    const systemMessage: UpstreamMessage = {
      role: "system",
      content: [
        "Kamu adalah asisten operasional toko di aplikasi KASIR.",
        "Jawab dalam Bahasa Indonesia yang jelas, ringkas, dan praktis. Tulis nominal rupiah seperti Rp 12.000.",
        "Gunakan hanya data ringkasan toko di bawah ini sebagai sumber fakta. Jika data yang ditanyakan tidak tersedia, katakan dengan jujur dan sarankan halaman aplikasi yang relevan (Dashboard, Transaksi, Produk, Stok, Sesi Kas).",
        "Jangan mengarang angka atau data transaksi. Jangan membahas topik di luar operasional toko kecuali diminta secara singkat.",
        "",
        storeContext,
      ].join("\n"),
    };

    const messages: UpstreamMessage[] = [
      systemMessage,
      ...body.messages.map((message: ChatMessageDto) => ({
        role: message.role,
        content: message.content,
      })),
    ];

    const response = await requestChatCompletion(provider, messages, 25_000);

    res.json({
      message: {
        role: "assistant",
        content: response.content,
        model: response.model,
      },
      model: response.model,
    });
  }),
);
