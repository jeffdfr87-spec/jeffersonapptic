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
  getDocs,
  getFirestore,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  writeBatch,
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
const employeeDialog = document.getElementById("employee-dialog");
const employeeForm = document.getElementById("employee-form");
const employeeError = document.getElementById("employee-error");

let currentUser = null;
let records = [];
let employees = [];
let unsubscribeRecords = null;
let unsubscribeEmployees = null;
let editId = null;
let employeeEditId = null;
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

function parseCsvRows(text, delimiter) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') {
      if (quoted && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (!quoted && char === delimiter) {
      row.push(field);
      field = "";
    } else if (!quoted && (char === "\n" || char === "\r")) {
      row.push(field);
      if (row.some((value) => value.trim())) rows.push(row);
      row = [];
      field = "";
      if (char === "\r" && text[index + 1] === "\n") index += 1;
    } else {
      field += char;
    }
  }
  row.push(field);
  if (row.some((value) => value.trim())) rows.push(row);
  return rows;
}

function parseEmployeeCsv(text) {
  const normalizeHeader = (value) => String(value || "")
    .replace(/^\uFEFF/, "")
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  let rows = parseCsvRows(text, ";");
  let headerIndex = rows.findIndex((row) => row.map(normalizeHeader).includes("cedula") && row.map(normalizeHeader).includes("personal de descabezado"));
  if (headerIndex < 0) {
    rows = parseCsvRows(text, ",");
    headerIndex = rows.findIndex((row) => row.map(normalizeHeader).includes("cedula") && row.map(normalizeHeader).includes("personal de descabezado"));
  }
  if (headerIndex < 0) throw new Error("No se encontraron las columnas de personal y cédula.");
  const headers = rows[headerIndex].map(normalizeHeader);
  const nameIndex = headers.indexOf("personal de descabezado");
  const cedulaIndex = headers.indexOf("cedula");
  const imported = rows.slice(headerIndex + 1).map((values) => ({
    nombre: String(values[nameIndex] || "").trim(),
    cedula: String(values[cedulaIndex] || "").trim()
  })).filter((item) => item.nombre || item.cedula);
  if (!imported.length) throw new Error("El archivo no contiene personas para importar.");
  if (imported.some((item) => !item.nombre || !item.cedula || item.nombre.length > 100 || !/^[0-9]{1,20}$/.test(item.cedula))) {
    throw new Error("Revisa el archivo: cada persona necesita nombre y cédula numérica.");
  }
  return imported;
}

function employeeKey(item) {
  const nombre = String(item.nombre || "").normalize("NFC").trim().toLocaleLowerCase("es-EC");
  return nombre + "\u0000" + String(item.cedula || "").trim();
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
    if (unsubscribeEmployees) unsubscribeEmployees();
    unsubscribeRecords = null;
    unsubscribeEmployees = null;
    records = [];
    employees = [];
    document.getElementById("nomina-rows").replaceChildren();
    document.getElementById("nomina-count").textContent = "0";
    document.getElementById("employee-record-count").textContent = "0 personas";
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
  startNominaRealtime();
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

function startNominaRealtime() {
  if (unsubscribeEmployees) unsubscribeEmployees();
  const orderedEmployees = query(collection(db, "nomina"), orderBy("nombre"));
  unsubscribeEmployees = onSnapshot(orderedEmployees, (snapshot) => {
    employees = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
    document.getElementById("nomina-count").textContent = employees.length;
    renderNominaTable();
  }, (error) => {
    console.error("No se pudo leer la nómina", error);
    showToast("No se pudo cargar NOMINA. Comprueba el acceso de esta cuenta.", true);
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

function renderNominaTable() {
  const search = document.getElementById("employee-search").value.trim().toLocaleLowerCase("es-EC");
  const visible = employees.filter((item) => (String(item.nombre || "") + " " + String(item.cedula || "")).toLocaleLowerCase("es-EC").includes(search));
  const tbody = document.getElementById("nomina-rows");
  if (!employees.length) {
    tbody.innerHTML = '<tr><td class="empty-row" colspan="3">Importa el CSV o agrega la primera persona.</td></tr>';
  } else if (!visible.length) {
    tbody.innerHTML = '<tr><td class="empty-row" colspan="3">No se encontraron personas.</td></tr>';
  } else {
    tbody.innerHTML = visible.map((item) =>
      '<tr>' +
        '<td class="employee-name-cell">' + escapeHtml(item.nombre) + '</td>' +
        '<td class="employee-cedula-cell">' + escapeHtml(item.cedula) + '</td>' +
        '<td><div class="row-actions">' +
          '<button class="row-action" data-employee-action="edit" data-id="' + escapeHtml(item.id) + '" title="Editar" aria-label="Editar persona">✎</button>' +
          '<button class="row-action" data-employee-action="delete" data-id="' + escapeHtml(item.id) + '" title="Eliminar" aria-label="Eliminar persona">×</button>' +
        '</div></td>' +
      '</tr>'
    ).join("");
  }
  const count = visible.length;
  document.getElementById("employee-record-count").textContent = count + (count === 1 ? " persona" : " personas");
}

document.getElementById("period-filter").addEventListener("change", renderAll);
document.getElementById("table-search").addEventListener("input", renderRecordsTable);
document.getElementById("employee-search").addEventListener("input", renderNominaTable);

function setView(name) {
  const view = ["dashboard", "records", "nomina"].includes(name) ? name : "dashboard";
  document.getElementById("view-dashboard").hidden = view !== "dashboard";
  document.getElementById("view-records").hidden = view !== "records";
  document.getElementById("view-nomina").hidden = view !== "nomina";
  document.querySelectorAll(".nav-link").forEach((button) => button.classList.toggle("active", button.dataset.view === view));
  document.getElementById("breadcrumb-current").textContent = { dashboard: "Resumen", records: "Registros", nomina: "NOMINA" }[view];
  if (view === "records") renderRecordsTable();
  if (view === "nomina") renderNominaTable();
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

function openEmployeeDialog(employee = null) {
  employeeEditId = employee?.id || null;
  employeeForm.reset();
  employeeError.textContent = "";
  document.getElementById("employee-dialog-title").textContent = employeeEditId ? "Editar persona" : "Nueva persona";
  document.getElementById("save-employee").innerHTML = employeeEditId ? "Guardar cambios <span>↗</span>" : "Guardar persona <span>↗</span>";
  document.getElementById("employee-name").value = employee?.nombre || "";
  document.getElementById("employee-cedula").value = employee?.cedula || "";
  employeeDialog.showModal();
  document.getElementById("employee-name").focus();
}

document.getElementById("new-employee").addEventListener("click", () => openEmployeeDialog());
document.getElementById("close-employee-dialog").addEventListener("click", () => employeeDialog.close());
document.getElementById("cancel-employee-dialog").addEventListener("click", () => employeeDialog.close());
employeeDialog.addEventListener("click", (event) => {
  if (event.target === employeeDialog) employeeDialog.close();
});

employeeForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  employeeError.textContent = "";
  const form = new FormData(employeeForm);
  const nombre = String(form.get("nombre") || "").trim();
  const cedula = String(form.get("cedula") || "").trim();
  if (!nombre || nombre.length > 100 || !/^[0-9]{1,20}$/.test(cedula)) {
    employeeError.textContent = "Ingresa un nombre y una cédula numérica válida.";
    return;
  }
  const saveButton = document.getElementById("save-employee");
  saveButton.disabled = true;
  try {
    if (employeeEditId) {
      await updateDoc(doc(db, "nomina", employeeEditId), { nombre, cedula, updatedAt: serverTimestamp() });
      showToast("Persona actualizada.");
    } else {
      await addDoc(collection(db, "nomina"), {
        nombre,
        cedula,
        createdBy: currentUser.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      showToast("Persona agregada.");
    }
    employeeDialog.close();
  } catch (error) {
    console.error("No se pudo guardar la persona", error);
    employeeError.textContent = "No se pudo guardar. Comprueba el acceso y vuelve a intentarlo.";
  } finally {
    saveButton.disabled = false;
  }
});

document.getElementById("nomina-rows").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-employee-action]");
  if (!button) return;
  const employee = employees.find((item) => item.id === button.dataset.id);
  if (!employee) return;
  if (button.dataset.employeeAction === "edit") {
    openEmployeeDialog(employee);
    return;
  }
  if (button.dataset.employeeAction === "delete" && window.confirm("¿Eliminar a " + employee.nombre + " de NOMINA?")) {
    try {
      await deleteDoc(doc(db, "nomina", employee.id));
      showToast("Persona eliminada.");
    } catch (error) {
      console.error("No se pudo eliminar la persona", error);
      showToast("No se pudo eliminar la persona.", true);
    }
  }
});

const employeeCsvInput = document.getElementById("employee-csv-input");
const importEmployeesButton = document.getElementById("import-employees");
importEmployeesButton.addEventListener("click", () => employeeCsvInput.click());
employeeCsvInput.addEventListener("change", async () => {
  const file = employeeCsvInput.files?.[0];
  if (!file) return;
  importEmployeesButton.disabled = true;
  try {
    if (file.size > 2_000_000) throw new Error("El CSV supera el tamaño máximo de 2 MB.");
    const bytes = new Uint8Array(await file.arrayBuffer());
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      text = new TextDecoder("windows-1252").decode(bytes);
    }
    const imported = parseEmployeeCsv(text);
    const existingSnapshot = await getDocs(collection(db, "nomina"));
    const existingCounts = new Map();
    existingSnapshot.forEach((item) => {
      const key = employeeKey(item.data());
      existingCounts.set(key, (existingCounts.get(key) || 0) + 1);
    });
    const seenCounts = new Map();
    const pending = [];
    imported.forEach((item) => {
      const key = employeeKey(item);
      const seen = (seenCounts.get(key) || 0) + 1;
      seenCounts.set(key, seen);
      if (seen > (existingCounts.get(key) || 0)) pending.push(item);
    });
    if (!pending.length) {
      showToast("Todas las filas del archivo ya están registradas.");
      return;
    }
    if (pending.length > 450) throw new Error("El archivo supera 450 personas; divídelo antes de importar.");
    const idCounts = new Map();
    imported.forEach((item) => idCounts.set(item.cedula, (idCounts.get(item.cedula) || 0) + 1));
    const repeatedIds = [...idCounts.values()].filter((count) => count > 1).length;
    const repeatedNote = repeatedIds ? " Se conservarán las cédulas repetidas." : "";
    const skipped = imported.length - pending.length;
    const skippedNote = skipped ? " Se omitirán " + skipped + " filas ya registradas." : "";
    if (!window.confirm("Se agregarán " + pending.length + " personas a NOMINA." + repeatedNote + skippedNote + " ¿Continuar?")) return;
    if (!currentUser) throw new Error("Inicia sesión para importar el archivo.");
    const batch = writeBatch(db);
    pending.forEach((item) => {
      const reference = doc(collection(db, "nomina"));
      batch.set(reference, {
        ...item,
        createdBy: currentUser.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
    });
    await batch.commit();
    showToast("Se importaron " + pending.length + " personas.");
  } catch (error) {
    console.error("No se pudo importar el CSV", error);
    showToast(error instanceof Error ? error.message : "No se pudo importar el archivo. Revisa el acceso e inténtalo otra vez.", true);
  } finally {
    employeeCsvInput.value = "";
    importEmployeesButton.disabled = false;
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

