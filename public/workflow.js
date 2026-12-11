import { getApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  addDoc,
  collection,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import { getFunctions, httpsCallable } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-functions.js";

const TARE_PER_CRATE = 5;
const DEFAULT_COMPANY_ID = "zhonglian";
const DEFAULT_COMPANY_NAME = "Zhonglian";
const DEFAULT_PHOTO = "/assets/fabimar-logo.webp";
const MAX_PHOTO_DATA_URL = 650_000;

export function mountWorkflow({ db, user, isAdmin, isRootAdmin, showToast, dateInZone, dateLabel, number, escapeHtml }) {
  const auth = getAuth(getApp());
  const functions = getFunctions(getApp(), "southamerica-west1");
  const handlers = [];
  const unsubscribers = [];
  let activeEntriesUnsubscribe = null;
  let employees = [];
  let companies = [];
  let assignments = [];
  let sessions = [];
  let activeEntries = [];
  let accessUsers = [];
  let resetRequests = [];
  let activeSession = null;
  let selectedEmployee = null;
  let employeeEditId = null;
  let companyBeforeCreate = DEFAULT_COMPANY_ID;
  let selectedCompanyId = DEFAULT_COMPANY_ID;
  let selectedShift = "Día";
  let workDate = dateInZone();
  let loadedPayroll = false;
  let employeePhoto = { dataUrl: "", loaded: false, changed: false, removed: false, hadPhoto: false, currentVersionId: "", pointerCreatedAt: null };
  let pendingPasswordIssue = null;
  let toast = showToast;

  const on = (element, eventName, callback) => {
    if (!element) return;
    element.addEventListener(eventName, callback);
    handlers.push([element, eventName, callback]);
  };

  const companySelect = document.getElementById("company-select");
  const shiftSelect = document.getElementById("shift-select");
  const dateInput = document.getElementById("work-date");
  const employeeDialog = document.getElementById("employee-dialog");
  const employeeForm = document.getElementById("employee-form");
  const assignmentDialog = document.getElementById("assignment-dialog");
  const weighDialog = document.getElementById("weigh-dialog");
  const companyDialog = document.getElementById("company-dialog");
  const csvPreviewDialog = document.getElementById("csv-preview-dialog");
  const resetDialog = document.getElementById("temporary-password-dialog");

  const assignmentId = (date, shift, employeeId, companyId) => `${date}_${shift}_${employeeId}_${companyId}`;
  const currentCompany = () => companies.find((item) => item.id === selectedCompanyId) || null;
  const fullName = (employee) => [employee?.nombres, employee?.apellidos].filter(Boolean).join(" ").trim();
  const ownedEmployees = () => employees.filter((item) => item.createdBy === user.uid && item.activo !== false);
  const contextAssignments = (date = workDate, shift = selectedShift) => assignments.filter((item) => item.fecha === date && item.turno === shift && item.status === "active");
  const activeAssignmentFor = (employeeId, date = workDate, shift = selectedShift) => contextAssignments(date, shift).find((item) => item.employeeId === employeeId);
  const sessionEntriesPath = (sessionId) => collection(db, "weighingSessions", sessionId, "entries");
  const appAdmin = isAdmin === true;
  const rootAdmin = isRootAdmin === true;

  function statusText(status) {
    return ({ pending: "Pendiente", approved: "Aprobado", rejected: "Rechazado", suspended: "Suspendido", deleted: "Dado de baja" })[status] || "Pendiente";
  }

  function millis(value) {
    return value?.toMillis ? value.toMillis() : value instanceof Date ? value.getTime() : 0;
  }

  function formatTimestamp(value) {
    if (!value) return "—";
    const date = value?.toDate ? value.toDate() : value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? "—" : new Intl.DateTimeFormat("es-EC", { dateStyle: "medium", timeStyle: "short", timeZone: "America/Guayaquil" }).format(date);
  }

  function setSync(label, online = true) {
    const element = document.getElementById("sync-status");
    if (!element) return;
    element.classList.toggle("offline", !online);
    element.innerHTML = "<i></i>" + escapeHtml(label);
  }

  function setContextDate() {
    dateInput.value = workDate;
  }

  function updateContextLabels() {
    const company = currentCompany();
    const label = company?.name || DEFAULT_COMPANY_NAME;
    const date = dateLabel(workDate, { day: "2-digit", month: "long", year: "numeric" });
    document.getElementById("weighing-context-label").textContent = `${label} · Turno ${selectedShift} · ${date}`;
    const plant = document.querySelector(".plant-card span:nth-child(2)");
    if (plant) plant.innerHTML = `<strong>${escapeHtml(label)}</strong><small>Turno ${escapeHtml(selectedShift)} · ${escapeHtml(dateLabel(workDate))}</small>`;
    document.getElementById("assignment-context").textContent = `${label} · Turno ${selectedShift} · ${date}`;
    refreshSessionContext();
  }

  function renderCompanyOptions() {
    const ordered = [...companies].sort((a, b) => {
      if (a.id === DEFAULT_COMPANY_ID) return -1;
      if (b.id === DEFAULT_COMPANY_ID) return 1;
      return a.name.localeCompare(b.name, "es");
    });
    companySelect.innerHTML = ordered.map((item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.name)}</option>`).join("") + '<option value="__create__">＋ Crear nueva empresa…</option>';
    if (!ordered.some((item) => item.id === selectedCompanyId)) selectedCompanyId = DEFAULT_COMPANY_ID;
    companySelect.value = selectedCompanyId;
    updateContextLabels();
  }

  async function ensureDefaultCompany() {
    const reference = doc(db, "companies", DEFAULT_COMPANY_ID);
    await runTransaction(db, async (transaction) => {
      const snapshot = await transaction.get(reference);
      if (!snapshot.exists()) {
        transaction.set(reference, {
          name: DEFAULT_COMPANY_NAME,
          createdBy: user.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp()
        });
      }
    });
  }

  function observeCompanies() {
    const reference = collection(db, "companies");
    const companyQuery = appAdmin ? reference : query(reference, where("createdBy", "==", user.uid));
    unsubscribers.push(onSnapshot(companyQuery, (snapshot) => {
      const map = new Map(companies.map((item) => [item.id, item]));
      snapshot.docs.forEach((item) => map.set(item.id, { id: item.id, ...item.data() }));
      companies = [...map.values()];
      renderCompanyOptions();
      renderSessionHistory();
    }, (error) => {
      console.error("No se pudieron cargar las empresas", error);
      toast("No se pudieron cargar las empresas.", true);
    }));
    if (!appAdmin) {
      unsubscribers.push(onSnapshot(doc(db, "companies", DEFAULT_COMPANY_ID), (snapshot) => {
        if (snapshot.exists()) {
          const map = new Map(companies.map((item) => [item.id, item]));
          map.set(snapshot.id, { id: snapshot.id, ...snapshot.data() });
          companies = [...map.values()];
          renderCompanyOptions();
        }
      }));
    }
  }

  function observeEmployees() {
    const reference = collection(db, "employees");
    const employeeQuery = appAdmin ? reference : query(reference, where("createdBy", "==", user.uid));
    unsubscribers.push(onSnapshot(employeeQuery, (snapshot) => {
      employees = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }))
        .sort((a, b) => fullName(a).localeCompare(fullName(b), "es"));
      document.getElementById("nomina-count").textContent = employees.filter((item) => item.activo !== false).length;
      renderEmployeeTable();
      renderAssignedEmployees();
      renderAssignmentList();
    }, (error) => {
      console.error("No se pudo cargar NOMINA", error);
      toast("No se pudo cargar NOMINA. Comprueba el acceso de esta cuenta.", true);
    }));
  }

  function observeAssignments() {
    const reference = collection(db, "dailyAssignments");
    const assignmentQuery = appAdmin ? reference : query(reference, where("createdBy", "==", user.uid));
    unsubscribers.push(onSnapshot(assignmentQuery, (snapshot) => {
      assignments = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
      updateContextLabels();
      renderAssignmentList();
      renderAssignedEmployees();
    }, (error) => {
      console.error("No se pudieron cargar las asignaciones", error);
      toast("No se pudieron cargar las asignaciones.", true);
    }));
  }

  function observeSessions() {
    const reference = collection(db, "weighingSessions");
    const sessionQuery = appAdmin ? query(reference, orderBy("numero", "desc"), limit(500)) : query(reference, where("createdBy", "==", user.uid));
    unsubscribers.push(onSnapshot(sessionQuery, (snapshot) => {
      sessions = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }))
        .sort((a, b) => Number(b.numero || 0) - Number(a.numero || 0));
      refreshSessionContext();
      renderSessionHistory();
    }, (error) => {
      console.error("No se pudo cargar el historial de pesadas", error);
      toast("No se pudo cargar el historial de pesadas.", true);
    }));
  }

  function observeAdminCollections() {
    if (!rootAdmin) return;
    unsubscribers.push(onSnapshot(query(collection(db, "userAccess"), orderBy("createdAt", "desc")), (snapshot) => {
      accessUsers = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
      renderUserAccess();
    }, (error) => {
      console.error("No se pudo cargar la administración de usuarios", error);
      toast("No se pudieron cargar las solicitudes de acceso.", true);
    }));
    unsubscribers.push(onSnapshot(query(collection(db, "passwordResetRequests"), orderBy("requestedAt", "desc")), (snapshot) => {
      resetRequests = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
      renderPasswordResets();
    }, (error) => {
      console.error("No se pudieron cargar las solicitudes de recuperación", error);
      toast("No se pudieron cargar las solicitudes de recuperación.", true);
    }));
  }

  function startActiveEntryListener(session) {
    if (activeEntriesUnsubscribe) activeEntriesUnsubscribe();
    activeEntriesUnsubscribe = null;
    activeEntries = [];
    if (!session) {
      renderEntryRows();
      return;
    }
    activeEntriesUnsubscribe = onSnapshot(sessionEntriesPath(session.id), (snapshot) => {
      activeEntries = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }))
        .sort((a, b) => millis(a.createdAt) - millis(b.createdAt));
      renderEntryRows();
      renderAssignedEmployees();
    }, (error) => {
      console.error("No se pudo cargar el detalle de la pesada", error);
      toast("No se pudo cargar el detalle de la pesada.", true);
    });
  }

  function refreshSessionContext() {
    const ownOpen = sessions.find((item) => item.companyId === selectedCompanyId && item.fecha === workDate && item.turno === selectedShift && item.status === "open" && item.createdBy === user.uid) || null;
    const changed = activeSession?.id !== ownOpen?.id;
    activeSession = ownOpen;
    if (changed) {
      loadedPayroll = false;
      startActiveEntryListener(activeSession);
    }
    renderSessionControls();
    renderSessionHistory();
  }

  function renderSessionControls() {
    const summary = document.getElementById("session-summary");
    const workspace = document.getElementById("weighing-workspace");
    const createButton = document.getElementById("create-session");
    const closeButton = document.getElementById("close-session");
    summary.hidden = !activeSession;
    createButton.hidden = Boolean(activeSession);
    closeButton.hidden = !activeSession;
    workspace.hidden = !activeSession || !loadedPayroll;
    if (activeSession) {
      document.getElementById("session-number").textContent = `N.º ${String(activeSession.numero).padStart(4, "0")}`;
      document.getElementById("session-detail").textContent = `${currentCompany()?.name || "Empresa"} · Turno ${activeSession.turno} · ${dateLabel(activeSession.fecha)}`;
      document.getElementById("load-payroll").textContent = loadedPayroll ? "Nómina cargada" : "Cargar nómina asignada";
      document.getElementById("load-payroll").disabled = loadedPayroll;
    }
    renderAssignedEmployees();
  }

  function renderEmployeeTable() {
    const search = document.getElementById("employee-search").value.trim().toLocaleLowerCase("es-EC");
    const visible = employees.filter((item) => {
      const haystack = `${item.nombres || ""} ${item.apellidos || ""} ${item.cedula || ""}`.toLocaleLowerCase("es-EC");
      return haystack.includes(search);
    });
    const tbody = document.getElementById("nomina-rows");
    if (!visible.length) {
      tbody.innerHTML = `<tr><td class="empty-row" colspan="6">${employees.length ? "No se encontraron personas." : "Importa el CSV o agrega la primera persona."}</td></tr>`;
    } else {
      tbody.innerHTML = visible.map((item) => {
        const mine = item.createdBy === user.uid;
        const adminOwner = appAdmin && !mine ? `<small class="owner-note">${escapeHtml(accessUsers.find((record) => record.id === item.createdBy)?.email || "Otro usuario")}</small>` : "";
        const actions = mine
          ? `<div class="row-actions"><button class="row-action" data-employee-action="edit" data-id="${escapeHtml(item.id)}" title="Editar perfil" aria-label="Editar persona">✎</button><button class="row-action" data-employee-action="toggle" data-id="${escapeHtml(item.id)}" title="${item.activo === false ? "Reactivar" : "Archivar"}" aria-label="${item.activo === false ? "Reactivar" : "Archivar"} persona">${item.activo === false ? "↻" : "⌑"}</button></div>`
          : `<span class="readonly-label">Solo consulta</span>`;
        return `<tr><td class="employee-name-cell">${escapeHtml(item.nombres)}</td><td class="employee-name-cell">${escapeHtml(item.apellidos)}${adminOwner}</td><td class="employee-cedula-cell">${escapeHtml(item.cedula)}</td><td>${item.edad == null ? "—" : escapeHtml(item.edad)}</td><td><span class="status-pill ${item.activo === false ? "status-muted" : "status-approved"}">${item.activo === false ? "Inactivo" : "Activo"}</span></td><td>${actions}</td></tr>`;
      }).join("");
    }
    document.getElementById("employee-record-count").textContent = `${visible.length} ${visible.length === 1 ? "persona" : "personas"}`;
  }

  function currentAssignmentsForContext() {
    return contextAssignments().filter((assignment) => assignment.companyId === selectedCompanyId && assignment.createdBy === user.uid);
  }

  function employeeTotalsInSession() {
    const totals = new Map();
    activeEntries.forEach((entry) => totals.set(entry.employeeId, (totals.get(entry.employeeId) || 0) + Number(entry.netLb || 0)));
    return totals;
  }

  function renderAssignedEmployees() {
    const tbody = document.getElementById("weigh-employee-rows");
    if (!tbody) return;
    const list = currentAssignmentsForContext()
      .map((assignment) => employees.find((item) => item.id === assignment.employeeId))
      .filter((item) => item && item.activo !== false);
    const search = (document.getElementById("weigh-employee-search")?.value || "").trim().toLocaleLowerCase("es-EC");
    const totals = employeeTotalsInSession();
    const visible = list.filter((item) => `${item.nombres} ${item.apellidos} ${item.cedula}`.toLocaleLowerCase("es-EC").includes(search));
    document.getElementById("assigned-count").textContent = `${list.length} ${list.length === 1 ? "persona" : "personas"}`;
    if (!visible.length) {
      tbody.innerHTML = `<tr><td class="empty-row" colspan="5">${list.length ? "No se encontraron personas." : "No hay personal asignado a esta empresa, fecha y turno."}</td></tr>`;
      return;
    }
    tbody.innerHTML = visible.map((item) => `<tr><td class="employee-name-cell">${escapeHtml(item.nombres)}</td><td class="employee-name-cell">${escapeHtml(item.apellidos)}</td><td class="employee-cedula-cell">${escapeHtml(item.cedula)}</td><td class="cumulative-cell">${number(totals.get(item.id) || 0, 1)} lb</td><td><button class="button button-primary button-small" data-weigh-employee="${escapeHtml(item.id)}" ${!activeSession || !loadedPayroll ? "disabled" : ""}>Pesar</button></td></tr>`).join("");
  }

  function renderEntryRows() {
    const tbody = document.getElementById("weighing-entry-rows");
    if (!tbody) return;
    if (!activeEntries.length) {
      tbody.innerHTML = '<tr><td class="empty-row" colspan="6">Todavía no se registran pesajes en esta sesión.</td></tr>';
      document.getElementById("weighing-entry-count").textContent = "0 pesajes";
      renderAssignedEmployees();
      return;
    }
    tbody.innerHTML = activeEntries.map((item) => `<tr><td>${escapeHtml(`${item.nombres || ""} ${item.apellidos || ""}`.trim())}</td><td>${escapeHtml(formatTimestamp(item.createdAt))}</td><td>${number(item.crateCount)}</td><td>${number(item.grossLb, 1)} lb</td><td>${number(item.tareLb, 1)} lb</td><td class="weight-cell">${number(item.netLb, 1)} lb</td></tr>`).join("");
    document.getElementById("weighing-entry-count").textContent = `${activeEntries.length} ${activeEntries.length === 1 ? "pesaje" : "pesajes"}`;
    renderAssignedEmployees();
  }

  function renderSessionHistory() {
    const tbody = document.getElementById("session-history-rows");
    if (!tbody) return;
    const visible = sessions.filter((item) => item.companyId === selectedCompanyId && item.turno === selectedShift);
    document.getElementById("session-count").textContent = `${visible.length} ${visible.length === 1 ? "sesión" : "sesiones"}`;
    if (!visible.length) {
      tbody.innerHTML = '<tr><td class="empty-row" colspan="7">No hay pesadas para esta empresa y turno.</td></tr>';
      return;
    }
    tbody.innerHTML = visible.map((item) => {
      const company = companies.find((candidate) => candidate.id === item.companyId);
      const creator = appAdmin && item.createdBy !== user.uid ? (accessUsers.find((record) => record.id === item.createdBy)?.email || "Otro usuario") : (item.createdBy === user.uid ? "Tú" : "");
      const exportButton = item.status === "closed" ? `<button class="text-button" data-export-session="${escapeHtml(item.id)}" type="button">Exportar CSV ↧</button>` : (item.createdBy === user.uid ? "En curso" : "Abierta");
      return `<tr><td class="lot-cell">N.º ${String(item.numero || 0).padStart(4, "0")}${creator ? `<small class="owner-note">${escapeHtml(creator)}</small>` : ""}</td><td>${escapeHtml(dateLabel(item.fecha))}</td><td>${escapeHtml(item.turno)}</td><td>${escapeHtml(company?.name || "Empresa")}</td><td><span class="status-pill ${item.status === "closed" ? "status-approved" : "status-pending"}">${item.status === "closed" ? "Cerrada" : "Abierta"}</span></td><td class="weight-cell">—</td><td>${exportButton}</td></tr>`;
    }).join("");
  }

  function renderAssignmentList() {
    const container = document.getElementById("assignment-list");
    if (!container || !assignmentDialog.open) return;
    const search = document.getElementById("assignment-search").value.trim().toLocaleLowerCase("es-EC");
    const list = ownedEmployees().filter((employee) => `${employee.nombres} ${employee.apellidos} ${employee.cedula}`.toLocaleLowerCase("es-EC").includes(search));
    if (!list.length) {
      container.innerHTML = '<div class="empty-state">No hay personal activo que coincida.</div>';
      return;
    }
    container.innerHTML = list.map((employee) => {
      const active = activeAssignmentFor(employee.id);
      const selectedHere = active?.companyId === selectedCompanyId;
      const assignedCompany = active ? (companies.find((item) => item.id === active.companyId)?.name || "otra empresa") : "";
      const meta = active ? (selectedHere ? "Asignado a esta jornada" : `Actualmente en ${escapeHtml(assignedCompany)} · al marcar se trasladará`) : "Sin asignar";
      return `<label class="assignment-option"><input type="checkbox" data-assignment-employee="${escapeHtml(employee.id)}" ${selectedHere ? "checked" : ""}><span><strong>${escapeHtml(fullName(employee))}</strong><small>Cédula ${escapeHtml(employee.cedula)} · ${meta}</small></span></label>`;
    }).join("");
  }

  function setViewMode(event) {
    if (event.detail?.view === "nomina") renderEmployeeTable();
    if (event.detail?.view === "weighings") {
      updateContextLabels();
      renderSessionControls();
      renderSessionHistory();
    }
    if (event.detail?.view === "admin" && rootAdmin) {
      renderUserAccess();
      renderPasswordResets();
    }
  }

  function readFormText(id) {
    return document.getElementById(id).value.trim();
  }

  function showEmployeeDialog(employee = null) {
    employeeEditId = employee?.id || null;
    employeeForm.reset();
    document.getElementById("employee-error").textContent = "";
    document.getElementById("employee-dialog-title").textContent = employeeEditId ? "Editar perfil" : "Nueva persona";
    document.getElementById("save-employee").textContent = employeeEditId ? "Guardar cambios" : "Guardar persona";
    document.getElementById("employee-nombres").value = employee?.nombres || "";
    document.getElementById("employee-apellidos").value = employee?.apellidos || "";
    document.getElementById("employee-cedula").value = employee?.cedula || "";
    document.getElementById("employee-phone").value = employee?.telefono || "";
    document.getElementById("employee-address").value = employee?.direccion || "";
    document.getElementById("employee-nationality").value = employee?.nacionalidad || "";
    document.getElementById("employee-age").value = employee?.edad ?? "";
    document.getElementById("employee-sex").value = employee?.sexo || "No especifica";
    employeePhoto = { dataUrl: "", loaded: !employee, changed: false, removed: false, hadPhoto: false };
    document.getElementById("employee-photo-preview").src = DEFAULT_PHOTO;
    document.getElementById("remove-employee-photo").hidden = true;
    employeeDialog.showModal();
    if (employee) loadEmployeePhoto(employee.id);
  }

  async function loadEmployeePhoto(employeeId) {
    const currentId = employeeId;
    try {
      const snapshot = await getDoc(doc(db, "employeePhotos", employeeId));
      if (employeeEditId !== currentId) return;
      employeePhoto.loaded = true;
      if (snapshot.exists()) {
        const photo = snapshot.data();
        employeePhoto.hadPhoto = true;
        employeePhoto.currentVersionId = photo.currentVersionId || "";
        employeePhoto.pointerCreatedAt = photo.createdAt || null;
        employeePhoto.removed = photo.archived === true;
        if (!photo.archived && photo.currentVersionId) {
          const version = await getDoc(doc(db, "employeePhotos", employeeId, "versions", photo.currentVersionId));
          if (employeeEditId !== currentId) return;
          if (version.exists()) {
            document.getElementById("employee-photo-preview").src = version.data().dataUrl;
          }
        }
        if (!photo.archived && photo.currentVersionId) {
          document.getElementById("remove-employee-photo").hidden = false;
        }
      }
    } catch (error) {
      console.error("No se pudo cargar la foto", error);
      toast("No se pudo cargar la foto de la persona.", true);
    }
  }

  async function compressPhoto(file) {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d", { alpha: false });
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    let quality = 0.78;
    let blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    while (blob && blob.size > 460_000 && quality > 0.45) {
      quality -= 0.08;
      blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    }
    if (!blob) throw new Error("No se pudo procesar la imagen.");
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("No se pudo leer la foto."));
      reader.readAsDataURL(blob);
    });
    if (dataUrl.length > MAX_PHOTO_DATA_URL) throw new Error("La foto sigue siendo demasiado grande. Prueba con otra imagen.");
    return dataUrl;
  }

  function employeePayload(form, current = null) {
    const ageText = String(form.get("edad") || "").trim();
    const age = ageText ? Number(ageText) : null;
    const cedula = String(form.get("cedula") || "").trim();
    const nombres = String(form.get("nombres") || "").trim();
    const apellidos = String(form.get("apellidos") || "").trim();
    if (!nombres || nombres.length > 100 || !apellidos || apellidos.length > 100 || !/^[0-9]{1,20}$/.test(cedula)) {
      throw new Error("Ingresa nombres, apellidos y una cédula numérica válida.");
    }
    if (age !== null && (!Number.isInteger(age) || age < 0 || age > 120)) throw new Error("La edad debe ser un número entre 0 y 120.");
    return {
      nombres,
      apellidos,
      cedula,
      telefono: String(form.get("telefono") || "").trim(),
      direccion: String(form.get("direccion") || "").trim(),
      nacionalidad: String(form.get("nacionalidad") || "").trim(),
      edad: age,
      sexo: String(form.get("sexo") || "No especifica"),
      activo: current?.activo !== false,
      updatedAt: serverTimestamp()
    };
  }

  async function saveEmployee(event) {
    event.preventDefault();
    const errorBox = document.getElementById("employee-error");
    errorBox.textContent = "";
    const button = document.getElementById("save-employee");
    button.disabled = true;
    try {
      const existing = employees.find((item) => item.id === employeeEditId) || null;
      const payload = employeePayload(new FormData(employeeForm), existing);
      const employeeRef = employeeEditId ? doc(db, "employees", employeeEditId) : doc(collection(db, "employees"));
      const batch = writeBatch(db);
      if (employeeEditId) {
        batch.update(employeeRef, payload);
      } else {
        batch.set(employeeRef, { ...payload, createdBy: user.uid, createdAt: serverTimestamp() });
      }
      const photoRef = doc(db, "employeePhotos", employeeRef.id);
      if (employeePhoto.changed && employeePhoto.dataUrl) {
        const versionRef = doc(collection(db, "employeePhotos", employeeRef.id, "versions"));
        batch.set(versionRef, {
          dataUrl: employeePhoto.dataUrl,
          contentType: "image/jpeg",
          createdBy: user.uid,
          createdAt: serverTimestamp()
        });
        if (employeePhoto.hadPhoto) {
          batch.update(photoRef, {
            currentVersionId: versionRef.id,
            archived: false,
            updatedBy: user.uid,
            updatedAt: serverTimestamp()
          });
        } else {
          batch.set(photoRef, {
            currentVersionId: versionRef.id,
            archived: false,
            createdBy: existing?.createdBy || user.uid,
            createdAt: serverTimestamp(),
            updatedBy: user.uid,
            updatedAt: serverTimestamp()
          });
        }
      } else if (employeePhoto.removed && employeePhoto.hadPhoto) {
        batch.update(photoRef, { archived: true, updatedBy: user.uid, updatedAt: serverTimestamp() });
      }
      await batch.commit();
      employeeDialog.close();
      toast(employeeEditId ? "Perfil actualizado." : "Persona agregada a NOMINA.");
    } catch (error) {
      console.error("No se pudo guardar el perfil", error);
      errorBox.textContent = error instanceof Error ? error.message : "No se pudo guardar. Comprueba tu conexión e inténtalo otra vez.";
    } finally {
      button.disabled = false;
    }
  }

  function parseCsvRows(text, delimiter) {
    const rows = [];
    let row = [];
    let field = "";
    let quoted = false;
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index];
      if (char === '"') {
        if (quoted && text[index + 1] === '"') { field += '"'; index += 1; }
        else quoted = !quoted;
      } else if (!quoted && char === delimiter) {
        row.push(field); field = "";
      } else if (!quoted && (char === "\n" || char === "\r")) {
        row.push(field);
        if (row.some((value) => value.trim())) rows.push(row);
        row = []; field = "";
        if (char === "\r" && text[index + 1] === "\n") index += 1;
      } else field += char;
    }
    row.push(field);
    if (row.some((value) => value.trim())) rows.push(row);
    return rows;
  }

  function parseEmployeeCsv(text) {
    const normalize = (value) => String(value || "").replace(/^\uFEFF/, "").trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    let rows = parseCsvRows(text, ";");
    let headerIndex = rows.findIndex((row) => row.map(normalize).some((value) => value.includes("cedula")) && row.map(normalize).some((value) => value.includes("personal")));
    if (headerIndex < 0) {
      rows = parseCsvRows(text, ",");
      headerIndex = rows.findIndex((row) => row.map(normalize).some((value) => value.includes("cedula")) && row.map(normalize).some((value) => value.includes("personal")));
    }
    if (headerIndex < 0) throw new Error("No se encontraron las columnas de personal y cédula.");
    const headers = rows[headerIndex].map(normalize);
    const nameIndex = headers.findIndex((value) => value.includes("personal"));
    const idIndex = headers.findIndex((value) => value.includes("cedula"));
    const result = rows.slice(headerIndex + 1).map((values) => ({
      sourceName: String(values[nameIndex] || "").trim(),
      nombres: String(values[nameIndex] || "").trim(),
      apellidos: "",
      cedula: String(values[idIndex] || "").trim()
    })).filter((item) => item.sourceName || item.cedula);
    if (!result.length) throw new Error("El archivo no contiene filas de personal.");
    if (result.some((item) => !item.sourceName || !/^[0-9]{1,20}$/.test(item.cedula))) throw new Error("Revisa el archivo: cada fila necesita un nombre completo y cédula numérica.");
    return result;
  }

  let pendingImport = [];
  function renderCsvPreview() {
    const tbody = document.getElementById("csv-preview-rows");
    tbody.innerHTML = pendingImport.map((item, index) => `<tr><td><small class="source-name">Archivo: ${escapeHtml(item.sourceName)}</small><input data-import-names="${index}" value="${escapeHtml(item.nombres)}" maxlength="100" aria-label="Nombres fila ${index + 1}"></td><td><input data-import-surnames="${index}" value="${escapeHtml(item.apellidos)}" maxlength="100" aria-label="Apellidos fila ${index + 1}" required></td><td class="employee-cedula-cell">${escapeHtml(item.cedula)}</td></tr>`).join("");
  }

  async function importCsv(file) {
    if (file.size > 2_000_000) throw new Error("El CSV supera el tamaño máximo de 2 MB.");
    const bytes = new Uint8Array(await file.arrayBuffer());
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { text = new TextDecoder("windows-1252").decode(bytes); }
    pendingImport = parseEmployeeCsv(text);
    renderCsvPreview();
    csvPreviewDialog.showModal();
  }

  async function commitCsvImport() {
    const errorBox = document.getElementById("csv-preview-error");
    errorBox.textContent = "";
    const rows = pendingImport.map((item, index) => ({
      ...item,
      nombres: document.querySelector(`[data-import-names="${index}"]`).value.trim(),
      apellidos: document.querySelector(`[data-import-surnames="${index}"]`).value.trim()
    }));
    if (rows.some((item) => !item.nombres || !item.apellidos || item.nombres.length > 100 || item.apellidos.length > 100)) {
      errorBox.textContent = "Completa y separa manualmente nombres y apellidos en todas las filas.";
      return;
    }
    if (rows.length > 450) {
      errorBox.textContent = "El archivo supera 450 personas. Divide el CSV antes de importarlo.";
      return;
    }
    const button = document.getElementById("confirm-csv-import");
    button.disabled = true;
    try {
      const batch = writeBatch(db);
      rows.forEach((item) => {
        const reference = doc(collection(db, "employees"));
        batch.set(reference, {
          nombres: item.nombres,
          apellidos: item.apellidos,
          cedula: item.cedula,
          telefono: "",
          direccion: "",
          nacionalidad: "",
          edad: null,
          sexo: "No especifica",
          activo: true,
          createdBy: user.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp()
        });
      });
      await batch.commit();
      csvPreviewDialog.close();
      pendingImport = [];
      toast(`Se importaron ${rows.length} personas. Completa los datos opcionales desde su perfil.`);
    } catch (error) {
      console.error("No se pudo importar NOMINA", error);
      errorBox.textContent = "No se pudo importar. Comprueba el acceso y vuelve a intentarlo.";
    } finally {
      button.disabled = false;
    }
  }

  function showAssignmentDialog() {
    document.getElementById("assignment-error").textContent = "";
    document.getElementById("assignment-search").value = "";
    renderAssignmentList();
    assignmentDialog.showModal();
    renderAssignmentList();
  }

  async function saveAssignments(event) {
    event.preventDefault();
    const errorBox = document.getElementById("assignment-error");
    errorBox.textContent = "";
    const chosen = new Set([...document.querySelectorAll("[data-assignment-employee]:checked")].map((input) => input.dataset.assignmentEmployee));
    const ownRoster = ownedEmployees();
    const batch = writeBatch(db);
    let writes = 0;
    for (const employee of ownRoster) {
      const active = assignments.filter((item) => item.employeeId === employee.id && item.fecha === workDate && item.turno === selectedShift && item.status === "active" && item.createdBy === user.uid);
      const selected = chosen.has(employee.id);
      const currentAtCompany = active.find((item) => item.companyId === selectedCompanyId);
      if (selected && !currentAtCompany) {
        active.forEach((item) => { batch.update(doc(db, "dailyAssignments", item.id), { status: "cancelled", updatedAt: serverTimestamp() }); writes += 1; });
        const targetId = assignmentId(workDate, selectedShift, employee.id, selectedCompanyId);
        const target = assignments.find((item) => item.id === targetId);
        if (target) batch.update(doc(db, "dailyAssignments", targetId), { status: "active", updatedAt: serverTimestamp() });
        else batch.set(doc(db, "dailyAssignments", targetId), {
          employeeId: employee.id,
          companyId: selectedCompanyId,
          fecha: workDate,
          turno: selectedShift,
          assignedBy: user.uid,
          createdBy: user.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
          status: "active"
        });
        writes += 1;
      } else if (!selected && currentAtCompany) {
        batch.update(doc(db, "dailyAssignments", currentAtCompany.id), { status: "cancelled", updatedAt: serverTimestamp() });
        writes += 1;
      }
    }
    if (writes > 450) {
      errorBox.textContent = "Hay demasiados cambios de asignación en una sola operación.";
      return;
    }
    const button = document.getElementById("save-assignments");
    button.disabled = true;
    try {
      if (writes) await batch.commit();
      assignmentDialog.close();
      toast(writes ? "Asignación guardada." : "La asignación no tuvo cambios.");
    } catch (error) {
      console.error("No se pudo guardar la asignación", error);
      errorBox.textContent = "No se pudo guardar la asignación. Vuelve a intentarlo.";
    } finally {
      button.disabled = false;
    }
  }

  async function createWeighingSession() {
    const assigned = currentAssignmentsForContext().filter((item) => employees.some((employee) => employee.id === item.employeeId && employee.activo !== false));
    if (!assigned.length) {
      toast("Asigna personal a esta empresa, fecha y turno antes de crear la pesada.", true);
      return;
    }
    const button = document.getElementById("create-session");
    button.disabled = true;
    try {
      const counterRef = doc(db, "weighingCounters", "global");
      const sessionRef = doc(collection(db, "weighingSessions"));
      await runTransaction(db, async (transaction) => {
        const snapshot = await transaction.get(counterRef);
        const nextNumber = (snapshot.exists() ? Number(snapshot.data().lastNumber) || 0 : 0) + 1;
        transaction.set(counterRef, { lastNumber: nextNumber, lastSessionId: sessionRef.id });
        transaction.set(sessionRef, {
          numero: nextNumber,
          companyId: selectedCompanyId,
          fecha: workDate,
          turno: selectedShift,
          status: "open",
          createdBy: user.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp()
        });
      });
      toast("Pesada creada.");
    } catch (error) {
      console.error("No se pudo crear la pesada", error);
      toast("No se pudo crear la pesada. Comprueba la conexión y vuelve a intentarlo.", true);
    } finally {
      button.disabled = false;
    }
  }

  async function closeWeighingSession() {
    if (!activeSession || !window.confirm(`¿Cerrar la pesada N.º ${activeSession.numero}? El historial quedará conservado.`)) return;
    const button = document.getElementById("close-session");
    button.disabled = true;
    try {
      await updateDoc(doc(db, "weighingSessions", activeSession.id), {
        status: "closed",
        closedBy: user.uid,
        closedAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      loadedPayroll = false;
      toast("Pesada cerrada y guardada en el historial.");
    } catch (error) {
      console.error("No se pudo cerrar la pesada", error);
      toast("No se pudo cerrar la pesada.", true);
    } finally {
      button.disabled = false;
    }
  }

  function openWeighDialog(employee) {
    if (!activeSession || !loadedPayroll) return;
    selectedEmployee = employee;
    document.getElementById("weigh-employee-name").textContent = fullName(employee);
    document.getElementById("weigh-identity-name").textContent = fullName(employee);
    document.getElementById("weigh-cedula").textContent = employee.cedula;
    document.getElementById("weigh-company-shift").textContent = `${currentCompany()?.name || "Empresa"} · ${selectedShift}`;
    document.getElementById("weigh-crates").value = "1";
    document.getElementById("weigh-gross").value = "";
    document.getElementById("weigh-error").textContent = "";
    document.getElementById("weigh-photo").src = DEFAULT_PHOTO;
    updateWeighPreview();
    const total = employeeTotalsInSession().get(employee.id) || 0;
    document.getElementById("weigh-cumulative").textContent = `${number(total, 1)} lb`;
    weighDialog.showModal();
    getDoc(doc(db, "employeePhotos", employee.id)).then(async (snapshot) => {
      if (selectedEmployee?.id !== employee.id || !snapshot.exists()) return;
      const photo = snapshot.data();
      if (photo.archived || !photo.currentVersionId) return;
      const version = await getDoc(doc(db, "employeePhotos", employee.id, "versions", photo.currentVersionId));
      if (selectedEmployee?.id === employee.id && version.exists()) {
        document.getElementById("weigh-photo").src = version.data().dataUrl;
      }
    }).catch((error) => console.warn("No se pudo consultar la foto", error));
    document.getElementById("weigh-gross").focus();
  }

  function updateWeighPreview() {
    const crates = Math.max(1, Number(document.getElementById("weigh-crates").value) || 1);
    const gross = Number(document.getElementById("weigh-gross").value) || 0;
    const tare = crates * TARE_PER_CRATE;
    const net = Math.max(0, gross - tare);
    const cumulative = (employeeTotalsInSession().get(selectedEmployee?.id) || 0) + net;
    document.getElementById("weigh-tare").textContent = `−${number(tare, 1)} lb`;
    document.getElementById("weigh-net").textContent = `${number(net, 1)} lb`;
    document.getElementById("weigh-cumulative").textContent = `${number(cumulative, 1)} lb`;
    document.getElementById("save-weigh").disabled = !selectedEmployee || !activeSession || gross < tare || gross <= 0 || crates > 20;
  }

  async function saveWeighingEntry(event) {
    event.preventDefault();
    if (!selectedEmployee || !activeSession) return;
    const crates = Number(document.getElementById("weigh-crates").value);
    const gross = Number(document.getElementById("weigh-gross").value);
    const tare = crates * TARE_PER_CRATE;
    const net = gross - tare;
    const errorBox = document.getElementById("weigh-error");
    errorBox.textContent = "";
    if (!Number.isInteger(crates) || crates < 1 || crates > 20 || !Number.isFinite(gross) || gross < tare || !Number.isFinite(net)) {
      errorBox.textContent = "El peso de balanza debe cubrir la tara de las gavetas.";
      return;
    }
    const button = document.getElementById("save-weigh");
    button.disabled = true;
    try {
      await addDoc(sessionEntriesPath(activeSession.id), {
        employeeId: selectedEmployee.id,
        nombres: selectedEmployee.nombres,
        apellidos: selectedEmployee.apellidos,
        cedula: selectedEmployee.cedula,
        grossLb: gross,
        crateCount: crates,
        tareLb: tare,
        netLb: net,
        createdBy: user.uid,
        createdAt: serverTimestamp()
      });
      weighDialog.close();
      selectedEmployee = null;
      toast("Pesaje individual guardado.");
    } catch (error) {
      console.error("No se pudo guardar el pesaje", error);
      errorBox.textContent = "No se pudo guardar el pesaje. Verifica que la sesión siga abierta y que la persona esté asignada.";
      button.disabled = false;
    }
  }

  async function exportSession(session) {
    try {
      const snapshot = await getDocs(query(sessionEntriesPath(session.id), orderBy("createdAt", "asc")));
      if (snapshot.empty) {
        toast("Esta sesión no tiene pesajes para exportar.", true);
        return;
      }
      const totals = new Map();
      snapshot.docs.forEach((item) => {
        const entry = item.data();
        const total = totals.get(entry.employeeId) || {
          employeeId: entry.employeeId,
          nombres: entry.nombres || "",
          apellidos: entry.apellidos || "",
          cedula: entry.cedula || "",
          count: 0,
          crates: 0,
          gross: 0,
          tare: 0,
          net: 0
        };
        total.count += 1;
        total.crates += Number(entry.crateCount) || 0;
        total.gross += Number(entry.grossLb) || 0;
        total.tare += Number(entry.tareLb) || 0;
        total.net += Number(entry.netLb) || 0;
        totals.set(entry.employeeId, total);
      });
      const companyName = companies.find((item) => item.id === session.companyId)?.name || "Empresa";
      const heading = ["N.º pesada", "Empresa", "Fecha", "Turno", "Nombres", "Apellidos", "Cédula", "N.º pesajes", "Gavetas", "Peso balanza lb", "Tara lb", "Libras netas"];
      const rows = [...totals.values()].sort((a, b) => (a.apellidos + a.nombres).localeCompare(b.apellidos + b.nombres, "es"))
        .map((item) => [session.numero, companyName, session.fecha, session.turno, item.nombres, item.apellidos, item.cedula, item.count, item.crates, item.gross.toFixed(1), item.tare.toFixed(1), item.net.toFixed(1)]);
      const csv = [heading, ...rows].map((row) => row.map((value) => `"${String(value ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");
      const url = URL.createObjectURL(new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `nomina-pesada-${String(session.numero).padStart(4, "0")}-${session.fecha}.csv`;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      console.error("No se pudo exportar la pesada", error);
      toast("No se pudo descargar la tabla de esta pesada.", true);
    }
  }

  function renderUserAccess() {
    if (!rootAdmin) return;
    const filter = document.getElementById("user-status-filter").value;
    const visible = accessUsers.filter((item) => filter === "all" || item.status === filter);
    const pending = accessUsers.filter((item) => item.status === "pending").length;
    document.getElementById("pending-count").textContent = String(pending);
    document.getElementById("user-count").textContent = `${visible.length} ${visible.length === 1 ? "usuario" : "usuarios"}`;
    const tbody = document.getElementById("user-access-rows");
    if (!visible.length) {
      tbody.innerHTML = '<tr><td class="empty-row" colspan="6">No hay usuarios para mostrar.</td></tr>';
      return;
    }
    tbody.innerHTML = visible.map((item) => {
      const rootSelf = item.email?.toLowerCase() === "jefferson@jeffersonapptic.com";
      const buttons = [];
      if (!rootSelf && item.status === "pending") {
        buttons.push(`<button class="button button-small button-primary" data-user-action="approve" data-id="${escapeHtml(item.id)}">Aprobar</button>`);
        buttons.push(`<button class="button button-small button-secondary" data-user-action="reject" data-id="${escapeHtml(item.id)}">Rechazar</button>`);
      } else if (!rootSelf && item.status === "approved") {
        buttons.push(`<button class="button button-small button-secondary" data-user-action="suspend" data-id="${escapeHtml(item.id)}">Suspender</button>`);
        buttons.push(`<button class="button button-small button-secondary" data-user-action="delete" data-id="${escapeHtml(item.id)}">Dar de baja</button>`);
      } else if (!rootSelf && ["suspended", "rejected"].includes(item.status)) {
        buttons.push(`<button class="button button-small button-secondary" data-user-action="restore" data-id="${escapeHtml(item.id)}">Reactivar</button>`);
      }
      const roleAction = !rootSelf ? `<button class="text-button role-action" data-user-action="role" data-id="${escapeHtml(item.id)}">${item.role === "admin" ? "Retirar admin" : "Hacer admin"}</button>` : "Principal";
      return `<tr><td>${escapeHtml(item.name || "Usuario")}</td><td class="employee-cedula-cell">${escapeHtml(item.email)}</td><td>${escapeHtml(formatTimestamp(item.createdAt))}</td><td>${rootSelf ? "Propietario" : roleAction}</td><td><span class="status-pill status-${escapeHtml(item.status || "pending")}">${statusText(item.status)}</span>${item.mustChangePassword ? '<small class="owner-note">Cambio de clave pendiente</small>' : ""}</td><td><div class="admin-action-stack">${buttons.join("")}</div></td></tr>`;
    }).join("");
  }

  function renderPasswordResets() {
    if (!rootAdmin) return;
    const tbody = document.getElementById("password-reset-rows");
    document.getElementById("recovery-count").textContent = `${resetRequests.length} ${resetRequests.length === 1 ? "solicitud" : "solicitudes"}`;
    if (!resetRequests.length) {
      tbody.innerHTML = '<tr><td class="empty-row" colspan="4">No hay solicitudes de recuperación.</td></tr>';
      return;
    }
    tbody.innerHTML = resetRequests.map((item) => {
      let action = '<span class="readonly-label">Atendida</span>';
      if (item.status === "pending") {
        action = `<div class="admin-action-stack"><button class="button button-small button-primary" data-reset-action="issue" data-id="${escapeHtml(item.id)}" type="button">Aprobar y generar temporal</button><button class="button button-small button-secondary" data-reset-action="reject" data-id="${escapeHtml(item.id)}" type="button">Rechazar</button></div>`;
      }
      return `<tr><td class="employee-cedula-cell">${escapeHtml(item.email || item.id)}</td><td>${escapeHtml(formatTimestamp(item.requestedAt))}</td><td><span class="status-pill status-${escapeHtml(item.status || "pending")}">${item.status === "pending" ? "Pendiente" : item.status === "issued" ? "Atendida" : "Rechazada"}</span></td><td>${action}</td></tr>`;
    }).join("");
  }

  function openTemporaryPassword(request) {
    const access = accessUsers.find((item) => item.email?.toLowerCase() === request.email?.toLowerCase());
    if (!access || access.status !== "approved") {
      toast("No se encontró una cuenta aprobada con ese correo.", true);
      return;
    }
    pendingPasswordIssue = { request, access, password: "" };
    document.getElementById("temporary-password-value").textContent = pendingPasswordIssue.password;
    document.getElementById("done-temporary-password").disabled = true;
    document.getElementById("done-temporary-password").textContent = "Generando…";
    resetDialog.showModal();
    httpsCallable(functions, "adminIssueTemporaryPassword")({ requestId: request.id }).then((result) => {
      if (!pendingPasswordIssue || pendingPasswordIssue.request.id !== request.id) return;
      pendingPasswordIssue.password = result.data?.temporaryPassword || "";
      document.getElementById("temporary-password-value").textContent = pendingPasswordIssue.password;
      document.getElementById("done-temporary-password").disabled = false;
      document.getElementById("done-temporary-password").textContent = "Listo";
    }).catch((error) => {
      console.error("No se pudo generar la contraseña temporal", error);
      pendingPasswordIssue = null;
      if (resetDialog.open) resetDialog.close();
      toast(error?.code === "functions/not-found"
        ? "La recuperación segura aún no está habilitada en Firebase."
        : "No se pudo generar la contraseña temporal.", true);
    });
  }

  async function confirmTemporaryPassword() {
    if (!pendingPasswordIssue) return;
    resetDialog.close();
    pendingPasswordIssue = null;
    toast("Contraseña temporal generada. Entrégala al usuario por un canal seguro.");
  }

  async function handleUserAction(button) {
    const item = accessUsers.find((record) => record.id === button.dataset.id);
    if (!item || !rootAdmin) return;
    const action = button.dataset.userAction;
    let update = { updatedAt: serverTimestamp() };
    if (action === "approve") update = { status: "approved", reviewedAt: serverTimestamp(), reviewedBy: user.uid, updatedAt: serverTimestamp() };
    if (action === "reject") update = { status: "rejected", reviewedAt: serverTimestamp(), reviewedBy: user.uid, updatedAt: serverTimestamp() };
    if (action === "suspend") {
      if (!window.confirm(`¿Suspender a ${item.email}? Sus registros se conservarán.`)) return;
      update = { status: "suspended", reviewedAt: serverTimestamp(), reviewedBy: user.uid, updatedAt: serverTimestamp() };
    }
    if (action === "delete") {
      if (!window.confirm(`¿Dar de baja a ${item.email}? Su cuenta no podrá entrar y todos sus registros se conservarán.`)) return;
      button.disabled = true;
      try {
        await httpsCallable(functions, "adminDeleteUser")({ uid: item.id });
        toast("Cuenta dada de baja. Sus registros se conservaron.");
      } catch (error) {
        console.error("No se pudo dar de baja la cuenta", error);
        toast(error?.code === "functions/not-found" ? "La baja segura aún no está habilitada en Firebase." : "No se pudo dar de baja la cuenta.", true);
      } finally {
        button.disabled = false;
      }
      return;
    }
    if (action === "restore") update = { status: "approved", reviewedAt: serverTimestamp(), reviewedBy: user.uid, updatedAt: serverTimestamp() };
    if (action === "role") {
      const role = item.role === "admin" ? "user" : "admin";
      if (!window.confirm(`${role === "admin" ? "Dar" : "Retirar"} a ${item.email} el rol de administrador?`)) return;
      update = { role, reviewedAt: serverTimestamp(), reviewedBy: user.uid, updatedAt: serverTimestamp() };
    }
    button.disabled = true;
    try {
      await updateDoc(doc(db, "userAccess", item.id), update);
      toast(action === "approve" ? "Solicitud aprobada." : action === "reject" ? "Solicitud rechazada." : action === "role" ? "Rol actualizado." : "Estado actualizado.");
    } catch (error) {
      console.error("No se pudo actualizar el usuario", error);
      toast("No se pudo actualizar el usuario.", true);
    } finally {
      button.disabled = false;
    }
  }

  async function handleResetAction(button) {
    const request = resetRequests.find((item) => item.id === button.dataset.id);
    if (!request || !rootAdmin) return;
    if (button.dataset.resetAction === "issue") {
      openTemporaryPassword(request);
      return;
    }
    if (!window.confirm(`¿Rechazar la solicitud de recuperación de ${request.email}?`)) return;
    try {
      await httpsCallable(functions, "adminReviewPasswordReset")({ requestId: request.id });
      toast("Solicitud de recuperación rechazada.");
    } catch (error) {
      console.error("No se pudo rechazar la solicitud", error);
      toast("No se pudo actualizar la solicitud.", true);
    }
  }

  async function createCompany(event) {
    event.preventDefault();
    const name = readFormText("company-name");
    const errorBox = document.getElementById("company-error");
    errorBox.textContent = "";
    if (!name || name.length > 100) {
      errorBox.textContent = "Ingresa un nombre de empresa válido.";
      return;
    }
    const button = document.getElementById("save-company");
    button.disabled = true;
    try {
      const ref = await addDoc(collection(db, "companies"), { name, createdBy: user.uid, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
      selectedCompanyId = ref.id;
      companyDialog.close();
      renderCompanyOptions();
      toast("Empresa agregada a tu lista.");
    } catch (error) {
      console.error("No se pudo crear la empresa", error);
      errorBox.textContent = "No se pudo crear la empresa. Comprueba el acceso e inténtalo otra vez.";
    } finally {
      button.disabled = false;
    }
  }

  async function exportEmployeesCsv() {
    const list = employees.filter((item) => item.activo !== false && (appAdmin || item.createdBy === user.uid));
    if (!list.length) {
      toast("No hay personas para exportar.", true);
      return;
    }
    const columns = ["Nombres", "Apellidos", "Cédula", "Teléfono", "Dirección", "Nacionalidad", "Edad", "Sexo"];
    const rows = list.map((item) => [item.nombres, item.apellidos, item.cedula, item.telefono, item.direccion, item.nacionalidad, item.edad ?? "", item.sexo]);
    const csv = [columns, ...rows].map((row) => row.map((value) => `"${String(value ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");
    const url = URL.createObjectURL(new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `nomina-${workDate}.csv`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  function onCompanyChange() {
    const value = companySelect.value;
    if (value === "__create__") {
      companySelect.value = companyBeforeCreate;
      document.getElementById("company-error").textContent = "";
      document.getElementById("company-name").value = "";
      companyDialog.showModal();
      document.getElementById("company-name").focus();
      return;
    }
    companyBeforeCreate = value;
    selectedCompanyId = value;
    updateContextLabels();
    renderAssignmentList();
    renderAssignedEmployees();
    renderSessionHistory();
  }

  function onShiftChange() {
    selectedShift = shiftSelect.value;
    updateContextLabels();
  }

  function onDateChange() {
    if (!dateInput.value) return;
    workDate = dateInput.value;
    updateContextLabels();
  }

  on(companySelect, "change", onCompanyChange);
  on(shiftSelect, "change", onShiftChange);
  on(dateInput, "change", onDateChange);
  on(document.getElementById("employee-search"), "input", renderEmployeeTable);
  on(document.getElementById("new-employee"), "click", () => showEmployeeDialog());
  on(document.getElementById("import-employees"), "click", () => document.getElementById("employee-csv-input").click());
  on(document.getElementById("employee-csv-input"), "change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try { await importCsv(file); }
    catch (error) { console.error("No se pudo leer el CSV", error); toast(error.message || "No se pudo leer el CSV.", true); }
    finally { event.target.value = ""; }
  });
  on(document.getElementById("employee-form"), "submit", saveEmployee);
  on(document.getElementById("close-employee-dialog"), "click", () => employeeDialog.close());
  on(document.getElementById("cancel-employee-dialog"), "click", () => employeeDialog.close());
  on(employeeDialog, "click", (event) => { if (event.target === employeeDialog) employeeDialog.close(); });
  on(document.getElementById("capture-employee-photo"), "click", () => document.getElementById("employee-photo-input").click());
  on(document.getElementById("employee-photo-input"), "change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      employeePhoto.dataUrl = await compressPhoto(file);
      employeePhoto.changed = true;
      employeePhoto.removed = false;
      document.getElementById("employee-photo-preview").src = employeePhoto.dataUrl;
      document.getElementById("remove-employee-photo").hidden = false;
    } catch (error) { toast(error.message || "No se pudo procesar la foto.", true); }
    finally { event.target.value = ""; }
  });
  on(document.getElementById("remove-employee-photo"), "click", () => {
    employeePhoto.removed = employeePhoto.hadPhoto;
    employeePhoto.changed = false;
    employeePhoto.dataUrl = "";
    document.getElementById("employee-photo-preview").src = DEFAULT_PHOTO;
    document.getElementById("remove-employee-photo").hidden = true;
  });
  on(document.getElementById("nomina-rows"), "click", async (event) => {
    const button = event.target.closest("[data-employee-action]");
    if (!button) return;
    const employee = employees.find((item) => item.id === button.dataset.id);
    if (!employee || employee.createdBy !== user.uid) return;
    if (button.dataset.employeeAction === "edit") showEmployeeDialog(employee);
    if (button.dataset.employeeAction === "toggle") {
      const next = employee.activo === false;
      if (!next && !window.confirm(`¿Archivar a ${fullName(employee)}? Sus asignaciones y pesadas históricas se conservarán.`)) return;
      try {
        await updateDoc(doc(db, "employees", employee.id), { activo: next, updatedAt: serverTimestamp() });
        toast(next ? "Persona reactivada." : "Persona archivada; sus datos se conservaron.");
      } catch (error) { console.error("No se pudo actualizar el perfil", error); toast("No se pudo cambiar el estado de la persona.", true); }
    }
  });
  on(document.getElementById("export-employees"), "click", exportEmployeesCsv);
  on(document.getElementById("close-company-dialog"), "click", () => companyDialog.close());
  on(document.getElementById("cancel-company-dialog"), "click", () => companyDialog.close());
  on(document.getElementById("company-form"), "submit", createCompany);
  on(companyDialog, "click", (event) => { if (event.target === companyDialog) companyDialog.close(); });
  on(document.getElementById("assign-workers"), "click", showAssignmentDialog);
  on(document.getElementById("close-assignment-dialog"), "click", () => assignmentDialog.close());
  on(document.getElementById("cancel-assignment-dialog"), "click", () => assignmentDialog.close());
  on(document.getElementById("assignment-search"), "input", renderAssignmentList);
  on(document.getElementById("assignment-form"), "submit", saveAssignments);
  on(assignmentDialog, "click", (event) => { if (event.target === assignmentDialog) assignmentDialog.close(); });
  on(document.getElementById("create-session"), "click", createWeighingSession);
  on(document.getElementById("close-session"), "click", closeWeighingSession);
  on(document.getElementById("load-payroll"), "click", () => {
    loadedPayroll = true;
    renderSessionControls();
  });
  on(document.getElementById("weigh-employee-search"), "input", renderAssignedEmployees);
  on(document.getElementById("weigh-employee-rows"), "click", (event) => {
    const button = event.target.closest("[data-weigh-employee]");
    const employee = employees.find((item) => item.id === button?.dataset.weighEmployee);
    if (employee) openWeighDialog(employee);
  });
  on(document.getElementById("weigh-crates"), "input", updateWeighPreview);
  on(document.getElementById("weigh-gross"), "input", updateWeighPreview);
  on(document.getElementById("close-weigh-dialog"), "click", () => { weighDialog.close(); selectedEmployee = null; });
  on(document.getElementById("cancel-weigh"), "click", () => { weighDialog.close(); selectedEmployee = null; });
  on(document.getElementById("weigh-form"), "submit", saveWeighingEntry);
  on(weighDialog, "click", (event) => { if (event.target === weighDialog) { weighDialog.close(); selectedEmployee = null; } });
  on(document.getElementById("session-history-rows"), "click", (event) => {
    const button = event.target.closest("[data-export-session]");
    const session = sessions.find((item) => item.id === button?.dataset.exportSession);
    if (session) exportSession(session);
  });
  on(document, "fabimar:view", setViewMode);
  on(document.getElementById("user-status-filter"), "change", renderUserAccess);
  on(document.getElementById("user-access-rows"), "click", (event) => {
    const button = event.target.closest("[data-user-action]");
    if (button) handleUserAction(button);
  });
  on(document.getElementById("password-reset-rows"), "click", (event) => {
    const button = event.target.closest("[data-reset-action]");
    if (button) handleResetAction(button);
  });
  on(document.getElementById("copy-temporary-password"), "click", async () => {
    if (!pendingPasswordIssue) return;
    try { await navigator.clipboard.writeText(pendingPasswordIssue.password); toast("Contraseña temporal copiada."); }
    catch { toast("No se pudo copiar; selecciónala y cópiala manualmente.", true); }
  });
  on(document.getElementById("close-temporary-password"), "click", () => { resetDialog.close(); pendingPasswordIssue = null; });
  on(document.getElementById("cancel-temporary-password"), "click", () => { resetDialog.close(); pendingPasswordIssue = null; });
  on(document.getElementById("done-temporary-password"), "click", confirmTemporaryPassword);
  on(resetDialog, "click", (event) => { if (event.target === resetDialog) { resetDialog.close(); pendingPasswordIssue = null; } });

  setContextDate();
  shiftSelect.value = selectedShift;
  document.getElementById("admin-nav").hidden = !rootAdmin;
  ensureDefaultCompany().catch((error) => {
    console.error("No se pudo preparar la empresa Zhonglian", error);
    toast("No se pudo cargar Zhonglian. Comprueba los permisos de Firestore.", true);
  });
  observeCompanies();
  observeEmployees();
  observeAssignments();
  observeSessions();
  observeAdminCollections();
  renderEmployeeTable();
  renderSessionHistory();

  return () => {
    if (activeEntriesUnsubscribe) activeEntriesUnsubscribe();
    unsubscribers.forEach((unsubscribe) => unsubscribe());
    handlers.forEach(([element, eventName, callback]) => element.removeEventListener(eventName, callback));
    [employeeDialog, assignmentDialog, weighDialog, companyDialog, csvPreviewDialog, resetDialog].forEach((dialog) => { if (dialog?.open) dialog.close(); });
  };
}

