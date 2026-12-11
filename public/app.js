import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getFirestore,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  updateDoc
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
// Enterprise Firestore databases use a named database; live snapshots keep the
// production dashboard current as the floor records each lot.
const db = getFirestore(app, "fabimaravance");
const zone = "America/Guayaquil";
const authView = document.getElementById("auth-view");
const appView = document.getElementById("app-view");
const loginForm = document.getElementById("login-form");
const loginError = document.getElementById("login-error");
const recordDialog = document.getElementById("record-dialog");
const recordForm = document.getElementById("record-form");
const recordError = document.getElementById("record-error");

let currentUser = null;
let records = [];
let unsubscribeRecords = null;
let editId = null;
let toastTimer = null;

function dateInZone(date = new Date()) {
  const values = Object.fromEntries(new Intl.DateTimeFormat("en", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return values.year + "-" + values.month + "-" + values.day;
}

function dateLabel(value, options = { day: "2-digit", month: "short" }) {
  if (!value) return "—";
  const [year, month, day] = value.split("-").map(Number);
  return new Intl.DateTimeFormat("es-EC", options).format(new Date(year, month - 1, day, 12));
}

function number(value, digits = 0) {
  return new Intl.NumberFormat("es-EC", { maximumFractionDigits: digits }).format(Number(value) || 0);
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

function showToast(message, isError = false) {
  const toast = document.getElementById("toast");
  toast.textContent = message;
  toast.classList.toggle("error", isError);
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 2800);
}

function setSyncState(online, label = "") {
  const element = document.getElementById("sync-status");
  element.classList.toggle("offline", !online);
  element.innerHTML = "<i></i>" + escapeHtml(label || (online ? "En vivo" : "Sin conexión"));
}

function explainAuthError(error) {
  const messages = {
    "auth/invalid-credential": "Correo o contraseña incorrectos.",
    "auth/user-not-found": "No encontramos una cuenta con ese correo.",
    "auth/wrong-password": "La contraseña no es correcta.",
    "auth/too-many-requests": "Demasiados intentos. Espera un momento y vuelve a probar.",
    "auth/network-request-failed": "No hay conexión. Revisa tu red e inténtalo otra vez."
  };
  return messages[error?.code] || "No se pudo iniciar sesión. Verifica tus datos e inténtalo de nuevo.";
}

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  loginError.textContent = "";
  const submit = loginForm.querySelector("button[type=submit]");
  submit.disabled = true;
  submit.innerHTML = "Ingresando…";
  const form = new FormData(loginForm);
  try {
    await signInWithEmailAndPassword(auth, String(form.get("email")).trim(), String(form.get("password")));
    loginForm.reset();
  } catch (error) {
    loginError.textContent = explainAuthError(error);
  } finally {
    submit.disabled = false;
    submit.innerHTML = 'Ingresar <span aria-hidden="true">↗</span>';
  }
});

onAuthStateChanged(auth, (user) => {
  currentUser = user;
  if (!user) {
    if (unsubscribeRecords) unsubscribeRecords();
    unsubscribeRecords = null;
    records = [];
    authView.hidden = false;
    appView.hidden = true;
    return;
  }
  authView.hidden = true;
  appView.hidden = false;
  const email = user.email || "Administrador";
  document.getElementById("user-name").textContent = email;
  document.getElementById("user-avatar").textContent = email.slice(0, 1).toUpperCase();
  startRealtime();
});

document.getElementById("sign-out").addEventListener("click", () => signOut(auth));

function startRealtime() {
  if (unsubscribeRecords) unsubscribeRecords();
  setSyncState(true, "Conectando");
  const recentRecords = query(collection(db, "registros"), orderBy("createdAt", "desc"), limit(300));
  unsubscribeRecords = onSnapshot(recentRecords, (snapshot) => {
    records = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
    setSyncState(true, "En vivo");
    renderAll();
  }, (error) => {
    console.error("No se pudo leer la bitácora", error);
    setSyncState(false);
    showToast("No se pudo cargar la bitácora. Comprueba el acceso de esta cuenta.", true);
  });
}

function periodRecords() {
  const mode = document.getElementById("period-filter").value;
  const today = dateInZone();
  if (mode === "all") return records;
  if (mode === "today") return records.filter((item) => item.date === today);
  if (mode === "month") return records.filter((item) => String(item.date).slice(0, 7) === today.slice(0, 7));
  const start = new Date(today + "T12:00:00");
  start.setDate(start.getDate() - 6);
  const startDate = dateInZone(start);
  return records.filter((item) => item.date >= startDate && item.date <= today);
}

function renderAll() {
  const filtered = periodRecords();
  const received = filtered.reduce((sum, item) => sum + (Number(item.receivedKg) || 0), 0);
  const processed = filtered.reduce((sum, item) => sum + (Number(item.processedKg) || 0), 0);
  const progress = received > 0 ? Math.min(100, Math.round((processed / received) * 100)) : 0;
  const lots = new Set(filtered.map((item) => String(item.lot || "").trim().toLowerCase()).filter(Boolean));
  const remaining = Math.max(0, received - processed);
  const mode = document.getElementById("period-filter").value;
  const periodLabel = mode === "today" ? "hoy" : mode === "7days" ? "en 7 días" : mode === "month" ? "este mes" : "en el historial";

  document.getElementById("metric-received").textContent = number(received) + " kg";
  document.getElementById("metric-processed").textContent = number(processed) + " kg";
  document.getElementById("metric-progress").textContent = progress + "%";
  document.getElementById("metric-lots").textContent = number(lots.size);
  document.getElementById("metric-received-note").textContent = "Materia prima recibida " + periodLabel;
  document.getElementById("metric-processed-note").textContent = "Peso descabezado " + periodLabel;
  document.getElementById("metric-progress-note").textContent = "Descabezado sobre lo recibido";
  document.getElementById("metric-lots-note").textContent = "Lotes únicos " + periodLabel;
  document.getElementById("metric-remaining").textContent = number(remaining) + " kg por procesar";
  document.getElementById("progress-line").style.width = progress + "%";
  document.getElementById("progress-ring").style.setProperty("--progress", progress + "%");
  document.getElementById("ring-value").textContent = progress + "%";
  document.getElementById("balance-processed").textContent = number(processed) + " kg";
  document.getElementById("balance-pending").textContent = number(remaining) + " kg";
  document.getElementById("balance-total").textContent = number(received) + " kg";
  document.getElementById("balance-empty").hidden = received > 0;
  document.getElementById("nav-count").textContent = number(records.length);
  renderWeekChart();
  document.getElementById("dashboard-rows").innerHTML = tableRows(filtered.slice(0, 7), false);
  renderRecordsTable();
}

function tableRows(items, includeActions) {
  if (!items.length) {
    const columns = includeActions ? 8 : 7;
    return '<tr><td class="empty-row" colspan="' + columns + '">Todavía no hay registros en este periodo.</td></tr>';
  }
  return items.map((item) => {
    const received = Number(item.receivedKg) || 0;
    const processed = Number(item.processedKg) || 0;
    const progress = received > 0 ? Math.min(100, Math.round(processed / received * 100)) : 0;
    const lot = escapeHtml(item.lot || "Sin lote");
    const shift = escapeHtml(item.shift || "—");
    const operator = escapeHtml(item.operator || "—");
    const date = escapeHtml(dateLabel(item.date));
    const actions = includeActions
      ? '<td><div class="row-actions"><button class="row-action" data-action="edit" data-id="' + escapeHtml(item.id) + '" title="Editar" aria-label="Editar registro">✎</button><button class="row-action" data-action="delete" data-id="' + escapeHtml(item.id) + '" title="Eliminar" aria-label="Eliminar registro">×</button></div></td>'
      : "";
    return '<tr>' +
      '<td class="lot-cell"><span class="lot-badge">L</span>' + lot + '</td>' +
      '<td>' + date + '</td>' +
      '<td>' + shift + '</td>' +
      '<td>' + operator + '</td>' +
      '<td class="weight-cell">' + number(received, 1) + ' kg</td>' +
      '<td class="weight-cell">' + number(processed, 1) + ' kg</td>' +
      '<td class="progress-cell"><div class="table-progress"><span class="table-progress-track"><span style="width:' + progress + '%"></span></span><small>' + progress + '%</small></div></td>' +
      actions + '</tr>';
  }).join("");
}

function renderWeekChart() {
  const chart = document.getElementById("week-chart");
  const today = dateInZone();
  const days = [];
  const totals = new Map();
  for (const item of records) totals.set(item.date, (totals.get(item.date) || 0) + (Number(item.processedKg) || 0));
  for (let offset = 6; offset >= 0; offset -= 1) {
    const date = new Date(today + "T12:00:00");
    date.setDate(date.getDate() - offset);
    const iso = dateInZone(date);
    days.push({ iso, value: totals.get(iso) || 0 });
  }
  const max = Math.max(1, ...days.map((day) => day.value));
  if (days.every((day) => day.value === 0)) {
    chart.innerHTML = '<div class="chart-empty">El gráfico aparecerá cuando se registren kilos descabezados.</div>';
    return;
  }
  chart.innerHTML = days.map((day) => {
    const barHeight = day.value > 0 ? Math.max(5, day.value / max * 100) : 3;
    const label = new Intl.DateTimeFormat("es-EC", { timeZone: zone, weekday: "short" }).format(new Date(day.iso + "T12:00:00")).replace(".", "");
    return '<div class="chart-day' + (day.iso === today ? " is-today" : "") + '">' +
      '<div class="chart-column"><span class="chart-bar' + (day.iso === today ? " is-today" : "") + '" style="height:' + barHeight + '%" data-value="' + number(day.value, 1) + ' kg"></span></div>' +
      '<span>' + escapeHtml(label.slice(0, 3)) + '</span></div>';
  }).join("");
}

function renderRecordsTable() {
  const search = document.getElementById("table-search").value.trim().toLowerCase();
  const visible = periodRecords().filter((item) => {
    const haystack = (String(item.lot || "") + " " + String(item.operator || "")).toLowerCase();
    return haystack.includes(search);
  });
  document.getElementById("records-rows").innerHTML = tableRows(visible, true);
  document.getElementById("record-count").textContent = visible.length + (visible.length === 1 ? " registro" : " registros");
}

document.getElementById("period-filter").addEventListener("change", renderAll);
document.getElementById("table-search").addEventListener("input", renderRecordsTable);

function setView(name) {
  const dashboard = name === "dashboard";
  document.getElementById("view-dashboard").hidden = !dashboard;
  document.getElementById("view-records").hidden = dashboard;
  document.querySelectorAll(".nav-link").forEach((button) => button.classList.toggle("active", button.dataset.view === name));
  document.getElementById("breadcrumb-current").textContent = dashboard ? "Resumen" : "Registros";
  if (!dashboard) renderRecordsTable();
}

document.querySelectorAll(".nav-link").forEach((button) => button.addEventListener("click", () => setView(button.dataset.view)));
document.querySelector("[data-view-link]").addEventListener("click", () => setView("records"));

function openRecordDialog(item = null) {
  editId = item?.id || null;
  recordForm.reset();
  recordError.textContent = "";
  document.getElementById("dialog-title").textContent = editId ? "Editar registro" : "Nuevo registro";
  document.getElementById("save-record").innerHTML = editId ? "Guardar cambios <span>↗</span>" : "Guardar registro <span>↗</span>";
  document.getElementById("record-lot").value = item?.lot || "";
  document.getElementById("record-date").value = item?.date || dateInZone();
  document.getElementById("record-shift").value = item?.shift || "Mañana";
  document.getElementById("record-operator").value = item?.operator || "";
  document.getElementById("record-received").value = item?.receivedKg ?? "";
  document.getElementById("record-processed").value = item?.processedKg ?? "";
  document.getElementById("record-note").value = item?.note || "";
  recordDialog.showModal();
  document.getElementById("record-lot").focus();
}

document.querySelectorAll("[data-new-record]").forEach((button) => button.addEventListener("click", () => openRecordDialog()));
document.getElementById("close-dialog").addEventListener("click", () => recordDialog.close());
document.getElementById("cancel-dialog").addEventListener("click", () => recordDialog.close());
recordDialog.addEventListener("click", (event) => {
  if (event.target === recordDialog) recordDialog.close();
});

recordForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  recordError.textContent = "";
  const form = new FormData(recordForm);
  const receivedKg = Number(form.get("receivedKg"));
  const processedKg = Number(form.get("processedKg"));
  if (!Number.isFinite(receivedKg) || receivedKg <= 0 || !Number.isFinite(processedKg) || processedKg < 0) {
    recordError.textContent = "Ingresa pesos válidos para continuar.";
    return;
  }
  if (processedKg > receivedKg) {
    recordError.textContent = "Los kg descabezados no pueden superar los kg recibidos.";
    return;
  }
  const payload = {
    lot: String(form.get("lot")).trim(),
    date: String(form.get("date")),
    shift: String(form.get("shift")),
    operator: String(form.get("operator")).trim(),
    receivedKg,
    processedKg,
    note: String(form.get("note") || "").trim()
  };
  const saveButton = document.getElementById("save-record");
  saveButton.disabled = true;
  try {
    if (editId) {
      await updateDoc(doc(db, "registros", editId), { ...payload, updatedAt: serverTimestamp() });
      showToast("Registro actualizado.");
    } else {
      await addDoc(collection(db, "registros"), {
        ...payload,
        createdBy: currentUser.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      showToast("Registro guardado.");
    }
    recordDialog.close();
  } catch (error) {
    console.error("No se pudo guardar el registro", error);
    recordError.textContent = "No se pudo guardar. Revisa tu conexión e inténtalo otra vez.";
  } finally {
    saveButton.disabled = false;
  }
});

document.getElementById("records-rows").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const item = records.find((record) => record.id === button.dataset.id);
  if (!item) return;
  if (button.dataset.action === "edit") {
    openRecordDialog(item);
    return;
  }
  if (button.dataset.action === "delete" && window.confirm("¿Eliminar el registro del lote " + item.lot + "?")) {
    try {
      await deleteDoc(doc(db, "registros", item.id));
      showToast("Registro eliminado.");
    } catch (error) {
      console.error("No se pudo eliminar el registro", error);
      showToast("No se pudo eliminar el registro.", true);
    }
  }
});

document.getElementById("export-csv").addEventListener("click", () => {
  const rows = periodRecords();
  if (!rows.length) {
    showToast("No hay registros para exportar.", true);
    return;
  }
  const columns = ["Lote", "Fecha", "Turno", "Responsable", "Kg recibidos", "Kg descabezados", "Nota"];
  const values = rows.map((item) => [item.lot, item.date, item.shift, item.operator, item.receivedKg, item.processedKg, item.note || ""]);
  const csv = [columns, ...values].map((row) => row.map((value) => '"' + String(value ?? "").replace(/"/g, '""') + '"').join(",")).join("\r\n");
  const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "avance-descabezado-" + dateInZone() + ".csv";
  anchor.click();
  URL.revokeObjectURL(url);
});

