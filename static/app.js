const $ = (id) => document.getElementById(id);

const STAGE_LABEL = {
  queued: "Mengantre",
  starting: "Menyiapkan",
  connecting: "Menghubungkan",
  processing: "Merender video",
  saving: "Menyimpan",
  done: "Selesai",
  failed: "Gagal",
};

const state = {
  file: null,
  jobId: null,
  polling: null,
  startedAt: 0,
  timer: null,
  lastJob: null,
  config: null,
  busy: false,
};

function toast(message, kind = "info") {
  const el = document.createElement("div");
  el.className = `toast${kind === "error" ? " toast--error" : kind === "ok" ? " toast--ok" : ""}`;
  el.textContent = message;
  $("toasts").appendChild(el);
  setTimeout(() => el.remove(), 6500);
}

async function api(path, options = {}) {
  const response = await fetch(path, options);
  const isJson = (response.headers.get("content-type") || "").includes("application/json");
  const payload = isJson ? await response.json() : null;
  if (!response.ok) {
    const detail = payload && payload.detail ? payload.detail : `HTTP ${response.status}`;
    throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
  return payload;
}

/* ---------------- config ---------------- */
async function loadConfig() {
  try {
    const config = await api("/api/config");
    state.config = config;

    const select = $("provider");
    select.innerHTML = "";
    const auto = document.createElement("option");
    auto.value = "auto";
    auto.textContent = "Otomatis (fallback berurutan)";
    select.appendChild(auto);
    for (const provider of config.providers) {
      const option = document.createElement("option");
      option.value = provider.key;
      option.textContent = `${provider.label} · maks ${provider.max_duration}s`;
      select.appendChild(option);
    }
    if (config.default_provider && config.default_provider !== "auto") {
      select.value = config.default_provider;
    }

    const pill = $("tokenPill");
    if (config.token_configured && config.anonymous_allowed) {
      pill.textContent = "token HF + kuota anonim siap";
    } else if (config.token_configured) {
      pill.textContent = "token HF aktif";
    } else if (config.anonymous_allowed) {
      pill.textContent = "mode anonim";
    } else {
      pill.textContent = "token HF belum diatur";
      pill.classList.add("pill--warn");
    }
    $("modelPill").textContent = `model: ${config.providers[0]?.model || "—"}`;
    $("hintText").textContent = `Model ${config.providers[0]?.model || "Wan 2.2"} · fallback otomatis ke ${config.providers.length} Space bila antrean penuh.`;
    renderQuota(config.quota);
  } catch (error) {
    toast(`Gagal memuat konfigurasi: ${error.message}`, "error");
  }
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

function renderQuota(quota) {
  const pill = $("tokenPill");
  if (!quota || !quota.blocked_credentials?.length) {
    pill.classList.remove("pill--warn");
    return;
  }
  pill.classList.add("pill--warn");
  const blocked = quota.blocked_credentials.join(" + ");
  pill.textContent = `kuota habis (${blocked}) · reset ±${humanWait(quota.reset_in_seconds)}`;
}

/* ---------------- image input ---------------- */
function setFile(file) {
  if (!file) return;
  if (!file.type.startsWith("image/")) {
    toast("File harus berupa gambar (PNG/JPG/WEBP).", "error");
    return;
  }
  const maxMb = state.config?.max_upload_mb ?? 15;
  if (file.size > maxMb * 1024 * 1024) {
    toast(`Ukuran gambar melebihi ${maxMb} MB.`, "error");
    return;
  }
  state.file = file;
  const preview = $("preview");
  preview.src = URL.createObjectURL(file);
  preview.hidden = false;
  $("dropzoneEmpty").hidden = true;
  $("dropzoneSwap").hidden = false;
}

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

/* ---------------- form ---------------- */
function readSettings() {
  return {
    prompt: $("prompt").value.trim(),
    negative_prompt: $("negative").value.trim(),
    duration: Number($("duration").value),
    steps: Number($("steps").value),
    seed: Number($("seed").value || -1),
    guidance: Number($("guidance").value || 1),
    provider: $("provider").value,
  };
}

function applySettings(settings) {
  if (!settings) return;
  $("prompt").value = settings.prompt ?? "";
  $("negative").value = settings.negative_prompt ?? "";
  $("duration").value = settings.duration ?? 3.5;
  $("steps").value = settings.steps ?? 6;
  $("seed").value = settings.seed ?? -1;
  $("guidance").value = settings.guidance ?? 1;
  if (settings.provider) $("provider").value = settings.provider;
  syncOutputs();
  updateCount();
  localStorage.setItem("motion-studio:settings", JSON.stringify(settings));
}

function restoreSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem("motion-studio:settings") || "null");
    if (saved) applySettings(saved);
  } catch {
    /* abaikan pengaturan rusak */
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

/* ---------------- generation ---------------- */
async function startGeneration() {
  if (state.busy) return;
  const settings = readSettings();
  if (!state.file) {
    toast("Pilih gambar terlebih dahulu.", "error");
    $("dropzone").focus();
    return;
  }
  if (!settings.prompt) {
    toast("Prompt gerakan masih kosong.", "error");
    $("prompt").focus();
    return;
  }

  localStorage.setItem("motion-studio:settings", JSON.stringify(settings));
  state.busy = true;
  state.startedAt = Date.now();
  setBusyUI(true);
  showOverlay("Mengunggah gambar", "Mengirim permintaan ke server", null);

  const form = new FormData();
  form.append("image", state.file);
  Object.entries(settings).forEach(([key, value]) => form.append(key, String(value)));

  try {
    const data = await api("/api/generate", { method: "POST", body: form });
    state.jobId = data.job.id;
    pollJob();
  } catch (error) {
    setBusyUI(false);
    hideOverlay();
    showError(error.message);
    toast(error.message, "error");
  }
}

function pollJob() {
  clearInterval(state.polling);
  state.polling = setInterval(async () => {
    if (!state.jobId) return;
    try {
      const data = await api(`/api/jobs/${state.jobId}`);
      renderJob(data.job);
    } catch (error) {
      clearInterval(state.polling);
      setBusyUI(false);
      hideOverlay();
      showError(error.message);
    }
  }, 1000);
}

function renderJob(job) {
  const label = STAGE_LABEL[job.stage] || job.stage || "Memproses";
  if (job.status === "succeeded") {
    clearInterval(state.polling);
    state.busy = false;
    state.lastJob = job;
    setBusyUI(false);
    hideOverlay();
    showResult(job);
    loadGallery();
    loadConfig();
    toast("Video berhasil dibuat.", "ok");
    return;
  }
  if (job.status === "failed") {
    clearInterval(state.polling);
    state.busy = false;
    state.lastJob = job;
    setBusyUI(false);
    hideOverlay();
    showError(job.error || "Generasi gagal.");
    loadConfig();
    toast("Generasi gagal. Lihat detail di panel hasil.", "error");
    return;
  }
  showOverlay(label, job.detail || "", job.progress);
}

function showOverlay(label, detail, progress) {
  $("stagePlaceholder").hidden = true;
  $("stageOverlay").hidden = false;
  $("stageStage").textContent = label;
  $("stageDetail").textContent = detail;

  const bar = $("bar");
  const fill = $("barFill");
  if (typeof progress === "number" && progress > 0) {
    bar.classList.remove("is-indeterminate");
    fill.style.width = `${Math.min(100, Math.round(progress * 100))}%`;
    $("stagePercent").textContent = `${Math.round(progress * 100)}%`;
  } else {
    bar.classList.add("is-indeterminate");
    $("stagePercent").textContent = "—";
  }

  clearInterval(state.timer);
  const tick = () => {
    const seconds = (Date.now() - state.startedAt) / 1000;
    $("stageTimer").textContent = `${seconds.toFixed(1)} s`;
  };
  tick();
  state.timer = setInterval(tick, 200);
}

function hideOverlay() {
  $("stageOverlay").hidden = true;
  clearInterval(state.timer);
  if (!$("resultVideo").src) $("stagePlaceholder").hidden = false;
}

function showResult(job) {
  const video = $("resultVideo");
  video.src = job.video_url;
  video.hidden = false;
  video.play().catch(() => {});
  $("stagePlaceholder").hidden = true;
  $("errorBox").hidden = true;

  $("metaStrip").hidden = false;
  $("metaModel").textContent = job.provider_label || job.model || "—";
  $("metaSeed").textContent = `seed ${job.seed_used ?? "—"}`;
  $("metaDuration").textContent = `${Number(job.duration).toFixed(1)} s · ${job.steps} langkah`;
  $("metaElapsed").textContent = job.elapsed ? `${job.elapsed} s proses` : "—";

  const download = $("downloadBtn");
  download.href = job.video_url;
  download.setAttribute("download", `motion-studio-${job.id}.mp4`);
  download.hidden = false;
  $("reuseBtn").hidden = false;
}

function showError(message) {
  $("errorBox").hidden = false;
  $("errorText").textContent = message;
}

function setBusyUI(busy) {
  const button = $("generateBtn");
  button.disabled = busy;
  button.querySelector(".primary-btn__label").textContent = busy ? "Sedang membuat…" : "Generate video";
  $("stageFrame").classList.toggle("is-busy", busy);
}

/* ---------------- gallery ---------------- */
async function loadGallery() {
  try {
    const data = await api("/api/gallery?limit=24");
    const grid = $("galleryGrid");
    grid.innerHTML = "";
    $("galleryEmpty").hidden = data.items.length > 0;

    for (const item of data.items) {
      grid.appendChild(buildCard(item));
    }
  } catch (error) {
    toast(`Gagal memuat riwayat: ${error.message}`, "error");
  }
}

function buildCard(item) {
  const card = document.createElement("article");
  card.className = "card";

  const media = document.createElement("div");
  media.className = "card__media";

  const video = document.createElement("video");
  video.src = item.video_url;
  video.muted = true;
  video.loop = true;
  video.playsInline = true;
  video.preload = "metadata";
  media.appendChild(video);

  const badge = document.createElement("span");
  badge.className = "card__badge";
  badge.textContent = `${Number(item.duration || 0).toFixed(1)}s · seed ${item.seed ?? "—"}`;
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
  prompt.textContent = item.prompt || "(tanpa prompt)";

  const foot = document.createElement("div");
  foot.className = "card__foot";

  const meta = document.createElement("span");
  meta.className = "card__meta";
  meta.textContent = `${item.size_mb ?? 0} MB · ${item.elapsed ?? "—"}s`;

  const actions = document.createElement("div");
  actions.className = "card__actions";

  const open = document.createElement("button");
  open.className = "icon-btn";
  open.type = "button";
  open.title = "Putar di panel hasil";
  open.textContent = "▶";
  open.addEventListener("click", () => {
    $("resultVideo").src = item.video_url;
    $("resultVideo").hidden = false;
    $("resultVideo").play().catch(() => {});
    $("stagePlaceholder").hidden = true;
    $("metaStrip").hidden = false;
    $("metaModel").textContent = item.model || "—";
    $("metaSeed").textContent = `seed ${item.seed ?? "—"}`;
    $("metaDuration").textContent = `${Number(item.duration || 0).toFixed(1)} s`;
    $("metaElapsed").textContent = item.elapsed ? `${item.elapsed} s proses` : "—";
    const download = $("downloadBtn");
    download.href = item.video_url;
    download.setAttribute("download", `motion-studio-${item.id}.mp4`);
    download.hidden = false;
    $("reuseBtn").hidden = false;
    state.lastJob = { ...item, seed_used: item.seed, provider_label: item.model };
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  const download = document.createElement("a");
  download.className = "icon-btn";
  download.href = item.video_url;
  download.setAttribute("download", `motion-studio-${item.id}.mp4`);
  download.title = "Unduh";
  download.textContent = "↓";

  const remove = document.createElement("button");
  remove.className = "icon-btn";
  remove.type = "button";
  remove.title = "Hapus";
  remove.textContent = "×";
  remove.addEventListener("click", async () => {
    if (!confirm("Hapus klip ini?")) return;
    try {
      await api(`/api/gallery/${item.id}`, { method: "DELETE" });
      card.remove();
      $("galleryEmpty").hidden = $("galleryGrid").children.length > 0;
    } catch (error) {
      toast(error.message, "error");
    }
  });

  actions.append(open, download, remove);
  foot.append(meta, actions);
  body.append(prompt, foot);
  card.append(media, body);
  return card;
}

/* ---------------- events ---------------- */
function bindEvents() {
  bindDropzone();

  $("prompt").addEventListener("input", updateCount);
  $("prompt").addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") startGeneration();
  });

  $("promptChips").addEventListener("click", (event) => {
    const chip = event.target.closest("button[data-prompt]");
    if (!chip) return;
    const area = $("prompt");
    const addition = chip.dataset.prompt;
    area.value = area.value.trim() ? `${area.value.trim()}, ${addition}` : addition;
    updateCount();
    area.focus();
  });

  ["duration", "steps"].forEach((id) => $(id).addEventListener("input", syncOutputs));

  $("seedRandom").addEventListener("click", () => {
    $("seed").value = Math.floor(Math.random() * 2147483647);
  });

  $("generateBtn").addEventListener("click", startGeneration);
  $("errorRetry").addEventListener("click", () => {
    $("errorBox").hidden = true;
    startGeneration();
  });

  $("reuseBtn").addEventListener("click", () => {
    if (!state.lastJob) return;
    applySettings({
      prompt: state.lastJob.prompt,
      negative_prompt: state.lastJob.negative_prompt,
      duration: state.lastJob.duration,
      steps: state.lastJob.steps,
      seed: state.lastJob.seed_used ?? state.lastJob.seed,
      guidance: state.lastJob.guidance,
      provider: state.lastJob.provider || "auto",
    });
    toast("Setelan dimuat ke formulir.", "ok");
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  $("refreshGallery").addEventListener("click", loadGallery);

  document.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      startGeneration();
    }
  });
}

bindEvents();
loadConfig();
loadGallery();
updateCount();
syncOutputs();
