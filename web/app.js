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
    details.textContent = `${originalSize} · сжатие…`;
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

  progress = { current: 0, total: queue.length };
  for (const entry of queue) entry.error = null;
  for (const entry of queue) {
    progress.current += 1;
    entry.working = true;
    releaseResult(entry);
    refreshControls();

    try {
      const response = await fetch(`/api/compress/${profile}`, {
        method: "POST",
        headers: { "Content-Type": "application/pdf", Accept: "application/json" },
        body: entry.file,
      });
      if (!response.ok) {
        const problem = await response.json();
        entry.error = problem.error || "Не удалось сжать PDF.";
      } else {
        entry.result = { ...await response.json(), profile };
      }
    } catch {
      entry.error = "Связь с приложением прервалась. Проверьте, запущен ли сервер.";
    } finally {
      entry.working = false;
      refreshRow(entry);
    }
  }
  progress = null;
  refreshControls();
});
