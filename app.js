const $ = (id) => document.getElementById(id);

const GRADIO_PATH = "/gradio_api";
const JOB_TIMEOUT_MS = 15 * 60 * 1000;

function randId(length = 10) {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < length; i += 1) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

function authHeaders(token) {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

const FAL_QUEUE = "https://queue.fal.run";

// Model fal.ai yang dipakai. Semuanya memakai protokol queue yang sama; yang
// berbeda hanya nama field gambar dan dukungan negative prompt.
const FAL_MODELS = [
  {
    key: "happy-wan",
    label: "HappyWan",
    model: "alibaba/happy-wan/image-to-video",
    imageField: "start_image_url",
    negative: false,
  },
  {
    key: "kling-v3-standard",
    label: "Kling v3 Standard",
    model: "fal-ai/kling-video/v3/standard/image-to-video",
    imageField: "start_image_url",
    negative: true,
  },
  {
    key: "seedance-2.6-flash",
    label: "Seedance 2.6 Flash",
    model: "bytedance/seedance-2.6/flash/image-to-video",
    imageField: "image_url",
    negative: false,
  },
  {
    key: "veo31-fast",
    label: "Veo 3.1 Fast",
    model: "fal-ai/veo3.1/fast/image-to-video",
    imageField: "image_url",
    negative: true,
  },
  {
    key: "h3-max-turbo",
    label: "MiniMax H3 Max Turbo",
    model: "minimax/h3-max-turbo/image-to-video",
    imageField: "image_url",
    negative: false,
  },
];

function falModel(key) {
  return FAL_MODELS.find((item) => item.key === key) || FAL_MODELS[0];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Gambar tidak bisa dibaca."));
    reader.readAsDataURL(file);
  });
}

async function falErrorBody(response) {
  const body = await response.text();
  let detail = body;
  try {
    const parsed = JSON.parse(body);
    detail = parsed.detail || parsed.message || parsed.error || body;
  } catch {
    /* pakai teks mentah */
  }
  return `fal.ai HTTP ${response.status}: ${String(detail).slice(0, 180)}`;
}

async function submitFal(provider, settings, file, onStatus) {
  if (!settings.falKey) throw new Error("API key fal.ai belum diisi (Pengaturan lanjutan).");
  const dataUrl = await fileToDataUrl(file);
  const payload = { prompt: settings.prompt, [provider.imageField]: dataUrl };
  if (provider.negative && settings.negative) payload.negative_prompt = settings.negative;
  const headers = { "Content-Type": "application/json", Authorization: `Key ${settings.falKey}` };

  onStatus(`Mengirim ke ${provider.label}`);
  const submit = await fetch(`${FAL_QUEUE}/${provider.model}`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  if (!submit.ok) throw new Error(await falErrorBody(submit));
  const job = await submit.json();

  const deadline = Date.now() + JOB_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(2500);
    const statusResponse = await fetch(job.status_url, { headers });
    if (!statusResponse.ok) throw new Error(await falErrorBody(statusResponse));
    const status = await statusResponse.json();
    if (status.status === "COMPLETED") {
      const resultResponse = await fetch(job.response_url, { headers });
      if (!resultResponse.ok) throw new Error(await falErrorBody(resultResponse));
      const [found] = findVideo(await resultResponse.json());
      if (!found) throw new Error("Respons fal.ai tidak berisi berkas video.");
      return found;
    }
    if (status.status === "FAILED") throw new Error(status.error || "Job fal.ai gagal.");
    onStatus(
      typeof status.queue_position === "number" && status.queue_position > 0
        ? `Antrean fal.ai · posisi ${status.queue_position}`
        : "Merender di fal.ai"
    );
  }
  throw new Error("Waktu tunggu fal.ai habis (15 menit).");
}

const state = {
  file: null,
  busy: false,
  startedAt: 0,
  timer: null,
  lastSettings: null,
  gallery: [],
};

const endpointCache = new Map();

/* ---------------- helpers ---------------- */
function toast(message, kind = "info") {
  const el = document.createElement("div");
  el.className = `toast${kind === "error" ? " toast--error" : kind === "ok" ? " toast--ok" : ""}`;
  el.textContent = message;
  $("toasts").appendChild(el);
  setTimeout(() => el.remove(), 7000);
}

function humanWait(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours && minutes) return `${hours} jam ${minutes} menit`;
  if (hours) return `${hours} jam`;
  if (minutes) return `${minutes} menit`;
  return `${total} detik`;
}

function classify(message) {
  const text = String(message || "");
  const lowered = text.toLowerCase();

  if (lowered.includes("fal.ai http 401") || lowered.includes("fal.ai http 403")) {
    return { quota: false, label: "API key fal.ai ditolak" };
  }
  if (
    lowered.includes("fal.ai http 402") ||
    lowered.includes("balance") ||
    lowered.includes("insufficient") ||
    lowered.includes("exhausted")
  ) {
    return { quota: true, daily: false, resetAt: null, label: "saldo fal.ai habis" };
  }
  if (lowered.includes("fal.ai http 422")) {
    return { quota: false, label: "model menolak parameter (422)" };
  }
  if (lowered.includes("failed to fetch") || lowered.includes("networkerror")) {
    return { quota: false, label: "gagal menghubungi penyedia (jaringan/CORS)" };
  }
  return { quota: false, label: text.slice(0, 160) || "error tidak dikenal" };
}

function findVideo(node, found = []) {
  if (typeof node === "string") {
    if (/\.(mp4|webm|mov)(\?|$)/i.test(node) && !found.includes(node)) found.push(node);
  } else if (Array.isArray(node)) {
    node.forEach((item) => findVideo(item, found));
  } else if (node && typeof node === "object") {
    ["video", "url", "path", "value", "name"].forEach((key) => {
      if (key in node) findVideo(node[key], found);
    });
  }
  return found;
}

/* ---------------- protokol Gradio (queue API) ---------------- */
async function getEndpoint(space, apiName, token) {
  const key = `${space}|${apiName}`;
  if (!endpointCache.has(key)) {
    const promise = (async () => {
      const [configResponse, infoResponse] = await Promise.all([
        fetch(`${space}/config`, { headers: authHeaders(token) }),
        fetch(`${space}${GRADIO_PATH}/info`, { headers: authHeaders(token) }),
      ]);
      if (!configResponse.ok) throw new Error(`Endpoint tidak dapat dibaca (HTTP ${configResponse.status}).`);
      if (!infoResponse.ok) throw new Error(`Info endpoint tidak tersedia (HTTP ${infoResponse.status}).`);

      const config = await configResponse.json();
      const info = await infoResponse.json();
      const name = apiName.replace(/^\//, "");

      const fnIndex = (config.dependencies || []).findIndex((dependency) => dependency.api_name === name);
      if (fnIndex < 0) throw new Error(`Endpoint ${apiName} tidak tersedia di server ini.`);

      const parameters = info.named_endpoints?.[`/${name}`]?.parameters || [];
      if (!parameters.length) throw new Error(`Parameter ${apiName} tidak terbaca dari server.`);

      const paramNames = parameters.map((parameter) => parameter.parameter_name);
      const specs = parameters.map((parameter) => ({
        name: parameter.parameter_name,
        kind: parameter.type?.type || null,
        enum: Array.isArray(parameter.type?.enum) ? parameter.type.enum : null,
        default: parameter.parameter_has_default ? parameter.parameter_default : null,
        ...parseRange(parameter.type?.description),
      }));

      return { fnIndex, paramNames, specs };
    })();
    endpointCache.set(key, promise);
  }
  try {
    return await endpointCache.get(key);
  } catch (error) {
    endpointCache.delete(key);
    throw error;
  }
}

function parseRange(description) {
  const match = String(description || "").match(/between\s+(-?[\d.]+)\s+and\s+(-?[\d.]+)/i);
  if (!match) return { min: null, max: null };
  return { min: Number(match[1]), max: Number(match[2]) };
}

function coerceValue(value, spec) {
  if (value && typeof value === "object" && value.meta?._type) return value;
  if (value === null || value === undefined) return spec.default ?? null;

  if (spec.enum) {
    if (spec.enum.includes(value)) return value;
    const numeric = typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
    if (!Number.isNaN(numeric) && spec.enum.includes(numeric)) return numeric;
    if (spec.enum.includes(String(value))) return String(value);
    return spec.default ?? spec.enum[0];
  }

  if (spec.kind === "number" && typeof value === "number") {
    let clamped = value;
    if (spec.min !== null && clamped < spec.min) clamped = spec.min;
    if (spec.max !== null && clamped > spec.max) clamped = spec.max;
    if (clamped !== value) console.warn(`${spec.name} disesuaikan dari ${value} ke ${clamped}`);
    return clamped;
  }

  return value;
}

function toPositional(params, specs, apiName, lenient = false) {
  const known = specs.map((spec) => spec.name);
  const unknown = Object.keys(params).filter((key) => !known.includes(key));
  if (unknown.length && !lenient) {
    throw new Error(`Parameter ${unknown.join(", ")} tidak dikenal oleh ${apiName}.`);
  }
  return specs.map((spec) => coerceValue(spec.name in params ? params[spec.name] : null, spec));
}

function buildGeneric(settings, file) {
  const frames = Math.max(9, Math.round((settings.duration * 24) / 8) * 8 + 1);
  return {
    input_image: file,
    image: file,
    init_image: file,
    first_frame: file,
    prompt: settings.prompt,
    negative_prompt: settings.negative,
    steps: settings.steps,
    num_inference_steps: settings.steps,
    duration_seconds: settings.duration,
    num_frames: frames,
    video_length: frames,
    fps: 24,
    width: 704,
    height: 480,
    seed: Math.max(0, settings.seed),
    randomize_seed: settings.seed < 0,
    guidance_scale: settings.guidance,
    guidance: settings.guidance,
    video_component: true,
  };
}

async function uploadImage(space, file, token) {
  const form = new FormData();
  form.append("files", file, file.name || "input.jpg");
  const response = await fetch(`${space}${GRADIO_PATH}/upload?upload_id=${randId()}`, {
    method: "POST",
    headers: authHeaders(token),
    body: form,
  });
  if (response.status === 401) throw new Error("Endpoint Gradio menolak akses (401).");
  if (!response.ok) throw new Error(`Gagal mengunggah gambar (HTTP ${response.status}).`);
  const paths = await response.json();
  if (!Array.isArray(paths) || !paths.length) throw new Error("Server tidak menerima berkas gambar.");
  return { path: paths[0], meta: { _type: "gradio.FileData" } };
}

async function queueJoin(space, { fnIndex, data, sessionHash, token }) {
  const response = await fetch(`${space}${GRADIO_PATH}/queue/join`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(token) },
    body: JSON.stringify({ data, fn_index: fnIndex, session_hash: sessionHash }),
  });
  if (response.status === 503) throw new Error("Antrean server sedang penuh, coba lagi sebentar.");
  if (response.status === 401) throw new Error("Endpoint Gradio menolak akses (401).");
  if (!response.ok) throw new Error(`Server menolak permintaan (HTTP ${response.status}).`);
  const body = await response.json();
  if (!body.event_id) throw new Error("Server tidak memberi event_id.");
  return body.event_id;
}

async function* queueStream(space, sessionHash, signal, token) {
  const response = await fetch(
    `${space}${GRADIO_PATH}/queue/data?session_hash=${sessionHash}`,
    { headers: authHeaders(token), signal }
  );
  if (!response.ok || !response.body) {
    throw new Error(`Koneksi progres gagal (HTTP ${response.status}).`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    const chunks = buffer.split("\n\n");
    buffer = chunks.pop();

    for (const chunk of chunks) {
      const payload = chunk
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (!payload) continue;
      try {
        yield JSON.parse(payload);
      } catch {
        /* potongan bukan JSON lengkap, abaikan */
      }
    }
  }
}

async function submitOnce(provider, settings, file, onStatus) {
  const { url: space } = provider;
  const token = "";

  const { fnIndex, specs } = await getEndpoint(space, provider.api, token);
  const fileData = await uploadImage(space, file, token);
  const sessionHash = randId();
  const eventId = await queueJoin(space, {
    fnIndex,
    data: toPositional(provider.build(settings, fileData), specs, provider.api, provider.lenient),
    sessionHash,
    token,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), JOB_TIMEOUT_MS);

  try {
    for await (const message of queueStream(space, sessionHash, controller.signal, token)) {
      if (message.event_id && message.event_id !== eventId) continue;

      if (message.msg === "process_completed") {
        const output = message.output || {};
        if (message.success === false || output.error) {
          throw new Error(output.error || output.title || "Server gagal memproses permintaan.");
        }
        return output.data;
      }
      if (message.msg === "unexpected_error" || message.msg === "queue_full") {
        throw new Error(message.output?.error || message.title || "Server mengembalikan error.");
      }
      onStatus(message);
    }
    throw new Error("Koneksi ke server terputus sebelum video selesai.");
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/* ---------------- UI rendering ---------------- */
function showOverlay(stage, detail, progress) {
  $("stagePlaceholder").hidden = true;
  $("stageOverlay").hidden = false;
  $("stageStage").textContent = stage;
  $("stageDetail").textContent = detail;

  const bar = $("bar");
  if (typeof progress === "number" && progress > 0) {
    bar.classList.remove("is-indeterminate");
    $("barFill").style.width = `${Math.min(100, Math.round(progress * 100))}%`;
    $("stagePercent").textContent = `${Math.round(progress * 100)}%`;
  } else {
    bar.classList.add("is-indeterminate");
    $("stagePercent").textContent = "—";
  }

  clearInterval(state.timer);
  const tick = () => {
    $("stageTimer").textContent = `${((Date.now() - state.startedAt) / 1000).toFixed(1)} s`;
  };
  tick();
  state.timer = setInterval(tick, 200);
}

function hideOverlay() {
  $("stageOverlay").hidden = true;
  clearInterval(state.timer);
  if (!$("resultVideo").src) $("stagePlaceholder").hidden = false;
}

function renderStatus(message, provider, credential) {
  const where = `${provider.label} · ${credential}`;

  if (message.msg === "estimation") {
    const rank = message.rank ?? message.queue_position;
    const note = rank ? `posisi antrean ${rank}` : "menunggu giliran";
    showOverlay("Mengantre", `${where} · ${note}`);
    return;
  }

  if (message.msg === "process_starts") {
    const eta = message.eta ? ` · perkiraan ${Math.round(message.eta)}s` : "";
    showOverlay("Merender video", `${where}${eta}`);
    return;
  }

  if (message.msg === "process_generating" || message.msg === "process_streaming") {
    const progressData = message.progress_data || message.output?.progress_data;
    if (Array.isArray(progressData) && progressData.length) {
      const values = progressData
        .map((entry) => (typeof entry.progress === "number" ? entry.progress : null))
        .filter((value) => value !== null);
      if (values.length) {
        let pct = values.reduce((a, b) => a + b, 0) / values.length;
        if (pct > 1.5) pct /= 100;
        const desc = progressData[0]?.desc || "Membangun frame video";
        showOverlay("Merender video", `${where} · ${desc}`, pct);
        return;
      }
    }
    showOverlay("Merender video", where);
  }
}

function showResult({ videoUrl, provider, seed, elapsed, duration, steps, mime }) {
  const video = $("resultVideo");
  video.src = videoUrl;
  video.hidden = false;
  video.play().catch(() => {});
  $("stagePlaceholder").hidden = true;
  $("errorBox").hidden = true;

  $("metaStrip").hidden = false;
  $("metaModel").textContent = provider.label;
  $("metaSeed").textContent = `seed ${seed}`;
  $("metaDuration").textContent =
    typeof steps === "string" ? steps : `${duration.toFixed(1)} s · ${steps} langkah`;
  $("metaElapsed").textContent = `${elapsed.toFixed(1)} s proses`;

  const download = $("downloadBtn");
  download.href = videoUrl;
  const fromMime = /mp4/i.test(mime || "") ? "mp4" : /webm/i.test(mime || "") ? "webm" : null;
  const extension = fromMime || /\.(webm|mp4)(?:$|\?)/i.exec(videoUrl)?.[1] || "mp4";
  download.setAttribute("download", `motion-studio-${Date.now()}.${extension}`);
  download.hidden = false;
  $("reuseBtn").hidden = false;
}

function localServerHint() {
  if ($("customUrl").value.trim()) return "";
  if (state.watchdog && state.watchdog.healthy) return "";
  return (
    " Server GPU milikmu juga belum terhubung: jalankan `python local/serve.py` di PC-mu lalu muat ulang" +
    " halaman ini — generasi akan memakai GPU-mu sendiri tanpa kredit penyedia mana pun."
  );
}

function showError(message) {
  $("errorBox").hidden = false;
  $("errorText").textContent = message;
}

function setBusy(busy) {
  state.busy = busy;
  const button = $("generateBtn");
  button.disabled = busy;
  button.querySelector(".primary-btn__label").textContent = busy ? "Sedang membuat…" : "Generate video";
  $("statusPill").textContent = busy ? "memproses…" : "siap · mode browser";
}

/* ---------------- gallery (sesi ini) ---------------- */
function addToGallery(entry) {
  state.gallery.unshift(entry);
  renderGallery();
}

function renderGallery() {
  const grid = $("galleryGrid");
  grid.innerHTML = "";
  $("galleryEmpty").hidden = state.gallery.length > 0;

  for (const item of state.gallery) {
    const card = document.createElement("article");
    card.className = "card";

    const media = document.createElement("div");
    media.className = "card__media";
    const video = document.createElement("video");
    video.src = item.videoUrl;
    video.muted = true;
    video.loop = true;
    video.playsInline = true;
    video.preload = "metadata";
    media.appendChild(video);

    const badge = document.createElement("span");
    badge.className = "card__badge";
    badge.textContent = `${item.duration.toFixed(1)}s · seed ${item.seed}`;
    media.appendChild(badge);

    media.addEventListener("mouseenter", () => video.play().catch(() => {}));
    media.addEventListener("mouseleave", () => {
      video.pause();
      video.currentTime = 0;
    });

    const body = document.createElement("div");
    body.className = "card__body";

    const prompt = document.createElement("p");
    prompt.className = "card__prompt";
    prompt.textContent = item.prompt;

    const foot = document.createElement("div");
    foot.className = "card__foot";
    const meta = document.createElement("span");
    meta.className = "card__meta";
    meta.textContent = `${item.provider.label} · ${item.elapsed.toFixed(1)}s`;

    const actions = document.createElement("div");
    actions.className = "card__actions";

    const play = document.createElement("button");
    play.className = "icon-btn";
    play.type = "button";
    play.title = "Putar di panel hasil";
    play.textContent = "▶";
    play.addEventListener("click", () => {
      showResult(item);
      state.lastSettings = item.settings;
      window.scrollTo({ top: 0, behavior: "smooth" });
    });

    const open = document.createElement("a");
    open.className = "icon-btn";
    open.href = item.videoUrl;
    open.target = "_blank";
    open.rel = "noopener";
    open.title = "Buka / unduh";
    open.textContent = "↓";

    actions.append(play, open);
    foot.append(meta, actions);
    body.append(prompt, foot);
    card.append(media, body);
    grid.appendChild(card);
  }
}

/* ---------------- form ---------------- */
function readSettings() {
  return {
    prompt: $("prompt").value.trim(),
    negative: $("negative").value.trim(),
    duration: Number($("duration").value),
    steps: Number($("steps").value),
    seed: Number($("seed").value || -1),
    guidance: Number($("guidance").value || 1),
    falModel: $("falModel").value,
    falKey: $("falKey").value.trim(),
    customUrl: $("customUrl").value.trim().replace(/\/+$/, ""),
    customApi: $("customApi").value.trim() || "/generate_video",
  };
}

function applySettings(settings) {
  if (!settings) return;
  $("prompt").value = settings.prompt ?? "";
  $("negative").value = settings.negative ?? "";
  $("duration").value = settings.rawDuration ?? settings.duration ?? 3.5;
  $("steps").value = settings.rawSteps ?? settings.steps ?? 6;
  $("seed").value = settings.seed ?? -1;
  $("guidance").value = settings.guidance ?? 1;
  if (settings.falModel) $("falModel").value = settings.falModel;
  if (typeof settings.customUrl === "string") $("customUrl").value = settings.customUrl;
  if (typeof settings.customApi === "string") $("customApi").value = settings.customApi;
  syncOutputs();
  updateCount();
}

async function loadWatchdogStatus() {
  try {
    const response = await fetch("./status.json", { cache: "no-store" });
    if (!response.ok) return;
    const status = await response.json();
    state.watchdog = status;
    const source = localStorage.getItem("motion-studio-web:endpoint-source");
    // Space Hugging Face tidak lagi dipakai sebagai endpoint sendiri.
    if (/\.hf\.space/i.test(status.endpoint || "")) {
      renderWatchdogNote(status);
      return;
    }
    if (status.healthy && status.endpoint && source !== "user") {
      $("customUrl").value = status.endpoint;
      if (status.api) $("customApi").value = status.api;
      localStorage.setItem("motion-studio-web:endpoint-source", "status");
    }
    renderWatchdogNote(status);
  } catch {
    /* status.json opsional */
  }
}

function renderWatchdogNote(status) {
  const note = $("watchdogNote");
  if (!note || !status) return;
  const when = status.checked_at ? `${status.checked_at.replace("T", " ").replace("Z", " UTC")}` : "";
  note.hidden = false;
  note.textContent = status.healthy
    ? `Watchdog: endpoint aktif, terakhir dicek ${when}.`
    : `Watchdog: endpoint dilaporkan mati (${status.note || "tanpa detail"}), dicek ${when}.`;
  note.dataset.health = status.healthy ? "ok" : "down";
}

function persist() {
  const { falKey, ...rest } = readSettings();
  localStorage.setItem("motion-studio-web:settings", JSON.stringify(rest));
  if (falKey) localStorage.setItem("motion-studio-web:fal-key", falKey);
  else localStorage.removeItem("motion-studio-web:fal-key");
}

function restore() {
  try {
    const saved = JSON.parse(localStorage.getItem("motion-studio-web:settings") || "null");
    if (saved) {
      if (/\.hf\.space/i.test(saved.customUrl || "")) delete saved.customUrl;
      applySettings(saved);
      if (!saved.customUrl) localStorage.removeItem("motion-studio-web:endpoint-source");
    }
    const falKey = localStorage.getItem("motion-studio-web:fal-key");
    if (falKey) {
      $("falKey").value = falKey;
      $("statusPill").textContent = "siap · API key tersimpan";
    }
  } catch {
    /* pengaturan rusak, abaikan */
  }
}

function setFill(input) {
  const min = Number(input.min || 0);
  const max = Number(input.max || 100);
  const pct = max > min ? ((Number(input.value) - min) / (max - min)) * 100 : 0;
  input.style.setProperty("--fill", `${pct}%`);
}

function syncOutputs() {
  $("durationOut").textContent = `${Number($("duration").value).toFixed(1)} s`;
  $("stepsOut").textContent = String(Number($("steps").value));
  setFill($("duration"));
  setFill($("steps"));
}

function updateCount() {
  $("promptCount").textContent = `${$("prompt").value.length}/1500`;
}

function setFile(file) {
  if (!file) return;
  if (!file.type.startsWith("image/")) {
    toast("File harus berupa gambar (PNG/JPG/WEBP).", "error");
    return;
  }
  if (file.size > 15 * 1024 * 1024) {
    toast("Ukuran gambar melebihi 15 MB.", "error");
    return;
  }
  state.file = file;
  const preview = $("preview");
  preview.src = URL.createObjectURL(file);
  preview.hidden = false;
  $("dropzoneEmpty").hidden = true;
  $("dropzoneSwap").hidden = false;
}

/* ---------------- generation ---------------- */
async function generate() {
  if (state.busy) return;
  const settings = readSettings();
  if (!state.file) {
    toast("Pilih gambar dulu, atau klik “Pakai gambar contoh”.", "error");
    return;
  }
  if (!settings.prompt) {
    toast("Prompt gerakan masih kosong.", "error");
    $("prompt").focus();
    return;
  }

  if (!settings.falKey && !settings.customUrl) {
    $("advancedPanel").open = true;
    $("falKey").focus();
    toast("Isi API key fal.ai dulu (Pengaturan lanjutan), atau pakai mode gerak kamera.", "error");
    return;
  }

  settings.seed = settings.seed >= 0 ? settings.seed : Math.floor(Math.random() * 2147483647);
  persist();

  const custom = settings.customUrl
    ? [
        {
          key: "custom",
          label: "Endpoint sendiri",
          space: settings.customUrl.replace(/^https?:\/\//, ""),
          url: settings.customUrl,
          api: settings.customApi,
          maxDuration: 10,
          lenient: true,
          build: buildGeneric,
        },
      ]
    : [];

  const chosen = falModel(settings.falModel);
  const fal = [
    {
      key: "fal",
      kind: "fal",
      label: `fal.ai \u00b7 ${chosen.label}`,
      model: chosen.model,
      imageField: chosen.imageField,
      negative: chosen.negative,
      maxDuration: 10,
    },
  ];
  // Endpoint Gradio milik sendiri dicoba lebih dulu, fal.ai jadi cadangan.
  const order = [...custom, ...fal];

  setBusy(true);
  state.startedAt = Date.now();
  $("errorBox").hidden = true;
  showOverlay("Menyiapkan", "Menyiapkan permintaan");

  const failures = [];
  const quotaResets = [];
  let quotaDaily = false;

  for (const provider of order) {
    const isFal = provider.kind === "fal";
    const credentials = [[isFal ? "fal.ai" : "kustom", ""]];

    for (const [label, token] of credentials) {
      try {
        let videoUrl;
        if (isFal) {
          videoUrl = await submitFal(provider, settings, state.file, (message) =>
            renderStatus(message, provider, label)
          );
        } else {
          const data = await submitOnce(
            provider,
            { ...settings, token },
            state.file,
            (message) => renderStatus(message, provider, label)
          );
          const [found] = findVideo(data);
          if (!found) throw new Error("Respons Gradio tidak berisi berkas video.");
          videoUrl = /^https?:/i.test(found) ? found : `${provider.url}${GRADIO_PATH}/file=${found}`;
        }

        const entry = {
          videoUrl,
          provider,
          seed: settings.seed,
          elapsed: (Date.now() - state.startedAt) / 1000,
          duration: Math.min(settings.duration, provider.maxDuration),
          steps: settings.steps,
          prompt: settings.prompt,
          settings,
        };
        hideOverlay();
        showResult(entry);
        addToGallery(entry);
        state.lastSettings = settings;
        toast("Video berhasil dibuat.", "ok");
        setBusy(false);
        return;
      } catch (error) {
        const info = classify(error?.message || error);
        failures.push(`${provider.label} [${label}]: ${info.label}`);
        if (info.quota) {
          if (info.resetAt) quotaResets.push(info.resetAt);
          if (info.daily) quotaDaily = true;
          continue;
        }
        break;
      }
    }
  }

  hideOverlay();
  setBusy(false);

  if (quotaResets.length || quotaDaily) {
    showError(
      "Saldo/kredit penyedia AI habis. Isi ulang kredit fal.ai di dashboard mereka, atau pakai endpoint " +
        "Gradio milikmu sendiri." +
        localServerHint()
    );
  } else {
    showError(`Semua provider gagal. ${failures.slice(-3).join(" | ")}`);
  }
  toast("Generasi gagal. Lihat detail di panel hasil.", "error");
}


/* ---------------- klip gerak kamera (tanpa kuota, tanpa server) ---------------- */
const MOTION_RULES = [
  { kind: "zoomIn", test: /(dolly in|zoom in|push in|mendekat|maju|dekat)/i },
  { kind: "zoomOut", test: /(dolly out|zoom out|pull back|menjauh|menjauh|keluar)/i },
  { kind: "panRight", test: /(pan( ke)? kanan|geser kanan|drone kanan)/i },
  { kind: "panLeft", test: /(pan( ke)? kiri|geser kiri|drone kiri)/i },
  { kind: "drone", test: /(drone|aerial|udara|naik|menanjak|atas)/i },
];

function pickMotion(prompt) {
  const sway = /(ombak|gelombang|angin|hujan|air|daun|gemetar|shake)/i.test(prompt);
  const rule = MOTION_RULES.find((item) => item.test.test(prompt));
  return { kind: rule ? rule.kind : "zoomIn", sway };
}

function drawMotionFrame(ctx, image, motion, t, width, height) {
  const sourceWidth = image.naturalWidth || image.width;
  const sourceHeight = image.naturalHeight || image.height;
  const base = Math.max(width / sourceWidth, height / sourceHeight);
  const eased = t * t * (3 - 2 * t);
  let zoom = 1;
  let shiftX = 0;
  let shiftY = 0;

  switch (motion.kind) {
    case "zoomOut":
      zoom = 1.16 - 0.16 * eased;
      break;
    case "panRight":
      zoom = 1.08;
      shiftX = -0.04 + 0.08 * eased;
      break;
    case "panLeft":
      zoom = 1.08;
      shiftX = 0.04 - 0.08 * eased;
      break;
    case "drone":
      zoom = 1.12 - 0.06 * eased;
      shiftY = 0.05 - 0.1 * eased;
      break;
    default:
      zoom = 1 + 0.16 * eased;
      shiftX = -0.01 + 0.02 * eased;
  }

  if (motion.sway) {
    shiftX += 0.012 * Math.sin(t * Math.PI * 4);
    shiftY += 0.006 * Math.cos(t * Math.PI * 3);
  }

  const scale = base * zoom;
  const drawWidth = sourceWidth * scale;
  const drawHeight = sourceHeight * scale;
  const offsetX = (width - drawWidth) / 2 + shiftX * width;
  const offsetY = (height - drawHeight) / 2 + shiftY * height;
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(image, offsetX, offsetY, drawWidth, drawHeight);
}

function recorderMimeType() {
  const candidates = [
    "video/mp4;codecs=avc1.42E01E",
    "video/mp4",
    "video/webm;codecs=vp9",
    "video/webm",
  ];
  return candidates.find((type) => window.MediaRecorder?.isTypeSupported?.(type)) || "";
}

async function renderMotionClip(imageElement, prompt, seconds) {
  const width = 960;
  const height = 540;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  const image = new Image();
  image.src = imageElement.src;
  await image.decode();

  const motion = pickMotion(prompt);
  const stream = canvas.captureStream(30);
  const mimeType = recorderMimeType();
  const recorder = new MediaRecorder(stream, {
    ...(mimeType ? { mimeType } : {}),
    videoBitsPerSecond: 6_000_000,
  });
  const chunks = [];
  recorder.ondataavailable = (event) => {
    if (event.data.size) chunks.push(event.data);
  };
  const finished = new Promise((resolve) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: mimeType || "video/webm" }));
  });

  recorder.start();
  await new Promise((resolve) => {
    const startedAt = performance.now();
    function frame(now) {
      const progress = Math.min((now - startedAt) / 1000 / seconds, 1);
      drawMotionFrame(ctx, image, motion, progress, width, height);
      if (progress < 1) requestAnimationFrame(frame);
      else resolve();
    }
    requestAnimationFrame(frame);
  });
  recorder.stop();
  stream.getTracks().forEach((track) => track.stop());
  return finished;
}

async function makeMotionClip() {
  if (!state.file) {
    toast("Muat gambar dulu sebelum membuat klip.", "error");
    return;
  }
  const seconds = Math.max(2, Math.min(readSettings().duration || 4, 5));
  const prompt = $("prompt").value.trim();
  $("errorBox").hidden = true;
  setBusy(true);
  showOverlay("Merender gerak kamera", "Dirender di browser, tanpa GPU");
  const startedAt = Date.now();

  try {
    const blob = await renderMotionClip($("preview"), prompt, seconds);
    const entry = {
      videoUrl: URL.createObjectURL(blob),
      provider: { label: "Gerak kamera (lokal)" },
      seed: "—",
      elapsed: (Date.now() - startedAt) / 1000,
      duration: seconds,
      steps: `${seconds.toFixed(1)} s · gerak kamera`,
      mime: blob.type,
      prompt,
      settings: readSettings(),
    };
    hideOverlay();
    showResult(entry);
    addToGallery(entry);
    toast("Klip gerak kamera siap. Bisa diunduh.", "ok");
  } catch (error) {
    hideOverlay();
    showError(`Gagal merender klip gerak kamera: ${error.message}`);
  } finally {
    setBusy(false);
  }
}

/* ---------------- events ---------------- */
function bindDropzone() {
  const zone = $("dropzone");
  const input = $("imageInput");

  zone.addEventListener("click", () => input.click());
  zone.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      input.click();
    }
  });
  input.addEventListener("change", () => setFile(input.files[0]));

  ["dragenter", "dragover"].forEach((name) =>
    zone.addEventListener(name, (event) => {
      event.preventDefault();
      zone.classList.add("is-dragging");
    })
  );
  ["dragleave", "dragend"].forEach((name) =>
    zone.addEventListener(name, () => zone.classList.remove("is-dragging"))
  );
  zone.addEventListener("drop", (event) => {
    event.preventDefault();
    zone.classList.remove("is-dragging");
    const file = event.dataTransfer?.files?.[0];
    if (file) setFile(file);
  });
}

async function loadSample() {
  try {
    const response = await fetch("./sample.jpg");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    setFile(new File([blob], "sample.jpg", { type: "image/jpeg" }));
    if (!$("prompt").value.trim()) {
      $("prompt").value = "ombak bergerak lembut, cahaya senja keemasan, sinematik";
      updateCount();
    }
    toast("Gambar contoh dimuat.", "ok");
  } catch (error) {
    toast(`Gagal memuat gambar contoh: ${error.message}`, "error");
  }
}

function init() {
  const select = $("falModel");
  for (const model of FAL_MODELS) {
    const option = document.createElement("option");
    option.value = model.key;
    option.textContent = model.label;
    select.appendChild(option);
  }
  select.value = FAL_MODELS[0].key;
  select.addEventListener("change", () => {
    $("modelPill").textContent = `model: fal.ai \u00b7 ${falModel(select.value).label}`;
  });

  bindDropzone();
  restore();
  loadWatchdogStatus();
  updateCount();
  syncOutputs();
  renderGallery();

  $("sampleBtn").addEventListener("click", loadSample);
  $("motionBtn").addEventListener("click", makeMotionClip);
  $("prompt").addEventListener("input", updateCount);
  $("prompt").addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") generate();
  });
  $("promptChips").addEventListener("click", (event) => {
    const chip = event.target.closest("button[data-prompt]");
    if (!chip) return;
    const area = $("prompt");
    area.value = area.value.trim() ? `${area.value.trim()}, ${chip.dataset.prompt}` : chip.dataset.prompt;
    updateCount();
    area.focus();
  });
  ["duration", "steps"].forEach((id) => $(id).addEventListener("input", syncOutputs));
  $("customUrl").addEventListener("input", () => {
    const value = $("customUrl").value.trim();
    if (value) localStorage.setItem("motion-studio-web:endpoint-source", "user");
    else localStorage.removeItem("motion-studio-web:endpoint-source");
  });
  $("seedRandom").addEventListener("click", () => {
    $("seed").value = Math.floor(Math.random() * 2147483647);
  });
  $("generateBtn").addEventListener("click", generate);
  $("errorRetry").addEventListener("click", () => {
    $("errorBox").hidden = true;
    generate();
  });
  $("reuseBtn").addEventListener("click", () => {
    if (!state.lastSettings) return;
    applySettings(state.lastSettings);
    toast("Setelan dimuat ke formulir.", "ok");
    window.scrollTo({ top: 0, behavior: "smooth" });
  });
  document.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      generate();
    }
  });
}

init();
