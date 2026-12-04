"use strict";

const fileInput = document.querySelector("#file-input");
const choose = document.querySelector("#choose");
const dropzone = document.querySelector("#dropzone");
const fileList = document.querySelector("#file-list");
const fileCount = document.querySelector("#file-count");
const fileTemplate = document.querySelector("#file-template");
const inputMessage = document.querySelector("#input-message");
const profiles = document.querySelector("#profiles");
const compress = document.querySelector("#compress");
const status = document.querySelector("#status");
const progressPanel = document.querySelector("#work-progress");
const progressBar = document.querySelector("#progress-bar");
const progressStage = document.querySelector("#progress-stage");
const progressPercent = document.querySelector("#progress-percent");
const progressTime = document.querySelector("#progress-time");

const stageLabels = {
  upload: "Загружаем PDF",
  waiting: "Ждём начала обработки",
  queued: "Файл в очереди",
  checking: "Проверяем PDF",
  lossless: "Сжимаем структуру PDF",
  images: "Сжимаем изображения",
  saving: "Сохраняем оптимизированный PDF",
  finishing: "Готовим файл к скачиванию",
};

const maxBytes = 1.5 * 1024 ** 3;
const numbers = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
const percentages = new Intl.NumberFormat("ru-RU", { style: "percent", maximumFractionDigits: 1 });
const entries = [];
let progress = null;

function formatSize(bytes) {
  if (bytes < 1024) return `${numbers.format(bytes)} Б`;
  if (bytes < 1024 ** 2) return `${numbers.format(bytes / 1024)} КБ`;
  if (bytes < 1024 ** 3) return `${numbers.format(bytes / 1024 ** 2)} МБ`;
  return `${numbers.format(bytes / 1024 ** 3)} ГБ`;
}

function formatDuration(seconds) {
  const total = Math.ceil(seconds);
  const minutes = Math.floor(total / 60);
  return `${minutes}:${String(total % 60).padStart(2, "0")}`;
}

function refreshProgress() {
  const active = progress?.active;
  progressPanel.hidden = !active;
  if (!active) return;

  const label = stageLabels[active.stage];
  if (progressStage.textContent !== label) progressStage.textContent = label;
  const elapsed = (performance.now() - active.startedAt) / 1000;
  let time = `Прошло ${formatDuration(Math.floor(elapsed))}`;
  if (active.stage === "upload") {
    const fraction = active.loaded / active.size;
    progressBar.value = fraction * 100;
    progressPercent.textContent = `${Math.floor(fraction * 100)} %`;
    if (active.sampleSeconds >= 1 && fraction > 0 && fraction < 1) {
      time = `Осталось ≈ ${formatDuration(active.sampleSeconds * (1 - fraction) / fraction)}`;
    }
  } else {
    progressBar.removeAttribute("value");
    progressPercent.textContent = "";
  }
  progressTime.textContent = time;
}

function uploadPdf(file, profile, active) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    let cursor = 0;
    let outcome;

    function readResponse(finished) {
      try {
        const contentType = request.getResponseHeader("Content-Type") || "";
        if (contentType.startsWith("application/x-ndjson")) {
          const text = request.responseText;
          let newline = text.indexOf("\n", cursor);
          while (newline !== -1) {
            const event = JSON.parse(text.slice(cursor, newline));
            cursor = newline + 1;
            if (event.stage && Object.hasOwn(stageLabels, event.stage)) active.stage = event.stage;
            if (event.result) outcome = event.result;
            if (event.error) outcome = { error: event.error };
            newline = text.indexOf("\n", cursor);
          }
          refreshProgress();
        } else if (finished) {
          outcome = JSON.parse(request.responseText);
        }
        if (finished) {
          if (!outcome?.url && !outcome?.error) throw new Error("Missing compression result");
          resolve(outcome);
        }
      } catch (error) {
        reject(error);
      }
    }

    request.upload.addEventListener("progress", (event) => {
      active.loaded = Math.min(file.size, event.loaded);
      active.sampleSeconds = (performance.now() - active.startedAt) / 1000;
      refreshProgress();
    });
    request.upload.addEventListener("load", () => {
      if (active.stage === "upload") active.stage = "waiting";
      refreshProgress();
    });
    request.addEventListener("progress", () => readResponse(false));
    request.addEventListener("load", () => readResponse(true));
    request.addEventListener("error", reject);
    request.addEventListener("abort", reject);
    request.open("POST", `/api/compress/${profile}`);
    request.setRequestHeader("Content-Type", "application/pdf");
    request.setRequestHeader("Accept", "application/json");
    request.setRequestHeader("X-PDF-Progress", "1");
    request.send(file);
  });
}

function profileValue() {
  return profiles.querySelector("input:checked").value;
}

function needsCompression(entry, profile) {
  return !entry.result || entry.result.profile !== profile;
}

function releaseResult(entry) {
  if (!entry.result) return;
  fetch(entry.result.url, { method: "DELETE", keepalive: true }).catch(() => {});
  entry.result = null;
}

function showInputMessage(message) {
  inputMessage.textContent = message;
  inputMessage.hidden = !message;
}

function refreshControls() {
  const pending = entries.filter((entry) => needsCompression(entry, profileValue()));
  const busy = progress !== null;
  choose.disabled = busy;
  profiles.disabled = busy;
  compress.disabled = busy || !pending.length;
  compress.textContent = busy ? "Сжимаем PDF…" : "Сжать PDF";
  fileCount.hidden = entries.length === 0;
  fileCount.textContent = `Добавлено ${entries.length}`;
  fileList.hidden = entries.length === 0;

  if (busy) {
    status.textContent = `Обрабатываем ${progress.current} из ${progress.total}`;
  } else if (!entries.length) {
    status.textContent = "Добавьте PDF, чтобы начать";
  } else if (pending.length && !pending.some((entry) => entry.error)) {
    status.textContent = "Всё готово к сжатию";
  } else {
    const finished = entries.filter((entry) => !needsCompression(entry, profileValue()));
    const failures = pending.filter((entry) => entry.error).length;
    const saved = finished.reduce((sum, entry) => sum + entry.file.size - entry.result.bytes, 0);
    const summary = [];
    if (finished.length) summary.push(saved ? `Сэкономлено ${formatSize(saved)}` : "Размер без изменений");
    if (failures) summary.push(`Ошибок ${failures}. Можно повторить.`);
    status.textContent = summary.join(" · ");
  }

  for (const entry of entries) refreshRow(entry);
  refreshProgress();
}

function refreshRow(entry) {
  const { row, file, error, working } = entry;
  const result = entry.result?.profile === profileValue() ? entry.result : null;
  const details = row.querySelector(".file-details");
  const saving = row.querySelector(".saving");
  const download = row.querySelector(".save-file");
  const originalSize = formatSize(file.size);
  row.classList.toggle("error", Boolean(error));
  row.querySelector(".remove-file").disabled = progress !== null;
  download.hidden = !result;
  saving.hidden = !result || result.bytes === file.size;

  if (working) {
    details.textContent = `${originalSize} · в обработке`;
  } else if (error) {
    details.textContent = error;
  } else if (result) {
    const unchanged = result.bytes === file.size;
    details.textContent = result.method === "signed"
      ? `${originalSize} · сохранена электронная подпись`
      : unchanged ? `${originalSize} · без изменений` : `${originalSize} → ${formatSize(result.bytes)}`;
    if (!unchanged) saving.textContent = `−${percentages.format(1 - result.bytes / file.size)}`;
    download.href = result.url;
    download.download = unchanged ? file.name : `${file.name.replace(/\.pdf$/i, "")}-сжатый.pdf`;
    download.textContent = unchanged ? "Скачать оригинал" : "Скачать";
    download.setAttribute("aria-label", `${download.textContent} ${file.name}`);
  } else {
    details.textContent = originalSize;
  }
  if (!result) download.removeAttribute("href");
}

function addFiles(files) {
  if (progress) return;
  const messages = [];
  for (const file of files) {
    if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") {
      messages.push(`${file.name} — выберите файл PDF.`);
      continue;
    }
    if (file.size === 0 || file.size > maxBytes) {
      messages.push(`${file.name} — ${file.size === 0 ? "файл пуст" : "превышен лимит 1,5 ГБ"}.`);
      continue;
    }
    if (entries.some(({ file: existing }) => (
      existing.name === file.name && existing.size === file.size && existing.lastModified === file.lastModified
    ))) continue;

    const row = fileTemplate.content.firstElementChild.cloneNode(true);
    const entry = { file, row, result: null, error: null, working: false };
    const name = row.querySelector(".file-name");
    name.textContent = file.name;
    name.title = file.name;
    const remove = row.querySelector(".remove-file");
    remove.setAttribute("aria-label", `Убрать ${file.name}`);
    remove.addEventListener("click", () => {
      releaseResult(entry);
      const index = entries.indexOf(entry);
      entries.splice(index, 1);
      row.remove();
      showInputMessage("");
      refreshControls();
      (entries[index]?.row.querySelector(".remove-file") || choose).focus();
    });
    entries.push(entry);
    fileList.append(row);
  }
  showInputMessage(messages.join(" "));
  refreshControls();
}

choose.addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => {
  addFiles(fileInput.files);
  fileInput.value = "";
});

window.addEventListener("dragover", (event) => {
  if (event.dataTransfer.types.includes("Files")) event.preventDefault();
});
window.addEventListener("drop", (event) => {
  if (event.dataTransfer.types.includes("Files")) event.preventDefault();
  dropzone.classList.remove("drag-over");
});
dropzone.addEventListener("dragover", (event) => {
  if (!event.dataTransfer.types.includes("Files")) return;
  event.dataTransfer.dropEffect = progress ? "none" : "copy";
  if (!progress) dropzone.classList.add("drag-over");
});
dropzone.addEventListener("dragleave", (event) => {
  if (!dropzone.contains(event.relatedTarget)) dropzone.classList.remove("drag-over");
});
dropzone.addEventListener("drop", (event) => {
  if (event.dataTransfer.files.length) addFiles(event.dataTransfer.files);
});

profiles.addEventListener("change", () => {
  for (const entry of entries) entry.error = null;
  refreshControls();
});

compress.addEventListener("click", async () => {
  const profile = profileValue();
  const queue = entries.filter((entry) => needsCompression(entry, profile));
  if (progress || !queue.length) return;

  progress = { current: 0, total: queue.length, active: null };
  for (const entry of queue) entry.error = null;
  const timer = setInterval(refreshProgress, 1000);
  try {
    for (const entry of queue) {
      progress.current += 1;
      progress.active = { stage: "upload", startedAt: performance.now(), size: entry.file.size, loaded: 0, sampleSeconds: 0 };
      entry.working = true;
      releaseResult(entry);
      refreshControls();

      try {
        const outcome = await uploadPdf(entry.file, profile, progress.active);
        if (outcome.error) {
          entry.error = outcome.error;
        } else {
          entry.result = { ...outcome, profile };
        }
      } catch {
        entry.error = "Связь с приложением прервалась. Проверьте, запущен ли сервер.";
      } finally {
        entry.working = false;
        refreshRow(entry);
      }
    }
  } finally {
    clearInterval(timer);
    progress = null;
    refreshControls();
  }
});
