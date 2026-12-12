import { mountPayments } from "./weighing-payments.js?v=eventos";
import { getApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  addDoc,
  collection,
  doc,
  getDoc,
  getDocs,
  getDocsFromServer,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  updateDoc,
  where,
  writeBatch
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { getFunctions, httpsCallable } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-functions.js";

const TARE_PER_CRATE = 5;
const DEFAULT_COMPANY_ID = "zhonglian";
const DEFAULT_PHOTO = "/assets/fabimar-logo.webp";
const MAX_PHOTO_DATA_URL = 650_000;

export function mountWorkflow({ db, user, company, companies, workContext, isAdmin, isRootAdmin, showToast, dateInZone, dateLabel, number, escapeHtml }) {
  const functions = getFunctions(getApp(), "southamerica-west1");
  const handlers = [];
  const unsubscribers = [];
  const historyEntryUnsubscribers = new Map();
  const historyEntryTotals = new Map();
  const historyDetails = new Map();
  const historyEntryCounts = new Map();
  let activeEntriesUnsubscribe = null;
  let employees = [];
  let sessions = [];
  let paymentSessions = [];
  const sessionNumbers = new Map();
  let activeEntries = [];
  let entriesOnline = false;
  let entryReadError = false;
  let closingSession = false;
  let syncingEntries = false;
  let syncFailed = false;
  let disposed = false;
  const outboxPrefix = `fabimar:pesadas:${user.uid}:`;
  const outboxKey = (id) => outboxPrefix + id;
  const pendingEntries = new Map();
  let outboxReadable = true;

  function readOutbox() {
    try {
      const saved = new Map();
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith(outboxPrefix)) continue;
        const raw = localStorage.getItem(key);
        if (raw) saved.set(key.slice(outboxPrefix.length), JSON.parse(raw));
      }
      pendingEntries.clear();
      saved.forEach((item, id) => pendingEntries.set(id, item));
      outboxReadable = true;
    } catch {
      outboxReadable = false;
    }
  }

  function redrawEntries() {
    renderEntryRows();
    renderSessionControls();
    renderSessionHistory();
    renderDailyWeighingSummary();
  }

  async function syncPendingEntries() {
    if (disposed || syncingEntries || !navigator.onLine) return;
    readOutbox();
    if (!pendingEntries.size) return;
    syncingEntries = true;
    syncFailed = false;
    redrawEntries();
    try {
      for (const [id, item] of [...pendingEntries]) {
        if (disposed) break;
        const sessionRef = doc(db, "weighingSessions", item.sessionId);
        const entryRef = doc(sessionEntriesPath(item.sessionId), id);
        try {
          await runTransaction(db, async (tx) => {
            const [entry, session] = await Promise.all([tx.get(entryRef), tx.get(sessionRef)]);
            if (entry.exists()) return;
            if (!session.exists() || session.data().status !== "open") throw new Error("Pesada cerrada");
            tx.set(entryRef, { ...item.data, createdAt: serverTimestamp() });
            if (item.data.netLb > 0 && !session.data().positiveEntryId) {
              tx.update(sessionRef, { positiveEntryId: id, updatedAt: serverTimestamp() });
            }
          });
          if (activeSession?.id === item.sessionId && !activeEntries.some((entry) => entry.id === id)) {
            activeEntries.push({ id, ...item.data, createdAt: new Date(item.savedAt) });
          }
          localStorage.removeItem(outboxKey(id));
          pendingEntries.delete(id);
        } catch (error) {
          syncFailed = true;
          console.warn("Pesaje pendiente de sincronizar", error.code || error.message);
        }
      }
    } finally {
      syncingEntries = false;
      if (!disposed) redrawEntries();
    }
  }
  let accessUsers = [];
  let resetRequests = [];
  let activeSession = null;
  let resumedSessionId = null;
  let selectedEmployee = null;
  let employeeEditId = null;
  const selectedCompanyId = company.id;
  const { shift: selectedShift, date: workDate } = workContext;
  let employeePhoto = { dataUrl: "", loaded: false, changed: false, removed: false, hadPhoto: false, currentVersionId: "", pointerCreatedAt: null };
  let pendingPasswordIssue = null;
  let toast = showToast;

  const on = (element, eventName, callback) => {
    if (!element) return;
    element.addEventListener(eventName, callback);
    handlers.push([element, eventName, callback]);
  };

  const employeeDialog = document.getElementById("employee-dialog");
  const employeeForm = document.getElementById("employee-form");
  const weighDialog = document.getElementById("weigh-dialog");
  const resetDialog = document.getElementById("temporary-password-dialog");

  const currentCompany = () => company;
  const fullName = (employee) => [employee?.nombres, employee?.apellidos].filter(Boolean).join(" ").trim();
  let sharedRoster = [];
  let stopSharedRoster;
  let rosterStatus = "";
  const weighingRoster = () => (appAdmin ? employees : sharedRoster)
    .filter((item) => item.activo === true && !item.retirado);

  function observeWeighingRoster() {
    if (activeSession && stopSharedRoster) return;
    stopSharedRoster?.();
    stopSharedRoster = null;
    sharedRoster = [];
    rosterStatus = "";
    if (appAdmin || !activeSession) return;
    rosterStatus = "Cargando nómina…";
    const source = query(collection(db, "employees"), where("activo", "==", true));
    stopSharedRoster = onSnapshot(source, (snapshot) => {
      sharedRoster = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }))
        .sort((a, b) => fullName(a).localeCompare(fullName(b), "es"));
      rosterStatus = "";
      renderAssignedEmployees();
    }, () => {
      rosterStatus = "No se pudo cargar la nómina.";
      renderAssignedEmployees();
    });
  }
  const sessionEntriesPath = (sessionId) => collection(db, "weighings", sessionId, "entries");
  const appAdmin = isAdmin === true;
  const rootAdmin = isRootAdmin === true;
  const companyNames = new Map(companies.map(({ id, name }) => [id, name]));
  const companyName = (id = DEFAULT_COMPANY_ID) => companyNames.get(id) || id;
  const isDailySession = (item) => item.status !== "void" && item.fecha === workDate
    && (appAdmin || item.companyId === selectedCompanyId);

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

  function updateContextLabels() {
    const label = company.name;
    const date = dateLabel(workDate, { day: "2-digit", month: "long", year: "numeric" });
    document.getElementById("weighing-context-label").textContent = `${label} · Turno ${selectedShift} · ${date}`;
    const plant = document.querySelector(".plant-card span:nth-child(2)");
    if (plant) plant.innerHTML = `<strong>${escapeHtml(label)}</strong><small>Turno ${escapeHtml(selectedShift)} · ${escapeHtml(dateLabel(workDate))}</small>`;
    refreshSessionContext();
  }

  function observeEmployees() {
    const reference = collection(db, "employees");
    const constraints = [];
    if (!appAdmin) constraints.push(where("createdBy", "==", user.uid));

    const employeeQuery = constraints.length ? query(reference, ...constraints) : reference;
    unsubscribers.push(onSnapshot(employeeQuery, (snapshot) => {
      employees = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }))

        .sort((a, b) => fullName(a).localeCompare(fullName(b), "es"));
      document.getElementById("nomina-count").textContent = employees.filter((item) => item.activo !== false).length;
      renderEmployeeTable();
      renderAssignedEmployees();
      if (stopWeighingEvents) renderRecoveryArchive();
    }, (error) => {
      console.error("No se pudo cargar NOMINA", error);
      toast("No se pudo cargar NOMINA. Comprueba el acceso de esta cuenta.", true);
    }));
  }

  function observeSessions() {
    const reference = collection(db, "weighingSessions");
    const sessionQuery = appAdmin ? reference
      : query(reference, where("companyId", "==", selectedCompanyId));
    unsubscribers.push(onSnapshot(sessionQuery, (snapshot) => {
      if (appAdmin) snapshot.docs.forEach((item) => sessionNumbers.set(item.id, item.data().numero));
      paymentSessions = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
      sessions = paymentSessions.filter((item) => !item.removed)
        .sort((a, b) => Number(b.numero || 0) - Number(a.numero || 0));
      updateConsultationSessions();
      refreshSessionContext();
      observeHistoryEntries();
      renderSessionHistory();
      renderDailyWeighingSummary();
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
    entriesOnline = false;
    entryReadError = false;
    if (!session) {
      renderEntryRows();
      return;
    }
    activeEntriesUnsubscribe = onSnapshot(sessionEntriesPath(session.id), { includeMetadataChanges: true }, (snapshot) => {
      entriesOnline = !snapshot.metadata.fromCache;
      activeEntries = snapshot.docs.map((item) => ({ id: item.id, ...item.data() })).filter((item) => !item.removed)
        .sort((a, b) => millis(a.createdAt) - millis(b.createdAt));
      redrawEntries();
      if (entriesOnline) void syncPendingEntries();
    }, (error) => {
      entriesOnline = false;
      entryReadError = true;
      renderSessionControls();
      console.error("No se pudo cargar el detalle de la pesada", error);
    });
  }

  const canResume = (item) => item?.status === "open" && item.createdBy === user.uid && item.companyId === selectedCompanyId;
  const historyDate = document.getElementById("weighing-history-date");
  historyDate.value = workDate;
  document.getElementById("weighing-history-date-label").hidden = !appAdmin;
  const shownDate = () => appAdmin && historyDate.value ? historyDate.value : workDate;
  const isListedSession = (item) => shownDate() === workDate
    ? isDailySession(item) || canResume(item)
    : item.fecha === shownDate() && item.status !== "void";

  function refreshSessionContext() {
    const resumed = sessions.find((item) => item.id === resumedSessionId && canResume(item));
    const ownOpen = resumed || sessions.find((item) => item.companyId === selectedCompanyId && item.fecha === workDate && item.turno === selectedShift && item.status === "open" && item.createdBy === user.uid) || null;
    const changed = activeSession?.id !== ownOpen?.id;
    activeSession = ownOpen;
    if (changed) {
      document.getElementById("weigh-employee-search").value = "";
      observeWeighingRoster();
      startActiveEntryListener(activeSession);
      observeHistoryEntries();
    }
    renderSessionControls();
    renderSessionHistory();
  }

  function observeHistoryEntries() {
    const visibleSessions = sessions.filter((item) => (isListedSession(item) || isDailySession(item))
      && item.id !== activeSession?.id);
    const visibleIds = new Set(visibleSessions.map((item) => item.id));
    for (const [sessionId, unsubscribe] of historyEntryUnsubscribers) {
      if (visibleIds.has(sessionId)) continue;
      unsubscribe();
      historyEntryUnsubscribers.delete(sessionId);
      historyEntryTotals.delete(sessionId);
      historyDetails.delete(sessionId);
      historyEntryCounts.delete(sessionId);
    }
    for (const session of visibleSessions) {
      if (historyEntryUnsubscribers.has(session.id)) continue;
      const unsubscribe = onSnapshot(sessionEntriesPath(session.id), { includeMetadataChanges: true }, (snapshot) => {
        const entries = snapshot.docs.map((item) => item.data()).filter((item) => !item.removed);
        if (appAdmin && !snapshot.metadata.fromCache) historyDetails.set(session.id, entries);
        historyEntryTotals.set(session.id, entries.reduce((total, item) => total + Number(item.netLb || 0), 0));
        historyEntryCounts.set(session.id, entries.length);
        renderSessionHistory();
        renderDailyWeighingSummary();
      }, (error) => {
        console.error("No se pudo cargar el resumen de la pesada", error);
        historyEntryTotals.set(session.id, null);
        historyEntryCounts.set(session.id, null);
        renderSessionHistory();
        renderDailyWeighingSummary();
      });
      historyEntryUnsubscribers.set(session.id, unsubscribe);
    }
  }

  function renderSessionControls() {
    const summary = document.getElementById("session-summary");
    const workspace = document.getElementById("weighing-workspace");
    const createButton = document.getElementById("create-session");
    const closeButton = document.getElementById("close-session");
    summary.hidden = !activeSession;
    createButton.hidden = Boolean(activeSession);
    closeButton.hidden = !activeSession;
    const pending = [...pendingEntries.values()].filter((item) => item.sessionId === activeSession?.id).length;
    const online = navigator.onLine && entriesOnline;
    closeButton.disabled = !online || pending > 0 || !outboxReadable || closingSession;
    document.getElementById("weighing-sync").textContent = !outboxReadable
      ? "El navegador no pudo leer los pesajes locales."
      : pending
        ? `${pending} pesaje(s) guardados en este dispositivo. ${syncFailed ? "Se reintentará la sincronización." : "Pendientes de sincronizar."}`
        : entryReadError ? "No se pudo consultar el detalle. Recarga la página para volver a intentar."
          : online ? "" : "Sin conexión con Firestore. Puedes pesar y sincronizar después.";
    workspace.hidden = !activeSession;
    if (activeSession) {
      document.getElementById("session-number").textContent = `N.º ${String(activeSession.numero).padStart(4, "0")}`;
      document.getElementById("session-detail").textContent = `${currentCompany()?.name || "Empresa"} · Turno ${activeSession.turno} · ${dateLabel(activeSession.fecha)}`;
    }
    renderAssignedEmployees();
  }

  function renderEmployeeTable() {
    const search = document.getElementById("employee-search").value.trim().toLocaleLowerCase("es-EC");
    const visible = employees.filter((item) => {
      if (item.retirado === true) return false;
      const haystack = `${item.nombres || ""} ${item.apellidos || ""} ${item.cedula || ""} ${item.id}`.toLocaleLowerCase("es-EC");
      return haystack.includes(search);
    });
    const tbody = document.getElementById("nomina-rows");
    if (!visible.length) {
      tbody.innerHTML = `<tr><td class="empty-row" colspan="6">${employees.some((item) => !item.retirado) ? "No se encontraron personas." : "Agrega la primera persona."}</td></tr>`;
    } else {
      tbody.innerHTML = visible.map((item) => {
        const mine = item.createdBy === user.uid;
        const adminOwner = appAdmin && !mine ? `<small class="owner-note">${escapeHtml(accessUsers.find((record) => record.id === item.createdBy)?.email || "Otro usuario")}</small>` : "";
        const actions = mine || appAdmin
          ? `<div class="row-actions">
              <button class="row-action" data-employee-action="edit" data-id="${escapeHtml(item.id)}">Editar</button>
              <button class="row-action" data-employee-action="toggle" data-id="${escapeHtml(item.id)}">${item.activo === false ? "Reactivar" : "Suspender"}</button>
              ${appAdmin ? `<button class="row-action" data-employee-action="remove" data-id="${escapeHtml(item.id)}">Quitar</button>` : ""}
            </div>`
          : "";
        return `<tr><td class="employee-name-cell">${escapeHtml(item.nombres)}<button type="button" class="row-action owner-note" data-employee-action="card" data-id="${escapeHtml(item.id)}">ID: ${escapeHtml(item.id)}</button></td><td class="employee-name-cell">${escapeHtml(item.apellidos)}${appAdmin ? `<small class="owner-note">${escapeHtml(companyName(item.companyId))}</small>` : ""}${adminOwner}</td><td class="employee-cedula-cell">${escapeHtml(item.cedula)}</td><td>${item.edad == null ? "—" : escapeHtml(item.edad)}</td><td><span class="status-pill ${item.activo === false ? "status-muted" : "status-approved"}">${item.activo === false ? "Suspendido" : "Activo"}</span></td><td>${actions}</td></tr>`;
      }).join("");
    }
    document.getElementById("employee-record-count").textContent = `${visible.length} ${visible.length === 1 ? "persona" : "personas"}`;
  }

  function employeeTotalsInSession() {
    const totals = new Map();
    entriesForDisplay().forEach((entry) => totals.set(entry.employeeId, (totals.get(entry.employeeId) || 0) + Number(entry.netLb || 0)));
    return totals;
  }

  function entriesForDisplay() {
    const confirmedIds = new Set(activeEntries.map((entry) => entry.id));
    const local = [...pendingEntries].filter(([id, item]) => item.sessionId === activeSession?.id && !confirmedIds.has(id));
    return [...activeEntries, ...local.map(([id, item]) => ({ id, ...item.data, createdAt: new Date(item.savedAt) }))];
  }

  function renderAssignedEmployees() {
    const tbody = document.getElementById("weigh-employee-rows");
    if (!tbody) return;
    const list = weighingRoster();
    const search = (document.getElementById("weigh-employee-search")?.value || "").trim().toLocaleLowerCase("es-EC");
    const totals = employeeTotalsInSession();
    const visible = list.filter((item) => `${item.nombres} ${item.apellidos} ${item.cedula}`.toLocaleLowerCase("es-EC").includes(search));
    document.getElementById("assigned-count").textContent = `${list.length} ${list.length === 1 ? "persona" : "personas"}`;
    if (!visible.length) {
      tbody.innerHTML = `<tr><td class="empty-row" colspan="5">${rosterStatus || (list.length ? "No se encontraron personas." : "No hay personas activas en la nómina.")}</td></tr>`;
      return;
    }
    tbody.innerHTML = visible.map((item) => `<tr><td class="employee-name-cell">${escapeHtml(item.nombres)}</td><td class="employee-name-cell">${escapeHtml(item.apellidos)}</td><td class="employee-cedula-cell">${escapeHtml(item.cedula)}</td><td class="cumulative-cell">${number(totals.get(item.id) || 0, 1)} lb</td><td><button class="button button-primary button-small" data-weigh-employee="${escapeHtml(item.id)}" ${!activeSession ? "disabled" : ""}>Pesar</button></td></tr>`).join("");
  }

  function renderEntryRows() {
    const entries = entriesForDisplay();
    const tbody = document.getElementById("weighing-entry-rows");
    if (!tbody) return;
    if (!entries.length) {
      tbody.innerHTML = '<tr><td class="empty-row" colspan="6">Todavía no se registran pesajes en esta sesión.</td></tr>';
      document.getElementById("weighing-entry-count").textContent = "0 pesajes";
      renderAssignedEmployees();
      return;
    }
    tbody.innerHTML = entries.map((item) => `<tr><td>${escapeHtml(`${item.nombres || ""} ${item.apellidos || ""}`.trim())}</td><td>${escapeHtml(formatTimestamp(item.createdAt))}</td><td>${number(item.crateCount)}</td><td>${number(item.grossLb, 1)} lb</td><td>${number(item.tareLb, 1)} lb</td><td class="weight-cell">${number(item.netLb, 1)} lb</td></tr>`).join("");
    document.getElementById("weighing-entry-count").textContent = `${entries.length} ${entries.length === 1 ? "pesaje" : "pesajes"}`;
    renderAssignedEmployees();
  }

  function renderSessionHistory() {
    const tbody = document.getElementById("session-history-rows");
    if (!tbody) return;
    const daily = sessions.filter(isListedSession);
    const selected = dailySessionFilter.value;
    dailySessionFilter.replaceChildren(new Option("Todas las pesadas", ""));
    for (const session of daily) {
      dailySessionFilter.add(new Option(`N.º ${String(session.numero).padStart(4, "0")} · ${dateLabel(session.fecha)} · ${companyName(session.companyId)} · ${session.turno}`, session.id));
    }
    if (daily.some((session) => session.id === selected)) dailySessionFilter.value = selected;
    const visible = daily.filter((session) => !dailySessionFilter.value || session.id === dailySessionFilter.value);
    const historical = shownDate() !== workDate;
    document.getElementById("weighing-history-title").textContent = historical ? "Pesadas del " + dateLabel(shownDate()) : "Pesadas del día";
    document.getElementById("daily-payments").hidden = !appAdmin || historical;
    document.getElementById("daily-rate-button").hidden = !appAdmin || historical;
    payments.render();
    if (detailDialog.open) renderWeighingDetail();
    document.getElementById("session-count").textContent = `${visible.length} ${visible.length === 1 ? "sesión" : "sesiones"}`;
    if (!visible.length) {
      tbody.innerHTML = '<tr><td class="empty-row" colspan="7">Todavía no hay pesadas para esta jornada.</td></tr>';
      return;
    }
    tbody.innerHTML = visible.map((item) => {

      const creator = item.createdBy !== user.uid ? (accessUsers.find((record) => record.id === item.createdBy)?.email || "Otro usuario") : (item.createdBy === user.uid ? "Tú" : "");
      const exportButton = item.status === "closed" ? `<button class="text-button" data-export-session="${escapeHtml(item.id)}" type="button">Exportar CSV ↧</button>` : (item.createdBy === user.uid ? "En curso" : "Abierta");
      const total = item.id === activeSession?.id
        ? entriesForDisplay().reduce((sum, entry) => sum + Number(entry.netLb || 0), 0)
        : historyEntryTotals.get(item.id);
      const entryCount = item.id === activeSession?.id
        ? entriesForDisplay().length
        : historyEntryCounts.get(item.id);
      const totalLabel = total == null ? "Cargando…" : `${number(total, 1)} lb`;
      const statusLabel = item.status === "closed" ? "Cerrada" : entryCount > 0 ? "Parcial · abierta" : "Abierta";
      return `<tr><td class="lot-cell"><button class="text-button" type="button" data-view-session="${escapeHtml(item.id)}">N.º ${String(item.numero || 0).padStart(4, "0")}</button>${creator ? `<small class="owner-note">${escapeHtml(creator)}</small>` : ""}</td><td>${escapeHtml(dateLabel(item.fecha))}</td><td>${escapeHtml(item.turno)}</td><td>${escapeHtml(companyName(item.companyId))}</td><td><span class="status-pill ${item.status === "closed" ? "status-approved" : "status-pending"}">${statusLabel}</span></td><td class="weight-cell">${totalLabel}</td><td>${exportButton}</td></tr>`;
    }).join("");
  }

  function renderDailyWeighingSummary() {
    const tbody = document.getElementById("dashboard-weighing-rows");
    if (!tbody) return;
    const daily = sessions.filter(isDailySession)
      .sort((a, b) => Number(a.numero || 0) - Number(b.numero || 0));
    if (!daily.length) {
      tbody.innerHTML = '<tr><td class="empty-row" colspan="7">Todavía no hay pesadas en esta jornada.</td></tr>';
      return;
    }
    tbody.innerHTML = daily.map((item) => {
      const active = item.id === activeSession?.id;
      const activeEntries = active ? entriesForDisplay() : null;
      const total = active ? activeEntries.reduce((sum, entry) => sum + Number(entry.netLb || 0), 0) : historyEntryTotals.get(item.id);
      const count = active ? activeEntries.length : historyEntryCounts.get(item.id);
      const status = item.status === "closed" ? "Cerrada" : count > 0 ? "Parcial · abierta" : "Abierta";
      const generatedAt = item.createdAt?.toDate ? item.createdAt.toDate() : item.createdAt ? new Date(item.createdAt) : null;
      const time = generatedAt && !Number.isNaN(generatedAt.getTime())
        ? new Intl.DateTimeFormat("es-EC", { hour: "2-digit", minute: "2-digit", timeZone: "America/Guayaquil" }).format(generatedAt)
        : "—";
      const creator = item.createdBy === user.uid ? "Tú" : (accessUsers.find((record) => record.id === item.createdBy)?.name || "Usuario");
      const totalLabel = total == null ? "Cargando…" : `${number(total, 1)} lb`;
      return `<tr><td class="lot-cell">N.º ${String(item.numero || 0).padStart(4, "0")}</td><td>${time}</td><td>${escapeHtml(companyName(item.companyId))}</td><td>${escapeHtml(item.turno)}</td><td>${escapeHtml(creator)}</td><td><span class="status-pill ${item.status === "closed" ? "status-approved" : "status-pending"}">${status}</span></td><td class="weight-cell">${totalLabel}</td></tr>`;
    }).join("");
  }

  function setViewMode(event) {
    if (["events", "recovery"].includes(event.detail?.view) && appAdmin) observeWeighingEvents();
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

  function consultationPeriod(date, interval) {
    if (interval === "year") return date.slice(0, 4) + "-01-01";
    if (interval === "month") return date.slice(0, 7) + "-01";
    if (interval === "week") {
      const monday = new Date(date + "T12:00:00Z");
      monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
      return monday.toISOString().slice(0, 10);
    }
    return date;
  }

  let consultationRows = [];
  let consultationSessions = [];
  let consultationRange = null;
  let report = null;
  let consultationRevision = 0;
  let exportingReport = false;
  const consultationForm = document.getElementById("consultation-form");
  const consultationFrom = document.getElementById("consultation-from");
  const consultationTo = document.getElementById("consultation-to");
  const consultationSearch = document.getElementById("consultation-person");
  const consultationSession = document.getElementById("consultation-session");
  const consultationGrouping = document.getElementById("consultation-period");
  const consultationPreset = document.getElementById("consultation-preset");
  const excelButton = document.getElementById("consultation-xlsx");
  const pdfButton = document.getElementById("consultation-pdf");
  const consultationStatus = document.getElementById("consultation-status");
  const consultationBody = document.getElementById("consultation-rows");

  const normalizeSearch = (text) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "").trim().toLocaleLowerCase("es-EC");

  function updateExportButtons() {
    excelButton.disabled = pdfButton.disabled = exportingReport || !report?.rows.length;
  }

  function invalidateConsultation() {
    consultationRevision += 1;
    consultationRange = null;
    consultationRows = [];
    report = null;
    updateExportButtons();
    consultationBody.replaceChildren();
    consultationStatus.textContent = "Pulsa Cargar consulta para ver los pesajes del rango.";
  }

  function updateConsultationSessions() {
    const previous = consultationSession.value;
    const available = new Map([...consultationSessions, ...sessions].map((item) => [item.id, item]));
    const matching = [...available.values()].filter((item) =>
      item.status !== "void" && item.fecha >= consultationFrom.value && item.fecha <= consultationTo.value
    ).sort((a, b) => b.fecha.localeCompare(a.fecha) || b.numero - a.numero);
    consultationSession.replaceChildren(new Option("Todas las pesadas", ""));
    for (const item of matching) {
      const label = `N.º ${String(item.numero).padStart(4, "0")} · ${dateLabel(item.fecha)} · ${companyName(item.companyId)} · ${item.turno}`;
      consultationSession.add(new Option(label, item.id));
    }
    if (matching.some((item) => item.id === previous)) consultationSession.value = previous;
    else if (previous) invalidateConsultation();
  }

  function selectConsultationPreset() {
    const preset = consultationPreset.value;
    if (preset === "custom") return;
    const today = dateInZone();
    consultationFrom.value = consultationPeriod(today, preset);
    consultationTo.value = today;
    consultationGrouping.value = preset;
    updateConsultationSessions();
    invalidateConsultation();
  }

  async function exportConsultation(format) {
    if (exportingReport || !report?.rows.length) return;
    const currentReport = { ...report, creator: user.email || user.displayName || user.uid, generated: formatTimestamp(new Date()) };
    exportingReport = true;
    updateExportButtons();
    try {
      const { downloadConsultation } = await import("./consultation-export.js?v=filtro-pesada-20261211");
      if (!disposed) await downloadConsultation(format, currentReport);
    } catch (error) {
      console.error("No se pudo exportar la consulta", error);
      if (!disposed) toast("No se pudo generar el archivo. Inténtalo otra vez.", true);
    } finally {
      exportingReport = false;
      if (!disposed) updateExportButtons();
    }
  }

  function renderConsultation() {
    if (!consultationRange) return;
    const search = normalizeSearch(consultationSearch.value);
    const interval = consultationGrouping.value;
    const groups = new Map();
    const profiles = new Map(employees.map((employee) => [employee.id, employee]));
    const matchingIds = new Set();
    for (const entry of consultationRows) {
      const name = fullName(entry);
      const profile = profiles.get(entry.employeeId);
      const searchable = [name, entry.apellidos, entry.nombres, entry.cedula, entry.employeeId, fullName(profile), profile?.cedula];
      if (normalizeSearch(searchable.join(" ")).includes(search)) matchingIds.add(entry.employeeId);
    }
    for (const entry of consultationRows) {
      if (!matchingIds.has(entry.employeeId)) continue;
      const name = fullName(entry);
      const period = consultationPeriod(entry.session.fecha, interval);
      const key = `${period}/${entry.session.createdBy}/${entry.employeeId}`;
      if (!groups.has(key)) groups.set(key, { period, name, cedula: entry.cedula, total: 0, entries: [] });
      const group = groups.get(key);
      group.total += Number(entry.netLb) || 0;
      group.entries.push(entry);
    }
    const rows = [...groups.values()].sort((a, b) => b.period.localeCompare(a.period) || a.name.localeCompare(b.name, "es"));
    const total = rows.reduce((sum, row) => sum + row.total, 0);
    consultationStatus.textContent = rows.length
      ? `${dateLabel(consultationRange.from)} al ${dateLabel(consultationRange.to)} · Total: ${number(total, 2)} lb netas`
      : "No hay pesajes guardados que coincidan con la consulta.";
    const periodLabel = (period) => {
      if (interval === "year") return period.slice(0, 4);
      if (interval === "month") return dateLabel(period, { month: "long", year: "numeric" });
      return interval === "week" ? `Semana del ${dateLabel(period)}` : dateLabel(period);
    };

    report = {
      ...consultationRange,
      person: consultationSearch.value.trim(),
      grouping: consultationGrouping.selectedOptions[0].textContent,
      summary: rows.map((row) => [periodLabel(row.period), row.name, String(row.cedula), row.entries.length, row.total]),
      rows: rows.flatMap((row) => row.entries.map((entry) => [
        entry.session.fecha, entry.session.numero, companyName(entry.session.companyId),
        entry.session.turno, fullName(entry), String(entry.cedula), Number(entry.netLb) || 0
      ]))
    };
    updateExportButtons();
    consultationBody.innerHTML = rows.map((row) => {
      const period = periodLabel(row.period);
      const detail = row.entries.map(({ session, netLb }) => {
        const company = companyName(session.companyId);
        return `<li>${escapeHtml(dateLabel(session.fecha))} · N.º ${escapeHtml(session.numero)} · ${escapeHtml(company)} · ${escapeHtml(session.turno)} · ${number(netLb, 2)} lb</li>`;
      }).join("");
      return `<tr><td>${escapeHtml(period)}</td><td>${escapeHtml(row.name)}</td><td>${escapeHtml(row.cedula)}</td><td>${row.entries.length}</td><td><strong>${number(row.total, 2)} lb</strong></td><td><details><summary>Ver pesajes</summary><ul>${detail}</ul></details></td></tr>`;
    }).join("");
  }

  async function loadConsultation(event) {
    event.preventDefault();
    const from = consultationFrom.value;
    const to = consultationTo.value;
    const selectedSession = consultationSession.value;
    invalidateConsultation();
    if (!from || !to || from > to) {
      consultationStatus.textContent = "Elige un rango de fechas válido.";
      return;
    }
    const button = consultationForm.querySelector("button");
    const revision = consultationRevision;
    button.disabled = true;
    consultationStatus.textContent = "Consultando pesadas…";
    try {
      const source = collection(db, "weighingSessions");
      const sessionQuery = appAdmin ? query(source, where("fecha", ">=", from), where("fecha", "<=", to))
        : query(source, where("companyId", "==", selectedCompanyId));
      const snapshot = await getDocsFromServer(sessionQuery);
      const matching = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }))
        .filter((item) => !item.removed && item.status !== "void" && item.fecha >= from && item.fecha <= to)
        .sort((a, b) => b.fecha.localeCompare(a.fecha) || b.numero - a.numero);
      if (disposed || revision !== consultationRevision) return;
      consultationSessions = matching;
      updateConsultationSessions();
      const targeted = selectedSession ? matching.filter((item) => item.id === selectedSession) : matching;
      if (selectedSession && !targeted.length) {
        consultationStatus.textContent = "La pesada seleccionada ya no está disponible en este rango.";
        return;
      }
      const results = [];
      for (let offset = 0; offset < targeted.length && !disposed && revision === consultationRevision; offset += 8) {
        const batch = await Promise.all(targeted.slice(offset, offset + 8).map(async (session) => {
          const entries = await getDocsFromServer(sessionEntriesPath(session.id));
          return entries.docs.map((entry) => ({ ...entry.data(), session })).filter((entry) => !entry.removed);
        }));
        for (const entries of batch) results.push(...entries);
      }
      if (disposed || revision !== consultationRevision) return;
      consultationRows = results;
      consultationRange = { from, to, weighing: consultationSession.selectedOptions[0].textContent };
      renderConsultation();
    } catch (error) {
      if (disposed || revision !== consultationRevision) return;
      console.error("No se pudo consultar el historial de pesadas", error);
      consultationStatus.textContent = "No se pudo consultar el historial. Revisa la conexión e inténtalo de nuevo.";
    } finally {
      if (!disposed) button.disabled = false;
    }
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
        delete payload.activo;
        batch.update(employeeRef, payload);
      } else {
        batch.set(employeeRef, { ...payload, companyId: selectedCompanyId, createdBy: user.uid, createdAt: serverTimestamp() });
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

  async function createWeighingSession() {
    const button = document.getElementById("create-session");
    button.disabled = true;
    try {
      const counterRef = doc(db, "weighingCounters", "global");
      const sessionRef = doc(collection(db, "weighingSessions"));
      const slots = await getDocsFromServer(query(collection(db, "availableWeighingNumbers"), where("claimable", "==", true)));
      const available = [...slots.docs].sort((a, b) => a.data().numero - b.data().numero)[0];
      await runTransaction(db, async (transaction) => {
        const slot = available ? await transaction.get(available.ref) : null;
        const reuse = slot?.exists() && slot.data().claimable === true;
        let nextNumber;
        if (reuse) {
          nextNumber = slot.data().numero;
          transaction.update(slot.ref, { claimable: false, claimedBySessionId: sessionRef.id });
        } else {
          const snapshot = await transaction.get(counterRef);
          nextNumber = (snapshot.exists() ? Number(snapshot.data().lastNumber) || 0 : 0) + 1;
          transaction.set(counterRef, { lastNumber: nextNumber, lastSessionId: sessionRef.id });
        }
        transaction.set(sessionRef, {
          numero: nextNumber,
          ...(reuse ? { reusedFrom: slot.id } : {}),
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
    const session = activeSession;
    if (!session || closingSession || !navigator.onLine || !entriesOnline) return;
    readOutbox();
    const canClose = () => outboxReadable && ![...pendingEntries.values()].some((item) => item.sessionId === session.id);
    if (!canClose()) return renderSessionControls();
    if (!window.confirm(`¿Cerrar la pesada N.º ${session.numero}? Si no tiene pesajes registrados, se liberará el número.`)) return;
    closingSession = true;
    renderSessionControls();
    try {
      const sessionRef = doc(db, "weighingSessions", session.id);
      const recorded = await getDocsFromServer(query(sessionEntriesPath(session.id), limit(1)));
      const discarded = await runTransaction(db, async (tx) => {
        const current = await tx.get(sessionRef);
        readOutbox();
        if (!canClose() || !current.exists() || current.data().status !== "open") throw new Error("La pesada no puede cerrarse");
        const empty = recorded.empty && !current.data().positiveEntryId;
        tx.update(sessionRef, {
          status: empty ? "void" : "closed",
          closedBy: user.uid,
          closedAt: serverTimestamp(),
          updatedAt: serverTimestamp()
        });
        if (empty) {
          tx.set(doc(db, "availableWeighingNumbers", session.id), {
            numero: session.numero, releasedBy: user.uid, claimable: true
          });
        }
        return empty;
      });
      toast(discarded ? "Pesada sin registros descartada. Número disponible." : "Pesada cerrada y guardada en el historial.");
    } catch (error) {
      console.error("No se pudo cerrar la pesada", error);
      toast("No se pudo cerrar la pesada.", true);
    } finally {
      closingSession = false;
      renderSessionControls();
    }
  }

  const card = document.getElementById("employee-card");
  const credentialDownload = document.getElementById("download-credential-pdf");
  credentialDownload.hidden = !appAdmin;
  let credential;
  on(credentialDownload, "click", async () => {
    if (!appAdmin || !credential) return;
    const current = credential;
    credentialDownload.disabled = true;
    try {
      const { downloadCredential } = await import("./consultation-export.js?v=carnet");
      if (!disposed) await downloadCredential(current);
    } catch {
      if (!disposed) toast("No se pudo descargar la credencial.", true);
    } finally {
      credentialDownload.disabled = false;
    }
  });
  const scanner = document.getElementById("employee-scanner");
  const video = document.getElementById("scan-video");
  const scanStatus = document.getElementById("scan-status");
  const scanCode = document.getElementById("scan-code");
  const qrPrefix = "fabimar:persona:";
  let scanStream;
  let scanTimer;
  let scanRevision = 0;

  function showEmployeeCard(employee) {
    const qr = globalThis.qrcode(0, "M");
    qr.addData(qrPrefix + employee.id);
    qr.make();
    document.getElementById("card-name").textContent = fullName(employee);

    document.getElementById("card-id").textContent = employee.id;
    credential = { id: employee.id, name: fullName(employee), qr };
    document.getElementById("card-qr").src = qr.createDataURL(5, 20);
    card.showModal();
  }

  function stopScanner() {
    scanRevision += 1;
    clearInterval(scanTimer);
    scanStream?.getTracks().forEach((track) => track.stop());
    scanStream = null;
    video.srcObject = null;
  }

  function useScannedCode(value) {
    const code = value.trim();
    const employee = code.startsWith(qrPrefix)
      ? weighingRoster().find((item) => item.id === code.slice(qrPrefix.length))
      : null;
    if (!activeSession || !employee) {
      scanStatus.textContent = "El QR no corresponde a una persona activa de la nómina.";
      return;
    }
    stopScanner();
    scanner.close();
    openWeighDialog(employee);
  }

  async function startScanner() {
    if (!activeSession || scanner.open) return;
    const revision = ++scanRevision;
    scanCode.value = "";
    scanStatus.textContent = "Apunta la cámara al QR del carnet.";
    scanner.showModal();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
      if (disposed || revision !== scanRevision || !scanner.open) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      scanStream = stream;
      video.srcObject = stream;
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d", { willReadFrequently: true });
      let lastCode = "";
      scanTimer = setInterval(() => {
        if (!scanner.open || !video.videoWidth || video.readyState < 2) return;
        const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        const frame = context.getImageData(0, 0, canvas.width, canvas.height);
        const code = globalThis.jsQR(frame.data, frame.width, frame.height, { inversionAttempts: "dontInvert" })?.data;
        if (code && code !== lastCode) useScannedCode(code);
        lastCode = code;
      }, 200);
    } catch {
      if (scanner.open && revision === scanRevision) scanStatus.textContent = "No se pudo abrir la cámara. Puedes usar un lector QR externo.";
    }
  }

  on(document.getElementById("scan-employee"), "click", startScanner);
  on(scanner, "close", stopScanner);
  on(document.getElementById("scan-form"), "submit", (event) => {
    if (event.submitter?.getAttribute("formmethod") === "dialog") return;
    event.preventDefault();
    useScannedCode(scanCode.value);
  });

  const draftPrefix = (sessionId) => `fabimar:borrador-pesaje:${user.uid}:${sessionId}:`;
  const draftKey = (sessionId, employeeId) => draftPrefix(sessionId) + employeeId;

  function readDraft(sessionId, employeeId) {
    try {
      return JSON.parse(localStorage.getItem(draftKey(sessionId, employeeId)));
    } catch { return null; }
  }

  function latestDraftEmployee(sessionId) {
    return weighingRoster()
      .map((employee) => ({ employee, savedAt: readDraft(sessionId, employee.id)?.savedAt || 0 }))
      .filter((item) => item.savedAt)
      .sort((a, b) => b.savedAt - a.savedAt)[0]?.employee;
  }

  const crateSelector = document.getElementById("weigh-crates");
  const cratePreferenceKey = `fabimar:gavetas:${user.uid}`;
  const selectedCrates = () => Number(crateSelector.querySelector("input:checked")?.value || 1);
  let preferredCrates = 1;
  try {
    const storedCrates = localStorage.getItem(cratePreferenceKey);
    if (["0", "1", "2"].includes(storedCrates)) preferredCrates = Number(storedCrates);
  } catch { /* Keep the preference in memory if storage is unavailable. */ }

  function saveDraft() {
    updateWeighPreview();
    if (!activeSession || !selectedEmployee || !weighDialog.open) return;
    const key = draftKey(activeSession.id, selectedEmployee.id);
    const crates = selectedCrates();
    const gross = document.getElementById("weigh-gross").value;
    try {
      if (gross) localStorage.setItem(key, JSON.stringify({ crates, gross, savedAt: Date.now() }));
      else localStorage.removeItem(key);
    } catch {
      document.getElementById("weigh-error").textContent = "El navegador no pudo conservar el borrador.";
    }
  }

  function openWeighDialog(employee) {
    if (!activeSession) return;
    selectedEmployee = employee;
    document.getElementById("weigh-employee-name").textContent = fullName(employee);
    document.getElementById("weigh-identity-name").textContent = fullName(employee);
    document.getElementById("weigh-cedula").textContent = employee.cedula;
    document.getElementById("weigh-company-shift").textContent = `${currentCompany()?.name || "Empresa"} · ${selectedShift}`;
    const draft = readDraft(activeSession.id, employee.id);
    const draftCrates = Number(draft?.crates);
    const crates = draft?.gross && [0, 1, 2].includes(draftCrates) ? draftCrates : preferredCrates;
    crateSelector.querySelector(`input[value="${crates}"]`).checked = true;
    document.getElementById("weigh-gross").value = draft?.gross ?? "";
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
    if (window.matchMedia("(pointer: fine)").matches) document.getElementById("weigh-gross").focus();
  }

  function updateWeighPreview() {
    const crates = selectedCrates();
    const gross = Number(document.getElementById("weigh-gross").value) || 0;
    const tare = crates * TARE_PER_CRATE;
    const net = Math.max(0, gross - tare);
    const cumulative = (employeeTotalsInSession().get(selectedEmployee?.id) || 0) + net;
    document.getElementById("weigh-tare").textContent = `−${number(tare, 1)} lb`;
    document.getElementById("weigh-net").textContent = `${number(net, 1)} lb`;
    document.getElementById("weigh-cumulative").textContent = `${number(cumulative, 1)} lb`;
    document.getElementById("save-weigh").disabled = !selectedEmployee || !activeSession || gross < tare || gross <= 0 || crates > 20;
  }

  function saveWeighingEntry(event) {
    event.preventDefault();
    if (!selectedEmployee || !activeSession || closingSession) return;
    const crates = selectedCrates();
    const gross = Number(document.getElementById("weigh-gross").value);
    const tare = crates * TARE_PER_CRATE;
    const net = gross - tare;
    const errorBox = document.getElementById("weigh-error");
    errorBox.textContent = "";
    if (![0, 1, 2].includes(crates) || !Number.isFinite(gross) || gross <= 0 || gross < tare || !Number.isFinite(net)) {
      errorBox.textContent = "El peso de balanza debe cubrir la tara de las gavetas.";
      return;
    }
    const button = document.getElementById("save-weigh");
    button.disabled = true;
    try {
      const id = doc(sessionEntriesPath(activeSession.id)).id;
      const data = {
        employeeId: selectedEmployee.id,
        nombres: selectedEmployee.nombres,
        apellidos: selectedEmployee.apellidos,
        cedula: selectedEmployee.cedula,
        grossLb: gross,
        crateCount: crates,
        tareLb: tare,
        netLb: net,
        createdBy: user.uid
      };
      const item = { sessionId: activeSession.id, data, savedAt: Date.now() };
      localStorage.setItem(outboxKey(id), JSON.stringify(item));
      pendingEntries.set(id, item);
      try { localStorage.removeItem(draftKey(activeSession.id, selectedEmployee.id)); } catch { /* The pesaje is already queued. */ }
      weighDialog.close();
      selectedEmployee = null;
      redrawEntries();
      toast("Pesaje guardado en este dispositivo.");
      void syncPendingEntries();
    } catch (error) {
      console.error("No se pudo guardar el pesaje", error);
      errorBox.textContent = "El navegador no pudo guardar el pesaje en este dispositivo.";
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
        if (entry.removed) return;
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
      const exportCompany = companyName(session.companyId);
      const heading = ["N.º pesada", "Empresa", "Fecha", "Turno", "Nombres", "Apellidos", "Cédula", "N.º pesajes", "Gavetas", "Peso balanza lb", "Tara lb", "Libras netas"];
      const rows = [...totals.values()].sort((a, b) => (a.apellidos + a.nombres).localeCompare(b.apellidos + b.nombres, "es"))
        .map((item) => [session.numero, exportCompany, session.fecha, session.turno, item.nombres, item.apellidos, item.cedula, item.count, item.crates, item.gross.toFixed(1), item.tare.toFixed(1), item.net.toFixed(1)]);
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

  on(document.getElementById("employee-search"), "input", renderEmployeeTable);
  on(document.getElementById("new-employee"), "click", () => showEmployeeDialog());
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
    if (!employee) return;
    if (button.dataset.employeeAction === "card") return showEmployeeCard(employee);
    if (button.dataset.employeeAction === "edit" && (appAdmin || employee.createdBy === user.uid)) {
      showEmployeeDialog(employee);
      return;
    }
    if (!appAdmin && employee.createdBy !== user.uid) return;
    if (["toggle", "remove"].includes(button.dataset.employeeAction)) {
      const remove = button.dataset.employeeAction === "remove";
      if (remove && !appAdmin) return;
      const next = !remove && employee.activo === false;
      if (remove && !window.confirm(`¿Quitar a ${fullName(employee)} de la nómina? Se conservará su historial.`)) return;
      try {
        const changes = { activo: next, updatedAt: serverTimestamp() };
        if (remove) changes.retirado = true;
        await updateDoc(doc(db, "employees", employee.id), changes);
        toast(remove ? "Persona retirada de la nómina." : next ? "Persona reactivada." : "Persona suspendida.");
      } catch (error) { console.error("No se pudo actualizar el perfil", error); toast("No se pudo cambiar el estado de la persona.", true); }
    }
  });
  on(document.getElementById("create-session"), "click", createWeighingSession);
  on(document.getElementById("close-session"), "click", closeWeighingSession);
  on(document.getElementById("weigh-employee-search"), "input", renderAssignedEmployees);
  on(document.getElementById("weigh-employee-rows"), "click", (event) => {
    const button = event.target.closest("[data-weigh-employee]");
    const employee = weighingRoster().find((item) => item.id === button?.dataset.weighEmployee);
    if (employee) openWeighDialog(employee);
  });
  on(crateSelector, "change", () => {
    preferredCrates = selectedCrates();
    try { localStorage.setItem(cratePreferenceKey, String(preferredCrates)); } catch { /* Keep using the in-memory preference. */ }
    saveDraft();
  });
  on(document.getElementById("weigh-gross"), "input", saveDraft);
  on(document.getElementById("close-weigh-dialog"), "click", () => { weighDialog.close(); selectedEmployee = null; });
  on(document.getElementById("cancel-weigh"), "click", () => { weighDialog.close(); selectedEmployee = null; });
  on(document.getElementById("weigh-form"), "submit", saveWeighingEntry);
  on(weighDialog, "click", (event) => { if (event.target === weighDialog) { weighDialog.close(); selectedEmployee = null; } });
  const auditDialog = document.getElementById("audit-weighing-dialog");
  const auditCrates = document.getElementById("audit-crates");
  const auditGross = document.getElementById("audit-gross");
  const auditReason = document.getElementById("audit-reason");
  const auditError = document.getElementById("audit-weighing-error");
  let auditTarget;
  let stopWeighingEvents;
  let stopArchivedAccounts;
  let archivedAccounts = [];
  let archiveEvents;

  function renderRecoveryArchive() {
    const status = document.getElementById("recovery-archive-status");
    const body = document.getElementById("recovery-archive-rows");
    const fields = (pairs) => "<dl>" + pairs.filter(([, value]) => value != null && value !== "")
      .map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`).join("") + "</dl>";
    const row = (type, name, time, reason, details) => `<tr><td>${escapeHtml(type)}</td><td>${escapeHtml(name)}</td><td>${escapeHtml(formatTimestamp(time))}</td><td>${escapeHtml(reason || "—")}</td><td><details><summary>Ver datos</summary>${details}</details></td></tr>`;
    const notesForEntry = (entry) => [["Persona", fullName(entry)], ["ID del perfil", entry.employeeId], ["Cédula", entry.cedula],
      ["Gavetas", entry.crateCount], ["Peso bruto", entry.grossLb + " lb"], ["Tara", entry.tareLb + " lb"],
      ["Libras netas", entry.netLb + " lb"], ["Fecha de registro", formatTimestamp(entry.createdAt)]];
    const records = [];
    for (const event of archiveEvents || []) {
      if (!["remove-entry", "remove-session"].includes(event.action)) continue;
      const before = event.before;
      const sessionNumber = sessionNumbers.get(event.sessionId) ?? before.numero ?? event.sessionId;
      const detail = event.entryId ? fields(notesForEntry(before)) : fields([
        ["ID", event.sessionId], ["Empresa", companyName(before.companyId)], ["Fecha", dateLabel(before.fecha)], ["Turno", before.turno],
        ["Estado anterior", before.status === "open" ? "Abierta" : "Cerrada"], ["Responsable", before.createdBy]
      ]) + `<button type="button" class="text-button" data-archive-session="${escapeHtml(event.sessionId)}">Ver pesajes conservados</button><div></div>`;
      records.push({ time: event.createdAt, html: row(event.entryId ? "Pesaje" : "Pesada", "N.º " + sessionNumber, event.createdAt, event.reason, detail) });
    }
    for (const employee of employees.filter((item) => item.retirado)) {
      records.push({ time: employee.updatedAt, html: row("Nómina", fullName(employee), employee.updatedAt, "", fields([
        ["ID", employee.id], ["Empresa", companyName(employee.companyId)], ["Cédula", employee.cedula], ["Teléfono", employee.telefono],
        ["Dirección", employee.direccion], ["Nacionalidad", employee.nacionalidad], ["Edad", employee.edad], ["Sexo", employee.sexo]
      ])) });
    }
    for (const account of archivedAccounts) {
      const time = account.reviewedAt || account.updatedAt;
      records.push({ time, html: row("Cuenta", account.name || account.email, time, "", fields([
        ["ID", account.id], ["Correo", account.email], ["Rol", account.role], ["Estado", "Dada de baja"]
      ])) });
    }
    body.innerHTML = records.sort((a, b) => millis(b.time) - millis(a.time)).map((item) => item.html).join("");
    status.textContent = records.length ? "" : archiveEvents ? "Todavía no hay registros retirados." : "Cargando registros…";
  }

  on(document.getElementById("recovery-archive-rows"), "click", async (event) => {
    const button = event.target.closest("[data-archive-session]");
    if (!appAdmin || !button) return;
    button.disabled = true;
    const result = button.nextElementSibling;
    result.textContent = "Cargando pesajes…";
    try {
      const snapshot = await getDocs(sessionEntriesPath(button.dataset.archiveSession));
      result.innerHTML = snapshot.docs.map((item) => {
        const entry = item.data();
        return `<p>${escapeHtml(fullName(entry))} · ${escapeHtml(entry.cedula)} · ${number(entry.crateCount)} gavetas · ${number(entry.grossLb, 2)} lb brutas · ${number(entry.tareLb, 2)} lb de tara · ${number(entry.netLb, 2)} lb netas${entry.removed ? " · Eliminado" : ""}</p>`;
      }).join("") || "La pesada no tenía pesajes.";
    } catch {
      result.textContent = "No se pudieron cargar los pesajes.";
      button.disabled = false;
    }
  });

  function detailEntryActions(entry) {
    const id = escapeHtml(entry.id);
    return `<td><div class="row-actions"><button class="row-action" type="button" data-audit-entry="${id}" data-audit-action="edit-entry">Editar</button><button class="row-action" type="button" data-audit-entry="${id}" data-audit-action="remove-entry">Eliminar</button></div></td>`;
  }

  function startAudit(action, entryId = "") {
    if (!appAdmin) return;
    const session = sessions.find((item) => item.id === detailId);
    if (!session) return;
    const entry = entryId && (detailEntries || []).find((item) => item.id === entryId);
    if (entryId && !entry) {
      toast("Espera a que se sincronice el pesaje.", true);
      return;
    }
    const editing = action === "edit-entry";
    auditTarget = { action, entryId, sessionId: session.id, expectedEventId: (entry || session).auditEventId };
    document.getElementById("audit-weighing-title").textContent = editing ? "Editar pesaje" : entryId ? "Eliminar pesaje" : "Eliminar pesada";
    document.getElementById("audit-weighing-context").textContent = `Pesada N.º ${session.numero}${entry ? " · " + fullName(entry) : ""}`;
    for (const input of [auditCrates, auditGross]) {
      input.labels[0].hidden = !editing;
      input.disabled = !editing;
      input.required = editing;
    }
    auditCrates.value = entry?.crateCount ?? "";
    auditGross.value = entry?.grossLb ?? "";
    auditReason.value = "";
    auditError.textContent = "";
    auditDialog.showModal();
  }

  on(document.getElementById("weighing-detail-rows"), "click", (event) => {
    const button = event.target.closest("[data-audit-entry]");
    if (button) startAudit(button.dataset.auditAction, button.dataset.auditEntry);
  });
  on(document.getElementById("remove-whole-weighing"), "click", () => startAudit("remove-session"));
  on(document.getElementById("audit-weighing-form"), "submit", async (event) => {
    event.preventDefault();
    if (!appAdmin || !auditTarget) return;
    const reason = auditReason.value.trim();
    if (!reason) { auditError.textContent = "Indica el motivo del cambio."; return; }
    const { sessionId, entryId, action, expectedEventId } = auditTarget;
    const target = entryId ? doc(sessionEntriesPath(sessionId), entryId) : doc(db, "weighingSessions", sessionId);
    const eventRef = doc(collection(db, "weighingEvents"));
    const crates = auditCrates.valueAsNumber;
    const gross = auditGross.valueAsNumber;
    const tare = crates * TARE_PER_CRATE;
    const net = gross - tare;
    if (action === "edit-entry" && (!Number.isInteger(crates) || crates < 0 || crates > 20 || !Number.isFinite(gross) || gross <= 0 || gross < tare)) {
      auditError.textContent = "Revisa las gavetas y el peso bruto.";
      return;
    }
    const button = event.submitter;
    button.disabled = true;
    auditError.textContent = "";
    try {
      await runTransaction(db, async (transaction) => {
        const snapshot = await transaction.get(target);
        const before = snapshot.data();
        if (!before || before.removed || before.status === "void" || before.auditEventId !== expectedEventId) {
          throw new Error("La pesada cambió. Vuelve a abrir el detalle.");
        }
        if (action === "edit-entry" && before.netLb === 0 && net > 0) {
          const parent = (await transaction.get(doc(db, "weighingSessions", sessionId))).data();
          if (parent?.status === "open" && !parent.positiveEntryId) {
            throw new Error("Cierra la pesada antes de corregir este pesaje de cero libras.");
          }
        }
        const changes = action === "edit-entry"
          ? { crateCount: crates, grossLb: gross, tareLb: tare, netLb: net }
          : { removed: true };
        const update = { ...changes, auditEventId: eventRef.id };
        transaction.update(target, update);
        transaction.set(eventRef, {
          sessionId, entryId, action, reason, actorUid: user.uid, actorEmail: user.email,
          createdAt: serverTimestamp(), before, after: { ...before, ...update }
        });
      });
      if (auditDialog.open) auditDialog.close();
      if (action === "remove-session" && detailDialog.open) detailDialog.close();
      invalidateConsultation();
      toast("Cambio guardado en Eventos.");
    } catch (error) {
      auditError.textContent = error.code ? "No se pudo guardar el cambio. Comprueba la conexión y los permisos." : error.message;
    } finally { button.disabled = false; }
  });

  function observeWeighingEvents() {
    if (stopWeighingEvents) return;
    const status = document.getElementById("weighing-events-status");
    const rows = document.getElementById("weighing-events-rows");
    status.textContent = "Cargando eventos…";
    renderRecoveryArchive();
    stopArchivedAccounts = onSnapshot(query(collection(db, "userAccess"), where("status", "==", "deleted")), (snapshot) => {
      archivedAccounts = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
      renderRecoveryArchive();
    }, (error) => console.warn("No se pudieron consultar las cuentas dadas de baja", error.code));
    rows.replaceChildren();
    const labels = { "edit-entry": "Edición de pesaje", "remove-entry": "Eliminación de pesaje", "remove-session": "Eliminación de pesada" };
    const summary = (value, entry) => value.removed ? "Eliminado" : entry
      ? `${number(value.crateCount)} gavetas · ${number(value.grossLb, 2)} lb brutas · ${number(value.netLb, 2)} lb netas`
      : value.status === "open" ? "Abierta" : "Cerrada";
    stopWeighingEvents = onSnapshot(query(collection(db, "weighingEvents"), orderBy("createdAt", "desc")), (snapshot) => {
      archiveEvents = snapshot.docs.map((item) => item.data());
      renderRecoveryArchive();
      status.textContent = snapshot.empty ? "Todavía no hay cambios registrados." : "";
      rows.innerHTML = snapshot.docs.map((item) => {
        const change = item.data();
        const sessionNumber = sessionNumbers.get(change.sessionId) ?? change.before.numero ?? change.sessionId;
        const target = "N.º " + sessionNumber + (change.entryId ? " · " + fullName(change.before) : "");
        return `<tr><td>${escapeHtml(formatTimestamp(change.createdAt))}</td><td>${escapeHtml(target)}</td><td>${escapeHtml(labels[change.action])}</td><td>${escapeHtml(change.actorEmail)}</td><td>${escapeHtml(summary(change.before, change.entryId))}</td><td>${escapeHtml(summary(change.after, change.entryId))}</td><td>${escapeHtml(change.reason)}</td></tr>`;
      }).join("");
    }, () => { status.textContent = "No se pudo cargar el historial de cambios."; });
  }

  const detailDialog = document.getElementById("weighing-detail-dialog");
  let detailId;
  let detailEntries;
  let stopDetail;

  function renderWeighingDetail() {
    const session = sessions.find((item) => item.id === detailId);
    if (!session || session.status === "void") {
      detailDialog.close();
      return;
    }
    const ownActive = session.id === activeSession?.id;
    const entries = ownActive && (entriesOnline || activeEntries.length || entriesForDisplay().length)
      ? entriesForDisplay() : detailEntries;
    document.getElementById("weighing-detail-title").textContent = "Pesada N.º " + String(session.numero).padStart(4, "0");
    document.getElementById("weighing-detail-context").textContent = [
      dateLabel(session.fecha), companyName(session.companyId), session.turno,
      session.status === "closed" ? "Cerrada" : "Abierta"
    ].join(" · ");
    document.getElementById("continue-weighing").hidden = !canResume(session);
    document.getElementById("remove-whole-weighing").hidden = !appAdmin;
    document.getElementById("weighing-detail-actions").hidden = !appAdmin;
    document.getElementById("weighing-detail-rows").innerHTML = entries?.map((entry) =>
      `<tr><td>${escapeHtml(fullName(entry))}</td><td>${escapeHtml(entry.cedula)}</td><td>${number(entry.crateCount)}</td><td>${number(entry.grossLb, 2)} lb</td><td>${number(entry.tareLb, 2)} lb</td><td>${number(entry.netLb, 2)} lb</td>${appAdmin ? detailEntryActions(entry) : ""}</tr>`
    ).join("") || "";
    document.getElementById("weighing-detail-total").textContent = entries
      ? entries.length ? "Total neto: " + number(entries.reduce((sum, entry) => sum + Number(entry.netLb || 0), 0), 2) + " lb"
        : "Todavía no hay pesajes registrados."
      : detailEntries === null ? "No se pudo cargar el detalle." : "Cargando pesajes…";
  }

  function openWeighingDetail(id) {
    stopDetail?.();
    detailId = id;
    detailEntries = undefined;
    detailDialog.showModal();
    renderWeighingDetail();
    stopDetail = onSnapshot(sessionEntriesPath(id), (snapshot) => {
      if (!detailDialog.open || detailId !== id) return;
      detailEntries = snapshot.docs.map((item) => ({ id: item.id, ...item.data() })).filter((item) => !item.removed).sort((a, b) => millis(a.createdAt) - millis(b.createdAt));
      renderWeighingDetail();
    }, () => {
      if (!detailDialog.open || detailId !== id) return;
      detailEntries = null;
      renderWeighingDetail();
    });
  }

  on(document.getElementById("open-active-detail"), "click", () => {
    if (activeSession) openWeighingDetail(activeSession.id);
  });
  on(detailDialog, "close", () => {
    stopDetail?.();
    stopDetail = null;
    detailId = null;
  });
  on(document.getElementById("continue-weighing"), "click", () => {
    const session = sessions.find((item) => item.id === detailId);
    if (!canResume(session)) return;
    resumedSessionId = session.id;
    detailDialog.close();
    refreshSessionContext();
    const draft = latestDraftEmployee(session.id);
    if (draft) openWeighDialog(draft);
    else document.getElementById("weigh-employee-search").focus();
  });
  on(document.getElementById("session-history-rows"), "click", (event) => {
    const detail = event.target.closest("[data-view-session]");
    if (detail) return openWeighingDetail(detail.dataset.viewSession);
    const button = event.target.closest("[data-export-session]");
    const session = sessions.find((item) => item.id === button?.dataset.exportSession);
    if (session) exportSession(session);
  });
  on(document, "fabimar:view", setViewMode);
  consultationPreset.value = "day";
  consultationSearch.value = "";
  consultationSession.replaceChildren(new Option("Todas las pesadas", ""));
  selectConsultationPreset();
  consultationForm.querySelector("button").disabled = false;
  on(consultationForm, "submit", loadConsultation);
  on(consultationSearch, "input", renderConsultation);
  on(consultationGrouping, "change", renderConsultation);
  on(consultationPreset, "change", selectConsultationPreset);
  on(consultationSession, "change", invalidateConsultation);
  for (const dateInput of [consultationFrom, consultationTo]) {
    on(dateInput, "input", () => {
      consultationPreset.value = "custom";
      updateConsultationSessions();
      invalidateConsultation();
    });
  }
  on(excelButton, "click", () => exportConsultation("xlsx"));
  on(pdfButton, "click", () => exportConsultation("pdf"));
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

  document.getElementById("current-shift").textContent = selectedShift;
  document.getElementById("current-work-date").textContent = dateLabel(workDate);
  const dailySessionFilter = document.getElementById("daily-session-filter");
  const payments = mountPayments({
    db, user, workDate, admin: appAdmin, on, getSessions: () => paymentSessions,
    getEmployees: () => employees, getEntries: (id) => historyDetails.get(id),
    dateLabel, escapeHtml, toast
  });
  on(dailySessionFilter, "change", renderSessionHistory);
  on(historyDate, "change", () => {
    dailySessionFilter.value = "";
    observeHistoryEntries();
    renderSessionHistory();
  });
  document.getElementById("current-company-name").textContent = company.name;
  updateContextLabels();
  document.getElementById("admin-nav").hidden = !rootAdmin;
  observeEmployees();
  observeSessions();
  observeAdminCollections();
  readOutbox();
  const syncTimer = setInterval(() => { void syncPendingEntries(); }, 8000);
  on(window, "online", () => {
    redrawEntries();
    void syncPendingEntries();
  });
  on(window, "offline", redrawEntries);
  on(window, "storage", (event) => {
    if (event.key === null || event.key.startsWith(outboxPrefix)) {
      readOutbox();
      redrawEntries();
    }
  });
  void syncPendingEntries();
  renderEmployeeTable();
  renderSessionHistory();

  return () => {
    disposed = true;
    stopSharedRoster?.();
    payments.stop();
    stopWeighingEvents?.();
    stopArchivedAccounts?.();
    if (auditDialog.open) auditDialog.close();
    stopDetail?.();
    if (detailDialog.open) detailDialog.close();
    stopScanner();
    if (scanner.open) scanner.close();
    if (card.open) card.close();
    clearInterval(syncTimer);
    if (activeEntriesUnsubscribe) activeEntriesUnsubscribe();
    for (const unsubscribe of historyEntryUnsubscribers.values()) unsubscribe();
    historyEntryUnsubscribers.clear();
    unsubscribers.forEach((unsubscribe) => unsubscribe());
    handlers.forEach(([element, eventName, callback]) => element.removeEventListener(eventName, callback));
    [employeeDialog, weighDialog, resetDialog].forEach((dialog) => { if (dialog?.open) dialog.close(); });
  };
}

