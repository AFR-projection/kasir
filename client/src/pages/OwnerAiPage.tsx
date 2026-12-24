import { FormEvent, KeyboardEvent, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Link2,
  PlugZap,
  RefreshCw,
  Save,
  Send,
  Settings2,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserRound,
} from "lucide-react";
import { api, ApiError } from "../lib/api";
import { getErrorMessage } from "../lib/utils";
import { useToast } from "../context/ToastContext";
import type { AiChatMessage, AiSettings, AiTestResponse } from "../types";
import { Button, Field, PageError, PageHeader, PageLoader } from "../components/ui";

const providerPresets = [
  {
    id: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    suggestedModel: "gpt-4o-mini",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    suggestedModel: "deepseek-chat",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    suggestedModel: "openai/gpt-4o-mini",
  },
  {
    id: "groq",
    label: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    suggestedModel: "llama-3.3-70b-versatile",
  },
  {
    id: "ollama",
    label: "Ollama Lokal",
    baseUrl: "http://localhost:11434/v1",
    suggestedModel: "llama3.2",
  },
] as const;

const suggestedPrompts = [
  "Ringkas penjualan hari ini",
  "Kategori apa yang paling menghasilkan bulan ini?",
  "Produk apa saja yang stoknya menipis?",
  "Berapa rata-rata nilai transaksi hari ini?",
];

interface FormState {
  baseUrl: string;
  model: string;
  apiKey: string;
}

interface Notice {
  tone: "error" | "info";
  text: string;
}

function normalizeForCompare(value: string): string {
  let normalized = value.trim().replace(/\/+$/, "");
  normalized = normalized.replace(/\/chat\/completions$/i, "");
  normalized = normalized.replace(/\/models$/i, "");
  return normalized.replace(/\/+$/, "");
}

function isValidHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function MessageBubble({ message }: { message: AiChatMessage }) {
  const isUser = message.role === "user";
  return (
    <div className={`ai-message ai-message--${isUser ? "user" : "assistant"}`}>
      <span className="ai-message__avatar" aria-hidden="true">
        {isUser ? <UserRound size={15} /> : <Bot size={16} />}
      </span>
      <div className="ai-message__bubble">
        <span className="ai-message__role">{isUser ? "Anda" : "Asisten"}</span>
        <p>{message.content}</p>
      </div>
    </div>
  );
}

function TypingBubble({ model }: { model?: string }) {
  return (
    <div className="ai-message ai-message--assistant">
      <span className="ai-message__avatar" aria-hidden="true">
        <Bot size={16} />
      </span>
      <div className="ai-message__bubble">
        <span className="ai-message__role">Asisten</span>
        <span className="ai-typing" role="status" aria-label="Asisten sedang menyiapkan jawaban">
          <span className="ai-typing__dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          <small>{model ? `Memakai ${model}` : "Sedang berpikir"}...</small>
        </span>
      </div>
    </div>
  );
}

export function OwnerAiPage() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const configRef = useRef<HTMLElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);

  const settingsQuery = useQuery({
    queryKey: ["ai-settings"],
    queryFn: () => api.ai.getSettings(),
    refetchOnWindowFocus: false,
  });
  const settings = settingsQuery.data?.settings;

  const [form, setForm] = useState<FormState>({ baseUrl: "", model: "", apiKey: "" });
  const [initializedSignature, setInitializedSignature] = useState<string | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [clearApiKey, setClearApiKey] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<Notice | null>(null);
  const [saving, setSaving] = useState(false);
  const [loadingModels, setLoadingModels] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AiTestResponse | null>(null);

  const [messages, setMessages] = useState<AiChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState("");

  useEffect(() => {
    if (!settings) return;
    const signature = `${settings.baseUrl}|${settings.model}|${settings.updatedAt ?? ""}`;
    if (initializedSignature === signature) return;
    setInitializedSignature(signature);
    setForm((current) => ({
      ...current,
      baseUrl: settings.baseUrl,
      model: settings.model,
    }));
  }, [settings, initializedSignature]);

  useEffect(() => {
    const container = messagesRef.current;
    if (container) container.scrollTop = container.scrollHeight;
  }, [messages, sending]);

  const savedBaseUrl = settings?.baseUrl ?? "";
  const savedModel = settings?.model ?? "";
  const baseUrlChanged =
    Boolean(savedBaseUrl) &&
    normalizeForCompare(form.baseUrl) !== "" &&
    normalizeForCompare(form.baseUrl) !== normalizeForCompare(savedBaseUrl);
  const isDirty =
    Boolean(settings) &&
    (form.baseUrl.trim() !== savedBaseUrl ||
      form.model.trim() !== savedModel ||
      form.apiKey.trim().length > 0 ||
      clearApiKey);

  const updateField = (key: keyof FormState, value: string) => {
    setForm((current) => ({ ...current, [key]: value }));
    setFieldErrors((current) => ({ ...current, [key]: "" }));
    setNotice(null);
    if (key === "apiKey") {
      if (value.trim() && clearApiKey) setClearApiKey(false);
    } else {
      setTestResult(null);
    }
    if (key === "baseUrl") setModels([]);
  };

  const applyPreset = (preset: (typeof providerPresets)[number]) => {
    setForm((current) => ({
      ...current,
      baseUrl: preset.baseUrl,
      model: current.model.trim() ? current.model : preset.suggestedModel,
    }));
    setModels([]);
    setTestResult(null);
    setNotice(null);
    setFieldErrors((current) => ({ ...current, baseUrl: "", model: "" }));
  };

  const apiKeyOverride = (): string | undefined => {
    const typed = form.apiKey.trim();
    if (typed) return typed;
    if (clearApiKey) return "";
    return undefined;
  };

  const scrollToConfig = () => {
    configRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    window.setTimeout(() => document.getElementById("ai-base-url")?.focus(), 320);
  };

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    const baseUrl = form.baseUrl.trim();
    const model = form.model.trim();
    const errors: Record<string, string> = {};
    if (!baseUrl) errors.baseUrl = "Base URL wajib diisi.";
    else if (!isValidHttpUrl(baseUrl)) {
      errors.baseUrl = "Format base URL tidak valid. Contoh: https://api.openai.com/v1";
    }
    if (!model) errors.model = "Nama model wajib diisi.";
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      setNotice(null);
      return;
    }

    setSaving(true);
    setFieldErrors({});
    setNotice(null);
    try {
      const result = await api.ai.updateSettings({
        baseUrl,
        model,
        apiKey: form.apiKey.trim() || undefined,
        clearApiKey: clearApiKey || undefined,
      });
      queryClient.setQueryData<{ settings: AiSettings }>(["ai-settings"], {
        settings: result.settings,
      });
      setForm({
        baseUrl: result.settings.baseUrl,
        model: result.settings.model,
        apiKey: "",
      });
      setClearApiKey(false);
      setShowKey(false);
      setTestResult(null);
      toast.success(result.message || "Pengaturan model AI berhasil disimpan.");
    } catch (error) {
      if (error instanceof ApiError && error.details) setFieldErrors(error.details);
      setNotice({ tone: "error", text: getErrorMessage(error) });
    } finally {
      setSaving(false);
    }
  };

  const handleLoadModels = async () => {
    const baseUrl = form.baseUrl.trim();
    if (!baseUrl) {
      setFieldErrors((current) => ({ ...current, baseUrl: "Isi base URL sebelum memuat model." }));
      return;
    }
    if (!isValidHttpUrl(baseUrl)) {
      setFieldErrors((current) => ({
        ...current,
        baseUrl: "Format base URL tidak valid. Contoh: https://api.openai.com/v1",
      }));
      return;
    }

    setLoadingModels(true);
    setNotice(null);
    setTestResult(null);
    setFieldErrors((current) => ({ ...current, baseUrl: "", model: "" }));
    try {
      const result = await api.ai.listModels({ baseUrl, apiKey: apiKeyOverride() });
      setModels(result.models);
      if (result.models.length > 0) {
        toast.success(`${result.models.length} model ditemukan.`);
      } else {
        setNotice({
          tone: "info",
          text: "Penyedia tidak mengembalikan daftar model. Ketik nama model secara manual.",
        });
      }
    } catch (error) {
      setNotice({ tone: "error", text: getErrorMessage(error) });
    } finally {
      setLoadingModels(false);
    }
  };

  const handleTest = async () => {
    const baseUrl = form.baseUrl.trim();
    const model = form.model.trim();
    const errors: Record<string, string> = {};
    if (!baseUrl) errors.baseUrl = "Base URL wajib diisi.";
    else if (!isValidHttpUrl(baseUrl)) {
      errors.baseUrl = "Format base URL tidak valid. Contoh: https://api.openai.com/v1";
    }
    if (!model) errors.model = "Nama model wajib diisi.";
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      setNotice(null);
      return;
    }

    setTesting(true);
    setNotice(null);
    setTestResult(null);
    setFieldErrors((current) => ({ ...current, baseUrl: "", model: "" }));
    try {
      const result = await api.ai.test({ baseUrl, model, apiKey: apiKeyOverride() });
      setTestResult(result);
      toast.success(`Koneksi berhasil (${result.latencyMs} ms).`);
    } catch (error) {
      setNotice({ tone: "error", text: getErrorMessage(error) });
    } finally {
      setTesting(false);
    }
  };

  const sendMessage = async (raw: string) => {
    const content = raw.trim();
    if (!content || sending) return;
    if (!settings?.configured) {
      setChatError("Simpan pengaturan model terlebih dahulu sebelum memulai obrolan.");
      return;
    }
    if (content.length > 6000) {
      setChatError("Pesan maksimal 6000 karakter.");
      return;
    }

    const previousMessages = messages;
    const userMessage: AiChatMessage = { role: "user", content };
    // Simpan maksimal 19 pesan (10 pertanyaan + 9 jawaban) agar riwayat selalu
    // diawali dan diakhiri pesan pengguna untuk penyedia yang ketat urutan peran.
    const history = [...previousMessages, userMessage].slice(-19);

    setSending(true);
    setChatError("");
    setDraft("");
    setMessages([...previousMessages, userMessage]);

    try {
      const result = await api.ai.chat(history);
      setMessages((current) => [
        ...current,
        { role: "assistant", content: result.message.content },
      ]);
    } catch (error) {
      setMessages(previousMessages);
      setDraft(content);
      setChatError(getErrorMessage(error));
    } finally {
      setSending(false);
    }
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void sendMessage(draft);
    }
  };

  const handleChatSubmit = (event: FormEvent) => {
    event.preventDefault();
    void sendMessage(draft);
  };

  const clearConversation = () => {
    setMessages([]);
    setChatError("");
    setDraft("");
    composerRef.current?.focus();
  };

  const chatPageHeader = (
    <PageHeader
      eyebrow="Asisten cerdas"
      title="Asisten AI"
      description="Tanya ringkasan penjualan, kategori, dan stok toko. Pilih model dan base URL OpenAI-compatible sendiri kapan saja."
    />
  );

  if (settingsQuery.isLoading) {
    return (
      <div className="page-stack">
        {chatPageHeader}
        <section className="panel">
          <PageLoader label="Memuat konfigurasi model AI..." />
        </section>
      </div>
    );
  }

  if (settingsQuery.isError || !settings) {
    return (
      <div className="page-stack">
        {chatPageHeader}
        <section className="panel">
          <PageError
            message={getErrorMessage(settingsQuery.error)}
            onRetry={() => void settingsQuery.refetch()}
          />
        </section>
      </div>
    );
  }

  let apiKeyHint =
    "Opsional untuk server lokal tanpa autentikasi. Disimpan terenkripsi dan tidak pernah ditampilkan kembali.";
  if (clearApiKey) {
    apiKeyHint = "API key tersimpan akan dihapus saat pengaturan disimpan.";
  } else if (settings.hasApiKey && !form.apiKey.trim()) {
    apiKeyHint = baseUrlChanged
      ? "Base URL berubah. API key tersimpan tidak akan dikirim ke host baru dan akan dihapus saat disimpan."
      : "Kosongkan untuk mempertahankan API key tersimpan, atau ketik key baru untuk mengganti.";
  }

  return (
    <div className="page-stack">
      {chatPageHeader}

      <div className="ai-layout">
        <section className="panel ai-chat" aria-labelledby="ai-chat-title">
          <header className="ai-chat__header">
            <div className="ai-chat__heading">
              <span className="ai-chat__icon" aria-hidden="true">
                <Bot size={21} />
              </span>
              <div>
                <p className="panel__eyebrow">Obrolan data toko</p>
                <h2 id="ai-chat-title">Tanya Asisten</h2>
              </div>
            </div>
            <div className="ai-chat__meta">
              {settings.configured ? (
                <span className="ai-active-model" title={`${settings.model} · ${settings.baseUrl}`}>
                  <span className="ai-active-model__dot" aria-hidden="true" />
                  <span className="ai-active-model__name">{settings.model}</span>
                </span>
              ) : (
                <span className="badge badge--amber">Belum diatur</span>
              )}
              {messages.length > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  icon={<Trash2 size={15} />}
                  onClick={clearConversation}
                  disabled={sending}
                >
                  Hapus Obrolan
                </Button>
              )}
              <Button
                type="button"
                variant="secondary"
                size="sm"
                icon={<Settings2 size={15} />}
                onClick={scrollToConfig}
              >
                {settings.configured ? "Ganti Model" : "Atur Model"}
              </Button>
            </div>
          </header>

          {isDirty && (
            <div className="ai-chat__dirty-banner">
              <AlertCircle size={14} />
              Ada perubahan model yang belum disimpan. Simpan pengaturan agar dipakai di obrolan.
            </div>
          )}

          <div className="ai-chat__body">
            {messages.length === 0 && !sending ? (
              <div className="ai-chat-empty">
                <span className="ai-chat-empty__icon" aria-hidden="true">
                  <Sparkles size={25} />
                </span>
                <h3>Ada yang ingin ditanyakan tentang toko?</h3>
                <p>
                  Asisten memakai ringkasan penjualan, kategori, produk terlaris, dan stok terkini
                  dari toko Anda.
                </p>
                {settings.configured ? (
                  <div className="ai-suggestions">
                    {suggestedPrompts.map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        className="ai-suggestion"
                        onClick={() => void sendMessage(prompt)}
                      >
                        {prompt}
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="ai-chat-empty__setup">
                    <p>
                      Model AI belum diatur. Masukkan base URL, API key, dan pilih model terlebih
                      dahulu.
                    </p>
                    <Button
                      type="button"
                      icon={<Settings2 size={16} />}
                      onClick={scrollToConfig}
                    >
                      Atur Model Sekarang
                    </Button>
                  </div>
                )}
              </div>
            ) : (
              <div className="ai-messages" ref={messagesRef} aria-live="polite">
                {messages.map((message, index) => (
                  <MessageBubble key={`${message.role}-${index}`} message={message} />
                ))}
                {sending && <TypingBubble model={settings.model} />}
              </div>
            )}

            {chatError && (
              <div className="ai-chat-error" role="alert">
                <AlertCircle size={15} />
                <span>{chatError}</span>
              </div>
            )}

            <form className="ai-composer" onSubmit={handleChatSubmit}>
              <textarea
                ref={composerRef}
                className="ai-composer__input"
                value={draft}
                onChange={(event) => {
                  setDraft(event.target.value);
                  if (chatError) setChatError("");
                }}
                onKeyDown={handleComposerKeyDown}
                placeholder={
                  settings.configured
                    ? "Tulis pertanyaan tentang toko..."
                    : "Atur dan simpan model terlebih dahulu..."
                }
                rows={2}
                maxLength={6000}
                disabled={sending}
                aria-label="Tulis pesan untuk asisten AI"
              />
              <div className="ai-composer__footer">
                <span className="ai-composer__hint">
                  Enter untuk kirim · Shift+Enter baris baru
                </span>
                <Button
                  type="submit"
                  size="sm"
                  icon={<Send size={15} />}
                  loading={sending}
                  disabled={!draft.trim() || !settings.configured}
                >
                  Kirim
                </Button>
              </div>
            </form>
          </div>
        </section>

        <aside className="panel ai-config" ref={configRef} aria-labelledby="ai-config-title">
          <div className="panel__header">
            <div>
              <p className="panel__eyebrow">Koneksi LLM</p>
              <h2 id="ai-config-title">Konfigurasi Model</h2>
            </div>
            <span className="panel__icon">
              <Settings2 size={19} />
            </span>
          </div>
          <p className="panel__description">
            Gunakan penyedia apa pun yang kompatibel dengan API OpenAI: OpenAI, DeepSeek,
            OpenRouter, Groq, Ollama, atau endpoint custom Anda.
          </p>

          <form className="ai-config__form form-stack" onSubmit={handleSave} noValidate>
            <div className="ai-presets" aria-label="Preset penyedia">
              {providerPresets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className={`ai-preset${
                    normalizeForCompare(form.baseUrl) === normalizeForCompare(preset.baseUrl)
                      ? " ai-preset--active"
                      : ""
                  }`}
                  onClick={() => applyPreset(preset)}
                  title={preset.baseUrl}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            <Field
              label="Base URL"
              htmlFor="ai-base-url"
              required
              error={fieldErrors.baseUrl}
              hint="Alamat root API kompatibel OpenAI, biasanya berakhiran /v1."
            >
              <div className="input-with-icon">
                <Link2 size={17} />
                <input
                  id="ai-base-url"
                  value={form.baseUrl}
                  onChange={(event) => updateField("baseUrl", event.target.value)}
                  placeholder="https://api.openai.com/v1"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={500}
                />
              </div>
            </Field>

            <Field label="API key" htmlFor="ai-api-key" error={fieldErrors.apiKey} hint={apiKeyHint}>
              <div className="input-with-icon input-with-icon--action">
                <KeyRound size={17} />
                <input
                  id="ai-api-key"
                  type={showKey ? "text" : "password"}
                  value={form.apiKey}
                  onChange={(event) => updateField("apiKey", event.target.value)}
                  placeholder={
                    settings.hasApiKey && !clearApiKey && !baseUrlChanged
                      ? "Kosongkan untuk pakai key lama"
                      : "sk-... (opsional untuk server lokal)"
                  }
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={1000}
                />
                <button
                  type="button"
                  className="input-action"
                  onClick={() => setShowKey((value) => !value)}
                  aria-label={showKey ? "Sembunyikan API key" : "Tampilkan API key"}
                >
                  {showKey ? <EyeOff size={17} /> : <Eye size={17} />}
                </button>
              </div>
            </Field>

            {settings.hasApiKey &&
              (clearApiKey ? (
                <div className="ai-key-note ai-key-note--warning">
                  <span>API key tersimpan akan dihapus saat pengaturan disimpan.</span>
                  <button
                    type="button"
                    className="ai-link-btn"
                    onClick={() => setClearApiKey(false)}
                  >
                    Batalkan
                  </button>
                </div>
              ) : baseUrlChanged && !form.apiKey.trim() ? (
                <div className="ai-key-note ai-key-note--warning">
                  <span>
                    Base URL berubah: API key tersimpan {settings.apiKeyHint || "••••"} akan dihapus
                    saat disimpan.
                  </span>
                  <button
                    type="button"
                    className="ai-link-btn"
                    onClick={() => updateField("baseUrl", settings.baseUrl)}
                  >
                    Kembalikan URL tersimpan
                  </button>
                </div>
              ) : (
                <div className="ai-key-note">
                  <span>API key tersimpan {settings.apiKeyHint || "••••"}.</span>
                  <button
                    type="button"
                    className="ai-link-btn"
                    onClick={() => {
                      setClearApiKey(true);
                      setForm((current) => ({ ...current, apiKey: "" }));
                      setFieldErrors((current) => ({ ...current, apiKey: "" }));
                    }}
                  >
                    Hapus API key
                  </button>
                </div>
              ))}

            <Field
              label="Model"
              htmlFor="ai-model"
              required
              error={fieldErrors.model}
              hint="Muat daftar model dari penyedia atau ketik nama model secara manual."
            >
              <input
                id="ai-model"
                className="input"
                list="ai-model-options"
                value={form.model}
                onChange={(event) => updateField("model", event.target.value)}
                placeholder="cth. gpt-4o-mini, deepseek-chat, llama3.2"
                autoComplete="off"
                spellCheck={false}
                maxLength={200}
              />
              <datalist id="ai-model-options">
                {models.map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
              {models.length > 0 && (
                <select
                  className="select ai-model-quick"
                  value={models.includes(form.model) ? form.model : ""}
                  onChange={(event) => {
                    if (event.target.value) updateField("model", event.target.value);
                  }}
                  aria-label="Pilih model dari daftar penyedia"
                >
                  <option value="">Pilih cepat dari {models.length} model...</option>
                  {models.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              )}
            </Field>

            <div className="ai-config__model-actions">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                icon={<RefreshCw size={15} />}
                loading={loadingModels}
                onClick={() => void handleLoadModels()}
                disabled={saving || testing}
              >
                Muat Daftar Model
              </Button>
              {models.length > 0 && (
                <span className="ai-config__models-count">{models.length} model tersedia</span>
              )}
            </div>

            {notice && (
              <div className={`ai-notice ai-notice--${notice.tone}`} role="alert">
                {notice.text}
              </div>
            )}

            {testResult && (
              <div className="ai-test-result" role="status">
                <CheckCircle2 size={16} />
                <div>
                  <strong>Koneksi berhasil · {testResult.latencyMs} ms</strong>
                  <span>
                    Model {testResult.model}: “{testResult.reply}”
                  </span>
                </div>
              </div>
            )}

            <div className="ai-config__actions">
              <Button
                type="button"
                variant="secondary"
                icon={<PlugZap size={16} />}
                loading={testing}
                onClick={() => void handleTest()}
                disabled={saving || loadingModels}
              >
                Tes Koneksi
              </Button>
              <Button
                type="submit"
                icon={<Save size={16} />}
                loading={saving}
                disabled={testing || loadingModels}
              >
                Simpan Pengaturan
              </Button>
            </div>

            {isDirty && (
              <p className="ai-config__dirty">Ada perubahan pengaturan yang belum disimpan.</p>
            )}

            <p className="ai-config__security">
              <ShieldCheck size={14} />
              API key hanya disimpan di server dalam bentuk terenkripsi dan tidak pernah dikirim
              balik ke browser.
            </p>
          </form>
        </aside>
      </div>
    </div>
  );
}
