import { Client } from "https://esm.sh/@gradio/client@2.9.0";

const $ = (id) => document.getElementById(id);

const PROVIDERS = [
  {
    key: "wan-upsampler",
    label: "Wan 2.2 I2V (Upsampler)",
    space: "Upsampler/wan-2-2-14b-image-to-video",
    api: "/generate_video",
    maxDuration: 5,
    build: (s, file) => ({
      input_image: file,
      prompt: s.prompt,
      steps: s.steps,
      negative_prompt: s.negative,
      duration_seconds: Math.min(s.duration, 5),
      guidance_scale: s.guidance,
      guidance_scale_2: 1,
      seed: s.seed,
      randomize_seed: false,
      end_image: null,
    }),
  },
  {
    key: "wan-presales",
    label: "Wan 2.2 I2V (PreSales)",
    space: "preSalesAIAutomation/imagetovideo",
    api: "/generate_video_sync",
    maxDuration: 5,
    build: (s, file) => ({
      input_image: file,
      prompt: s.prompt,
      steps: s.steps,
      negative_prompt: s.negative,
      duration_seconds: Math.min(s.duration, 5),
      guidance_scale: s.guidance,
      guidance_scale_2: 1,
      seed: s.seed,
      randomize_seed: false,
    }),
  },
  {
    key: "wan-lightning",
    label: "Wan 2.2 Lightning",
    space: "AST-1320/Wan-2.2-14B-Image-to-Video-Lightning",
    api: "/generate_video",
    maxDuration: 5.1,
    build: (s, file) => ({
      input_image: file,
      last_image: null,
      prompt: s.prompt,
      steps: s.steps,
      negative_prompt: s.negative,
      duration_seconds: Math.min(s.duration, 5),
      guidance_scale: s.guidance,
      guidance_scale_2: 1,
      seed: s.seed,
      randomize_seed: false,
      quality: 6,
      scheduler: "UniPCMultistep",
      flow_shift: 3,
      frame_multiplier: "16",
      safe_mode: true,
      auto_lora_enabled: true,
      video_component: false,
    }),
  },
];

const state = {
  file: null,
  busy: false,
  startedAt: 0,
  timer: null,
  lastSettings: null,
  gallery: [],
};

const clientCache = new Map();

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
  if (lowered.includes("zerogpu quota") || lowered.includes("exceeded your free")) {
    let resetAt = null;
    const clock = text.match(/try again in (\d+):(\d{2}):(\d{2})/i);
    if (clock) {
      const [h, m, s] = clock.slice(1).map(Number);
      resetAt = Date.now() + ((h * 60 + m) * 60 + s) * 1000;
    }
    return { quota: true, resetAt, label: "kuota GPU habis" };
  }
  if (lowered.includes("at capacity") || lowered.includes("too many requests")) {
    return { quota: false, label: "Space penuh" };
  }
  if (lowered.includes("failed to fetch") || lowered.includes("networkerror")) {
    return { quota: false, label: "gagal menghubungi Space (jaringan/CORS)" };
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

/* ---------------- gradio client ---------------- */
async function getClient(space, token) {
  const key = `${space}|${token || "anon"}`;
  if (!clientCache.has(key)) {
    const promise = token
      ? Client.connect(space, { hf_token: token })
      : Client.connect(space);
    clientCache.set(key, promise);
  }
  try {
    return await clientCache.get(key);
  } catch (error) {
    clientCache.delete(key);
    throw error;
  }
}

async function submitOnce(provider, settings, file, onStatus) {
  const client = await getClient(provider.space, settings.token);
  const submission = client.submit(provider.api, provider.build(settings, file));
  let data = null;

  for await (const message of submission) {
    if (message.type === "status") {
      onStatus(message);
      if (message.stage === "error") {
        const detail = typeof message.message === "string" ? message.message : JSON.stringify(message.message);
        throw new Error(detail || "Space mengembalikan error.");
      }
    } else if (message.type === "data") {
      data = message.data;
    }
  }

  if (!data) throw new Error("Space tidak mengembalikan data.");
  return data;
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
  const stage = message.stage;
  if (stage === "pending") {
    const position = message.position ?? message.queue_position;
    const note = position ? `Menunggu antrean (posisi ${position})` : "Mengantre di Space";
    showOverlay("Mengantre", `${provider.label} · ${credential} · ${note}`);
    return;
  }
  const progressData = message.progress_data;
  if (progressData && progressData.length) {
    const values = progressData
      .map((entry) => (typeof entry.progress === "number" ? entry.progress : null))
      .filter((value) => value !== null);
    if (values.length) {
      let pct = values.reduce((a, b) => a + b, 0) / values.length;
      if (pct > 1.5) pct /= 100;
      const desc = progressData[0]?.desc || "Membangun frame video";
      showOverlay("Merender video", `${provider.label} · ${desc}`, pct);
      return;
    }
  }
  const eta = message.eta ? ` · ±${Math.round(message.eta)}s` : "";
  showOverlay("Merender video", `${provider.label} · ${credential}${eta}`);
}

function showResult({ videoUrl, provider, seed, elapsed, duration, steps }) {
  const video = $("resultVideo");
  video.src = videoUrl;
  video.hidden = false;
  video.play().catch(() => {});
  $("stagePlaceholder").hidden = true;
  $("errorBox").hidden = true;

  $("metaStrip").hidden = false;
  $("metaModel").textContent = provider.label;
  $("metaSeed").textContent = `seed ${seed}`;
  $("metaDuration").textContent = `${duration.toFixed(1)} s · ${steps} langkah`;
  $("metaElapsed").textContent = `${elapsed.toFixed(1)} s proses`;

  const download = $("downloadBtn");
  download.href = videoUrl;
  download.hidden = false;
  $("reuseBtn").hidden = false;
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
    provider: $("provider").value,
    token: $("hfToken").value.trim(),
  };
}

function applySettings(settings) {
  if (!settings) return;
  $("prompt").value = settings.prompt ?? "";
  $("negative").value = settings.negative ?? "";
  $("duration").value = settings.duration ?? 3.5;
  $("steps").value = settings.steps ?? 6;
  $("seed").value = settings.seed ?? -1;
  $("guidance").value = settings.guidance ?? 1;
  if (settings.provider) $("provider").value = settings.provider;
  syncOutputs();
  updateCount();
}

function persist() {
  const { token, ...rest } = readSettings();
  localStorage.setItem("motion-studio-web:settings", JSON.stringify(rest));
  if (token) localStorage.setItem("motion-studio-web:token", token);
  else localStorage.removeItem("motion-studio-web:token");
}

function restore() {
  try {
    const saved = JSON.parse(localStorage.getItem("motion-studio-web:settings") || "null");
    if (saved) applySettings(saved);
    const token = localStorage.getItem("motion-studio-web:token");
    if (token) {
      $("hfToken").value = token;
      $("statusPill").textContent = "siap · token tersimpan";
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
  $("stepsOut").textContent = $("steps").value;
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

  settings.seed = settings.seed >= 0 ? settings.seed : Math.floor(Math.random() * 2147483647);
  persist();

  const order =
    settings.provider === "auto"
      ? PROVIDERS
      : [
          PROVIDERS.find((p) => p.key === settings.provider),
          ...PROVIDERS.filter((p) => p.key !== settings.provider),
        ].filter(Boolean);

  setBusy(true);
  state.startedAt = Date.now();
  $("errorBox").hidden = true;
  showOverlay("Menyiapkan", "Mengunggah gambar ke Space");

  const failures = [];
  const quotaResets = [];

  for (const provider of order) {
    const credentials = [];
    if (settings.token) credentials.push(["token", settings.token]);
    credentials.push(["anonim", ""]);

    for (const [label, token] of credentials) {
      try {
        const data = await submitOnce(
          provider,
          { ...settings, token },
          state.file,
          (message) => renderStatus(message, provider, label)
        );
        const [videoUrl] = findVideo(data);
        if (!videoUrl) throw new Error("Respons Space tidak berisi berkas video.");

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
          continue;
        }
        break;
      }
    }
  }

  hideOverlay();
  setBusy(false);

  if (quotaResets.length && failures.every((line) => line.includes("kuota"))) {
    const wait = (Math.min(...quotaResets) - Date.now()) / 1000;
    showError(
      `Kuota GPU gratis untuk image-to-video sedang habis (token & anonim). Coba lagi dalam ${humanWait(
        wait
      )}, atau isi token akun Hugging Face PRO di Pengaturan lanjutan untuk kuota harian yang jauh lebih besar.`
    );
  } else {
    showError(`Semua provider gagal. ${failures.slice(-3).join(" | ")}`);
  }
  toast("Generasi gagal. Lihat detail di panel hasil.", "error");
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
  const select = $("provider");
  const auto = document.createElement("option");
  auto.value = "auto";
  auto.textContent = "Otomatis (fallback berurutan)";
  select.appendChild(auto);
  for (const provider of PROVIDERS) {
    const option = document.createElement("option");
    option.value = provider.key;
    option.textContent = `${provider.label} · maks ${provider.maxDuration}s`;
    select.appendChild(option);
  }

  bindDropzone();
  restore();
  updateCount();
  syncOutputs();
  renderGallery();

  $("sampleBtn").addEventListener("click", loadSample);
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
