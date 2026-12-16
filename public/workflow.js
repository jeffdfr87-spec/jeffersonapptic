import { mountPayments } from "./weighing-payments.js?v=fabimarapp-20261216a";
import { firestoreRetryDelay } from "./firestore-retry.js?v=fabimarapp-20261216a";
import { getAuth, sendPasswordResetEmail } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import {
  addDoc,
  collection,
  doc,
  documentId,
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

const TARE_PER_CRATE = 5;
const DEFAULT_COMPANY_ID = "zhonglian";
const DEFAULT_PHOTO = "/assets/fabimar-logo.webp";
const MAX_PHOTO_DATA_URL = 650_000;

export function mountWorkflow({ db, user, company, companies, workContext, isAdmin, isRootAdmin, showToast, dateInZone, dateLabel, number, escapeHtml }) {
  const auth = getAuth();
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
  let sessionRangeUnsubscribe = null;
  let sessionTodayUnsubscribe = null;
  let refreshSessionRange = null;
  let rangeSessionStatus = "";
  let todaySessionStatus = "";
  let todayQueryActive = false;
  let historicalRatesStatus = "";
  let entriesOnline = false;
  let entryReadError = false;
  let closingSession = false;
  let syncingEntries = false;
  let syncFailure = null;
  const syncBackoffKey = `fabimar:sync-backoff:${user.uid}`;
  let syncBackoff = { nextAt: 0, delayMs: 8000 };
  try {
    const savedBackoff = JSON.parse(localStorage.getItem(syncBackoffKey) || "null");
    if (savedBackoff && Number.isFinite(savedBackoff.nextAt) && Number.isFinite(savedBackoff.delayMs)) {
      syncBackoff = {
        nextAt: Math.max(0, savedBackoff.nextAt),
        delayMs: Math.min(Math.max(savedBackoff.delayMs, 8000), 26 * 60 * 60 * 1000)
      };
    }
  } catch (error) {
    console.warn("No se pudo recuperar la pausa de sincronización", error);
  }
  let disposed = false;
  function listenWithRetry(reference, handleSnapshot, handleError, options) {
    let unsubscribe = null;
    let retryTimer = null;
    let stopped = false;
    let retryDelayMs = 0;
    function subscribe() {
      if (stopped || disposed) return;
      const onNext = (snapshot) => {
        if (!snapshot.metadata?.fromCache) retryDelayMs = 0;
        handleSnapshot(snapshot);
      };
      const onError = (error) => {
        unsubscribe = null;
        handleError?.(error);
        const delay = firestoreRetryDelay(error, retryDelayMs);
        if (error?.code === "resource-exhausted") retryDelayMs = 0;
        else if (delay) retryDelayMs = delay;
        if (delay) retryTimer = setTimeout(subscribe, delay);
      };
      unsubscribe = onSnapshot(reference, { includeMetadataChanges: true, ...options }, onNext, onError);
    }
    subscribe();
    return () => {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      unsubscribe?.();
    };
  }
  const outboxPrefix = `fabimar:pesadas:${user.uid}:`;
  const outboxKey = (id) => outboxPrefix + id;
  const pendingEntries = new Map();
  let outboxReadable = true;
  let invalidOutboxCount = 0;

  function readOutbox() {
    try {
      const saved = new Map();
      let invalid = 0;
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith(outboxPrefix)) continue;
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        try {
          const item = JSON.parse(raw);
          if (item && typeof item === "object" && typeof item.sessionId === "string"
            && item.data && typeof item.data === "object") saved.set(key.slice(outboxPrefix.length), item);
          else invalid++;
        } catch { invalid++; }
      }
      pendingEntries.clear();
      saved.forEach((item, id) => pendingEntries.set(id, item));
      invalidOutboxCount = invalid;
      outboxReadable = true;
    } catch {
      outboxReadable = false;
    }
  }

  function pendingEntryData(item) {
    const data = item?.data;
    const gross = Number(data?.grossLb);
    const crates = Number(data?.crateCount);
    if (!item?.sessionId || !data?.employeeId || !Number.isFinite(gross)
      || gross < -5000 || gross > 5000 || !Number.isInteger(crates)
      || crates < 0 || crates > 2) {
      throw new Error("El pesaje guardado en este dispositivo tiene datos incompletos.");
    }
    const tare = crates * TARE_PER_CRATE;
    return { ...data, grossLb: gross, crateCount: crates, tareLb: tare, netLb: gross - tare };
  }

  function syncFailureMessage(error) {
    if (error?.message === "Pesada cerrada") return "La pesada ya está cerrada en Firestore. El pesaje local se conserva para revisión.";
    if (error?.code === "permission-denied") return "Firestore rechazó un pesaje. Revisa la nómina y los permisos; el dato sigue guardado aquí.";
    if (error?.code === "resource-exhausted") return "Firestore agotó su cuota de hoy. Los pesajes siguen guardados aquí y se reintentarán más tarde.";
    if (error?.code === "unauthenticated") return "La sesión de usuario venció. Vuelve a iniciar sesión para sincronizar.";
    if (error?.code === "unavailable" || error?.code === "deadline-exceeded") return "Firestore no responde. Se reintentará automáticamente.";
    return error?.message || "No se pudo sincronizar. El pesaje se conserva en este dispositivo.";
  }

  function redrawEntries() {
    renderEntryRows();
    renderSessionControls();
    renderSessionHistory();
    renderDailyWeighingSummary();
  }

  async function syncPendingEntries() {
    try {
      const savedBackoff = JSON.parse(localStorage.getItem(syncBackoffKey) || "null");
      if (savedBackoff && Number.isFinite(savedBackoff.nextAt) && Number.isFinite(savedBackoff.delayMs)
        && savedBackoff.nextAt > syncBackoff.nextAt) {
        syncBackoff = {
          nextAt: savedBackoff.nextAt,
        delayMs: Math.min(Math.max(savedBackoff.delayMs, 8000), 26 * 60 * 60 * 1000)
        };
      }
    } catch { /* The current tab can still use its in-memory retry delay. */ }
    if (disposed || syncingEntries || !navigator.onLine || Date.now() < syncBackoff.nextAt) return;
    readOutbox();
    if (!pendingEntries.size) return;
    syncingEntries = true;
    redrawEntries();
    try {
      for (const [id, item] of [...pendingEntries]) {
        if (disposed) break;
        try {
          const data = pendingEntryData(item);
          if (data.netLb !== item.data.netLb || data.tareLb !== item.data.tareLb) {
            item.data = data;
            localStorage.setItem(outboxKey(id), JSON.stringify(item));
          }
          const sessionRef = doc(db, "weighingSessions", item.sessionId);
          const entryRef = doc(sessionEntriesPath(item.sessionId), id);
          await runTransaction(db, async (tx) => {
            const [entry, session] = await Promise.all([tx.get(entryRef), tx.get(sessionRef)]);
            if (entry.exists()) return;
            if (!session.exists() || session.data().status !== "open") throw new Error("Pesada cerrada");
            if (session.data().createdBy !== user.uid) throw new Error("Esta pesada pertenece a otro usuario.");
            tx.set(entryRef, { ...data, createdAt: serverTimestamp() });
            if (data.netLb > 0 && !session.data().positiveEntryId) {
              tx.update(sessionRef, { positiveEntryId: id, updatedAt: serverTimestamp() });
            }
          });
          if (activeSession?.id === item.sessionId && !activeEntries.some((entry) => entry.id === id)) {
            activeEntries.push({ id, ...data, createdAt: new Date(item.savedAt) });
          }
          localStorage.removeItem(outboxKey(id));
          pendingEntries.delete(id);
          syncBackoff = { nextAt: 0, delayMs: 8000 };
          try { localStorage.removeItem(syncBackoffKey); } catch { /* Keep the successful sync even if cleanup fails. */ }
          if (syncFailure?.sessionId === item.sessionId
            && ![...pendingEntries.values()].some((pending) => pending.sessionId === item.sessionId)) syncFailure = null;
        } catch (error) {
          syncFailure = { sessionId: item.sessionId, message: syncFailureMessage(error) };
          console.error("Pesaje pendiente de sincronizar", id, error);
          if (error?.code === "resource-exhausted") {
            syncBackoff.delayMs = firestoreRetryDelay(error, syncBackoff.delayMs);
          } else if (error?.code === "permission-denied") {
            syncBackoff.delayMs = 60000;
          } else {
            syncBackoff.delayMs = Math.min(Math.max(syncBackoff.delayMs * 2, 16000), 300000);
          }
          syncBackoff.nextAt = Date.now() + syncBackoff.delayMs;
          try { localStorage.setItem(syncBackoffKey, JSON.stringify(syncBackoff)); }
          catch (storageError) { console.warn("No se pudo guardar la pausa de sincronización", storageError); }
          break;
        }
      }
    } finally {
      syncingEntries = false;
      if (!disposed) redrawEntries();
    }
  }
  let accessUsers = [];
  let resetRequests = [];
  const companyRequestsCacheKey = `fabimar:solicitudes-empresa:${user.uid}`;
  let companyRequests = [];
  let companyRequestsLoadMessage = "";
  try {
    const cached = JSON.parse(localStorage.getItem(companyRequestsCacheKey) || "[]");
    if (Array.isArray(cached)) companyRequests = cached.slice(0, 250);
  } catch (error) {
    console.warn("No se pudo recuperar la lista guardada de solicitudes de empresas", error);
  }
  let activeSession = null;
  let resumedSessionId = null;
  let selectedEmployee = null;
  let employeeEditId = null;
  const selectedCompanyId = company.id;
  const { shift: selectedShift, date: workDate } = workContext;
  let employeePhoto = { dataUrl: "", loaded: false, changed: false, removed: false, hadPhoto: false, currentVersionId: "", pointerCreatedAt: null };
  let toast = showToast;

  const on = (element, eventName, callback) => {
    if (!element) return;
    element.addEventListener(eventName, callback);
    handlers.push([element, eventName, callback]);
  };

  const employeeDialog = document.getElementById("employee-dialog");
  const employeeForm = document.getElementById("employee-form");
  const weighDialog = document.getElementById("weigh-dialog");

  const currentCompany = () => company;
  const fullName = (employee) => [employee?.nombres, employee?.apellidos].filter(Boolean).join(" ").trim();
  let rosterStatus = "";
  const weighingRoster = () => employees.filter((item) => item.activo === true && !item.retirado);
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
    const publishEmployees = (items) => {
      employees = [...new Map(items.map((item) => [item.id, item])).values()]
        .sort((a, b) => fullName(a).localeCompare(fullName(b), "es"));
      document.getElementById("nomina-count").textContent = employees.filter((item) => item.activo !== false && item.retirado !== true).length;
      renderEmployeeTable();
      renderAssignedEmployees();
      if (stopWeighingEvents) renderRecoveryArchive();
    };
    const rosterErrors = new Map();
    const updateRosterStatus = (loading = false) => {
      rosterStatus = [...new Set(rosterErrors.values())].join(" ") || (loading ? "Cargando nómina…" : "");
    };
    const handleError = (error, source = "admin") => {
      console.error("No se pudo cargar NOMINA", error);
      const message = error?.code === "resource-exhausted"
        ? "La cuota diaria de lecturas de Firestore se agotó. Se conserva la nómina guardada y se reintentará automáticamente."
        : error?.code === "permission-denied"
          ? "Esta cuenta no tiene permiso para consultar la nómina."
          : "No se pudo actualizar la nómina. Se conserva la información guardada en este dispositivo.";
      rosterErrors.set(source, message);
      updateRosterStatus(!appAdmin);
      renderEmployeeTable();
      renderAssignedEmployees();
      toast(message, true);
    };
    if (appAdmin) {
      unsubscribers.push(listenWithRetry(reference, (snapshot) => {
        if (!snapshot.metadata.fromCache) rosterErrors.delete("admin");
        updateRosterStatus();
        publishEmployees(snapshot.docs.map((item) => ({ id: item.id, ...item.data() })));
      }, (error) => handleError(error, "admin")));
      return;
    }

    rosterStatus = "Cargando nómina…";
    let activeRoster = [];
    let ownedProfiles = [];
    let activeLoaded = false;
    let ownedLoaded = false;
    const publishRoster = () => {
      updateRosterStatus(!activeLoaded || !ownedLoaded);
      publishEmployees([...activeRoster, ...ownedProfiles]);
    };
    unsubscribers.push(listenWithRetry(query(reference, where("activo", "==", true)), (snapshot) => {
      activeLoaded = true;
      if (!snapshot.metadata.fromCache) rosterErrors.delete("active");
      activeRoster = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
      publishRoster();
    }, (error) => handleError(error, "active")));
    unsubscribers.push(listenWithRetry(query(reference, where("createdBy", "==", user.uid)), (snapshot) => {
      ownedLoaded = true;
      if (!snapshot.metadata.fromCache) rosterErrors.delete("owned");
      ownedProfiles = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
      publishRoster();
    }, (error) => handleError(error, "owned")));
  }

  function observeSessions() {
    const reference = collection(db, "weighingSessions");
    let rangeSessions = [];
    let todaySessions = [];
    const publishSessions = () => {
      const merged = new Map([...todaySessions, ...rangeSessions].map((item) => [item.id, item]));
      paymentSessions = [...merged.values()];
      if (appAdmin) paymentSessions.forEach((item) => sessionNumbers.set(item.id, item.numero));
      sessions = paymentSessions.filter((item) => !item.removed)
        .sort((a, b) => Number(b.numero || 0) - Number(a.numero || 0));
      updateConsultationSessions();
      refreshSessionContext();
      observeHistoryEntries();
      renderSessionHistory();
      renderDailyWeighingSummary();
    };
    const handleError = (error, channel = "range") => {
      console.error("No se pudo cargar el historial de pesadas", error);
      const message = error?.code === "resource-exhausted"
        ? "Firestore agotó la cuota diaria de lecturas. Se mostrarán los datos guardados y se volverán a consultar automáticamente."
        : error?.code === "permission-denied"
          ? "Esta cuenta no tiene permiso para consultar las pesadas."
          : "No se pudo actualizar el historial de pesadas. Se conservan los datos guardados.";
      if (channel === "today") todaySessionStatus = message;
      else rangeSessionStatus = message;
      publishSessions();
      toast(message, true);
    };
    let stopped = false;
    const subscribeRange = () => {
      if (stopped) return;
      sessionRangeUnsubscribe?.();
      sessionRangeUnsubscribe = null;
      rangeSessions = [];
      const from = appAdmin ? selectedHistoryFrom() : workDate;
      const to = appAdmin ? selectedHistoryTo() : workDate;
      if (from && to && from <= to) {
        rangeSessionStatus = "Cargando pesadas del período…";
        const constraints = appAdmin
          ? [where("fecha", ">=", from), where("fecha", "<=", to)]
          : [where("companyId", "==", selectedCompanyId), where("fecha", "==", workDate)];
        sessionRangeUnsubscribe = listenWithRetry(query(reference, ...constraints), (snapshot) => {
          rangeSessionStatus = snapshot.metadata.fromCache
            ? "Mostrando pesadas guardadas en este dispositivo; comprobando Firestore."
            : "";
          rangeSessions = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
          publishSessions();
        }, (error) => handleError(error, "range"));
      }
      const includesToday = from && to && from <= workDate && workDate <= to;
      if (appAdmin && !includesToday) {
        todayQueryActive = true;
        if (!sessionTodayUnsubscribe) {
          todaySessionStatus = "Cargando pesadas de hoy…";
          sessionTodayUnsubscribe = listenWithRetry(query(reference, where("fecha", "==", workDate)), (snapshot) => {
            todaySessionStatus = snapshot.metadata.fromCache
              ? "Mostrando pesadas de hoy guardadas en este dispositivo; comprobando Firestore."
              : "";
            todaySessions = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
            publishSessions();
          }, (error) => handleError(error, "today"));
        }
      } else {
        todayQueryActive = false;
        sessionTodayUnsubscribe?.();
        sessionTodayUnsubscribe = null;
        todaySessions = [];
        todaySessionStatus = "";
      }
      publishSessions();
    };
    refreshSessionRange = subscribeRange;
    subscribeRange();
    subscribeHistoricalRatesForRange();
    unsubscribers.push(() => {
      stopped = true;
      sessionRangeUnsubscribe?.();
      sessionTodayUnsubscribe?.();
      sessionRangeUnsubscribe = null;
      sessionTodayUnsubscribe = null;
      if (refreshSessionRange === subscribeRange) refreshSessionRange = null;
      stopHistoricalRatesListener();
    });
  }

  function observeAdminCollections() {
    if (!rootAdmin) return;
    const readErrorMessage = (error, subject) => error?.code === "resource-exhausted"
      ? `Firestore agotó la cuota diaria de lecturas. Los datos guardados de ${subject} se conservarán mientras se restablece el servicio.`
      : error?.code === "permission-denied"
        ? `La cuenta no tiene permiso para consultar ${subject}.`
        : `No se pudieron actualizar ${subject}. Se conservan los datos guardados en este dispositivo.`;
    let accessErrorShown = false;
    unsubscribers.push(listenWithRetry(query(collection(db, "userAccess"), orderBy("createdAt", "desc")), (snapshot) => {
      if (!snapshot.metadata.fromCache) accessErrorShown = false;
      accessUsers = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
      renderUserAccess();
    }, (error) => {
      console.error("No se pudo cargar la administración de usuarios", error);
      if (!accessErrorShown) toast(readErrorMessage(error, "las solicitudes de acceso"), true);
      accessErrorShown = true;
    }));
    let resetRequestsErrorShown = false;
    unsubscribers.push(listenWithRetry(query(collection(db, "passwordResetRequests"), orderBy("requestedAt", "desc")), (snapshot) => {
      if (!snapshot.metadata.fromCache) resetRequestsErrorShown = false;
      resetRequests = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
      renderPasswordResets();
    }, (error) => {
      console.error("No se pudieron cargar las solicitudes de recuperación", error);
      if (!resetRequestsErrorShown) toast(readErrorMessage(error, "las solicitudes de recuperación"), true);
      resetRequestsErrorShown = true;
    }));
    let companyRequestsErrorShown = false;
    unsubscribers.push(listenWithRetry(query(collection(db, "companyRequests"), orderBy("requestedAt", "desc")), (snapshot) => {
      companyRequests = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
      if (!snapshot.metadata.fromCache) {
        companyRequestsLoadMessage = "";
        companyRequestsErrorShown = false;
        try {
          localStorage.setItem(companyRequestsCacheKey, JSON.stringify(companyRequests.map((item) => ({
            ...item,
            requestedAt: item.requestedAt?.toMillis ? item.requestedAt.toMillis() : item.requestedAt
          }))));
        } catch (error) {
          console.warn("No se pudo guardar la lista de solicitudes de empresas", error);
        }
      }
      renderCompanyRequests();
      renderUserAccess();
    }, (error) => {
      console.error("No se pudieron cargar las solicitudes de empresas", error);
      companyRequestsLoadMessage = error?.code === "resource-exhausted"
        ? "Firestore agotó la cuota diaria de lecturas. Las solicitudes guardadas siguen visibles y se actualizarán automáticamente."
        : error?.code === "permission-denied"
          ? "La cuenta no tiene permiso para consultar las solicitudes de empresas."
          : "No se pudieron actualizar las solicitudes de empresas. Se muestran los datos guardados en este dispositivo.";
      renderCompanyRequests();
      renderUserAccess();
      if (!companyRequestsErrorShown) toast(companyRequestsLoadMessage, true);
      companyRequestsErrorShown = true;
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
    activeEntriesUnsubscribe = listenWithRetry(sessionEntriesPath(session.id), (snapshot) => {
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
      if (error?.code === "resource-exhausted") {
        toast("Firestore agotó la cuota diaria de lecturas. El detalle se volverá a consultar automáticamente.", true);
      }
    }, { includeMetadataChanges: true });
  }

  const canResume = (item) => item?.status === "open" && item.createdBy === user.uid && item.companyId === selectedCompanyId;
  const historyFrom = document.getElementById("weighing-history-from");
  const historyTo = document.getElementById("weighing-history-to");
  const historicalRates = new Map();
  let historicalRatesUnsubscribe = null;
  let exportingHistoryPdf = false;
  historyFrom.value = workDate;
  historyTo.value = workDate;
  document.getElementById("weighing-history-range").hidden = !appAdmin;
  const selectedHistoryFrom = () => appAdmin && historyFrom.value ? historyFrom.value : workDate;
  const selectedHistoryTo = () => appAdmin && historyTo.value ? historyTo.value : workDate;
  const isListedSession = (item) => {
    const from = selectedHistoryFrom();
    const to = selectedHistoryTo();
    if (from > to) return false;
    if (from === workDate && to === workDate) return isDailySession(item) || canResume(item);
    return item.status !== "void"
      && item.fecha >= from
      && item.fecha <= to
      && (appAdmin || item.companyId === selectedCompanyId);
  };

  function stopHistoricalRatesListener() {
    historicalRatesUnsubscribe?.();
    historicalRatesUnsubscribe = null;
  }

  function subscribeHistoricalRatesForRange() {
    stopHistoricalRatesListener();
    historicalRates.clear();
    historicalRatesStatus = "";
    if (!appAdmin) return;
    const from = selectedHistoryFrom();
    const to = selectedHistoryTo();
    if (!from || !to || from > to) {
      renderSessionHistory();
      return;
    }
    historicalRatesStatus = "Cargando tarifas del período…";
    const rateRange = query(collection(db, "weighingRates"),
      where(documentId(), ">=", from), where(documentId(), "<=", to));
    historicalRatesUnsubscribe = listenWithRetry(rateRange, (snapshot) => {
      historicalRatesStatus = snapshot.metadata.fromCache
        ? "Mostrando tarifas guardadas en este dispositivo; comprobando Firestore."
        : "";
      historicalRates.clear();
      snapshot.docs.forEach((item) => historicalRates.set(item.id, item.data()?.cents ?? null));
      renderSessionHistory();
    }, (error) => {
      console.error("No se pudieron actualizar las tarifas del período", error);
      historicalRatesStatus = error?.code === "resource-exhausted"
        ? "La cuota diaria de Firestore se agotó. Las tarifas guardadas se conservarán y se volverán a consultar automáticamente."
        : error?.code === "permission-denied"
          ? "Esta cuenta no tiene permiso para consultar las tarifas."
          : "No se pudieron actualizar las tarifas. Se reintentará automáticamente.";
      renderSessionHistory();
      toast(historicalRatesStatus, true);
    });
  }

  function refreshSessionContext() {
    const resumed = sessions.find((item) => item.id === resumedSessionId && canResume(item));
    const ownOpen = resumed || sessions.find((item) => item.companyId === selectedCompanyId && item.fecha === workDate && item.turno === selectedShift && item.status === "open" && item.createdBy === user.uid) || null;
    const changed = activeSession?.id !== ownOpen?.id;
    activeSession = ownOpen;
    if (changed) {
      document.getElementById("weigh-employee-search").value = "";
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
      const unsubscribe = listenWithRetry(sessionEntriesPath(session.id), (snapshot) => {
        const entries = snapshot.docs.map((item) => item.data()).filter((item) => !item.removed);
        if (!snapshot.metadata.fromCache) historyDetails.set(session.id, entries);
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
      }, { includeMetadataChanges: true });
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
    closeButton.disabled = !online || pending > 0 || !outboxReadable || invalidOutboxCount > 0 || closingSession;
    document.getElementById("weighing-sync").textContent = !outboxReadable
      ? "El navegador no pudo leer los pesajes locales."
      : invalidOutboxCount ? "Hay un pesaje local dañado. No cierres la pesada; solicita revisión de este dispositivo."
      : pending
        ? `${pending} pesaje(s) guardados en este dispositivo. ${syncFailure?.sessionId === activeSession?.id ? syncFailure.message : syncingEntries ? "Sincronizando…" : "Pendientes de sincronizar."}`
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
      const message = rosterStatus || (employees.some((item) => !item.retirado) ? "No se encontraron personas." : "Agrega la primera persona.");
      tbody.innerHTML = `<tr><td class="empty-row" colspan="6">${escapeHtml(message)}</td></tr>`;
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
        return `<tr><td class="employee-name-cell">${escapeHtml(item.nombres)}<button type="button" class="row-action owner-note" data-employee-action="card" data-id="${escapeHtml(item.id)}">ID: ${escapeHtml(item.id)}</button></td><td class="employee-name-cell">${escapeHtml(item.apellidos)}<small class="owner-note">${escapeHtml(company.name)}</small>${adminOwner}</td><td class="employee-cedula-cell">${escapeHtml(item.cedula)}</td><td>${item.edad == null ? "—" : escapeHtml(item.edad)}</td><td><span class="status-pill ${item.activo === false ? "status-muted" : "status-approved"}">${item.activo === false ? "Suspendido" : "Activo"}</span></td><td>${actions}</td></tr>`;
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
    const entryCounts = new Map();
    const savedEntries = entriesForDisplay();
    savedEntries.forEach((entry) => entryCounts.set(entry.employeeId, (entryCounts.get(entry.employeeId) || 0) + 1));
    const sessionTotal = activeSession ? savedEntries.reduce((sum, entry) => sum + (Number(entry.netLb) || 0), 0) : 0;
    document.getElementById("weighing-total").textContent = `Total de la pesada: ${number(sessionTotal, 1)} lb`;
    const visible = list.filter((item) => `${item.nombres} ${item.apellidos} ${item.cedula}`.toLocaleLowerCase("es-EC").includes(search));
    document.getElementById("assigned-count").textContent = `${list.length} ${list.length === 1 ? "persona" : "personas"}`;
    if (!visible.length) {
      tbody.innerHTML = `<tr><td class="empty-row" colspan="5">${rosterStatus || (list.length ? "No se encontraron personas." : "No hay personas activas en la nómina.")}</td></tr>`;
      return;
    }
    tbody.innerHTML = visible.map((item) => {
      const deleteButton = appAdmin && (entryCounts.get(item.id) || 0) > 0
        ? `<button class="button button-danger button-small delete-weigh-action" type="button" data-delete-employee-weighings="${escapeHtml(item.id)}" aria-label="Eliminar los pesajes de ${escapeHtml(fullName(item))}" title="Eliminar los pesajes de esta persona"><svg class="delete-weigh-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M5 7l1 13h12l1-13M9 7V4h6v3"/></svg><span>Eliminar</span></button>`
        : "";
      return `<tr><td class="employee-name-cell">${escapeHtml(item.nombres)}</td><td class="employee-name-cell">${escapeHtml(item.apellidos)}</td><td class="employee-cedula-cell">${escapeHtml(item.cedula)}</td><td class="cumulative-cell">${number(totals.get(item.id) || 0, 1)} lb</td><td><div class="weighing-row-actions"><button class="button button-primary button-small" data-weigh-employee="${escapeHtml(item.id)}" ${!activeSession ? "disabled" : ""}>Pesar</button>${deleteButton}</div></td></tr>`;
    }).join("");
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
    const from = selectedHistoryFrom();
    const to = selectedHistoryTo();
    const currentWorkDate = from === workDate && to === workDate;
    document.getElementById("weighing-history-kicker").textContent = currentWorkDate ? "JORNADA ACTUAL" : "PERÍODO SELECCIONADO";
    document.getElementById("weighing-history-title").textContent = currentWorkDate
      ? "Pesadas del día"
      : from === to ? `Pesadas del ${dateLabel(from)}` : `Pesadas del ${dateLabel(from)} al ${dateLabel(to)}`;
    const historyStatus = document.getElementById("weighing-history-filter-error");
    historyStatus.textContent = from > to ? "La fecha Hasta debe ser igual o posterior a Desde."
      : rangeSessionStatus || historicalRatesStatus;
    historyStatus.hidden = !historyStatus.textContent;
    document.querySelectorAll("#view-weighings .admin-payment-column").forEach((cell) => { cell.hidden = !appAdmin; });
    document.getElementById("daily-rate-button").hidden = !appAdmin || from > to;
    document.getElementById("daily-pay-xlsx").hidden = !appAdmin || !currentWorkDate;
    const reportButton = document.getElementById("session-history-pdf");
    reportButton.disabled = exportingHistoryPdf || !visible.length || from > to;
    payments.render();
    if (detailDialog.open) renderWeighingDetail();
    document.getElementById("session-count").textContent = `${visible.length} ${visible.length === 1 ? "sesión" : "sesiones"}`;
    if (!visible.length) {
      tbody.innerHTML = `<tr><td class="empty-row" colspan="${appAdmin ? 9 : 7}">${escapeHtml(rangeSessionStatus || "Todavía no hay pesadas para esta jornada.")}</td></tr>`;
      return;
    }
    tbody.innerHTML = visible.map((item) => {

      const creator = item.createdBy !== user.uid ? (accessUsers.find((record) => record.id === item.createdBy)?.email || "Otro usuario") : (item.createdBy === user.uid ? "Tú" : "");
      const total = item.id === activeSession?.id
        ? entriesForDisplay().reduce((sum, entry) => sum + Number(entry.netLb || 0), 0)
        : historyEntryTotals.get(item.id);
      const entryCount = item.id === activeSession?.id
        ? entriesForDisplay().length
        : historyEntryCounts.get(item.id);
      const totalLabel = total == null ? "Cargando…" : `${number(total, 1)} lb`;
      const statusLabel = item.status === "closed" ? "Cerrada" : entryCount > 0 ? "Parcial · abierta" : "Abierta";
      const rate = item.fecha === workDate ? payments.getRate() : historicalRates.get(item.fecha);
      const money = (cents) => cents == null ? "Sin definir" : "$ " + new Intl.NumberFormat("es-EC", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(cents / 100);
      const paymentCells = appAdmin ? `<td>${escapeHtml(money(rate))}${rate != null ? "/lb" : ""}</td><td>${total == null ? "Cargando…" : escapeHtml(money(rate == null ? null : Math.round(total * rate)))}</td>` : "";
      const startTime = item.createdAt ? new Intl.DateTimeFormat("es-EC", { timeZone: "America/Guayaquil", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(item.createdAt.toDate ? item.createdAt.toDate() : new Date(item.createdAt)) : "—";
      const sessionActions = `<div class="row-actions"><button class="button button-small session-pdf-button" data-session-pdf="${escapeHtml(item.id)}" type="button">PDF</button>${item.status === "closed" ? `<button class="text-button" data-export-session="${escapeHtml(item.id)}" type="button">Exportar CSV ↧</button>` : ""}</div>`;
      return `<tr><td class="lot-cell"><button class="text-button" type="button" data-view-session="${escapeHtml(item.id)}">N.º ${String(item.numero || 0).padStart(4, "0")} · ${escapeHtml(startTime)}</button>${creator ? `<small class="owner-note">${escapeHtml(creator)}</small>` : ""}</td><td>${escapeHtml(dateLabel(item.fecha))}</td><td>${escapeHtml(item.turno)}</td><td>${escapeHtml(companyName(item.companyId))}</td><td><span class="status-pill ${item.status === "closed" ? "status-approved" : "status-pending"}">${statusLabel}</span></td><td class="weight-cell">${totalLabel}</td>${paymentCells.replaceAll("<td>", '<td class="admin-payment-column">')}<td>${sessionActions}</td></tr>`;
    }).join("");
  }

  function renderDailyWeighingSummary() {
    const tbody = document.getElementById("dashboard-weighing-rows");
    if (!tbody) return;
    const daily = sessions.filter(isDailySession)
      .sort((a, b) => Number(a.numero || 0) - Number(b.numero || 0));
    if (!daily.length) {
      const status = (appAdmin && todayQueryActive ? todaySessionStatus : rangeSessionStatus) || "Todavía no hay pesadas en esta jornada.";
      tbody.innerHTML = `<tr><td class="empty-row" colspan="7">${escapeHtml(status)}</td></tr>`;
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
    if (event.detail?.view === "events" && appAdmin) observeWeighingEvents();
    if (event.detail?.view === "recovery" && rootAdmin) observeWeighingEvents();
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
      const constraints = [where("fecha", ">=", from), where("fecha", "<=", to)];
      if (!appAdmin) constraints.push(where("companyId", "==", selectedCompanyId));
      const sessionQuery = query(source, ...constraints);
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
      consultationStatus.textContent = error?.code === "resource-exhausted"
        ? "Firestore agotó la cuota diaria de lecturas. La consulta volverá a funcionar cuando se restablezca."
        : error?.code === "permission-denied"
          ? "Esta cuenta no tiene permiso para consultar este historial."
          : "No se pudo consultar el historial. Revisa la conexión e inténtalo de nuevo.";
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
    const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "America/Guayaquil", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date());
    const [hour, minute] = clock.split(":").map(Number);
    const minutes = hour * 60 + minute;
    const validStart = selectedShift === "Día" ? minutes >= 420 && minutes < 1140 : minutes >= 1140 || minutes < 420;
    if (!validStart) { toast("Este turno no puede iniciar una nueva pesada a esta hora. Selecciona el turno que corresponde.", true); return; }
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
    const canClose = () => outboxReadable && invalidOutboxCount === 0
      && ![...pendingEntries.values()].some((item) => item.sessionId === session.id);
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
  let scanPurpose = "weighing";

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
    if (scanPurpose === "payment") {
      const employeeId = code.startsWith(qrPrefix) ? code.slice(qrPrefix.length).trim() : code;
      if (!employeeId) {
        scanStatus.textContent = "El QR no contiene un ID válido.";
        return;
      }
      stopScanner();
      scanner.close();
      document.dispatchEvent(new CustomEvent("fabimar:payment-person-scan", { detail: { employeeId } }));
      return;
    }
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

  async function startScanner(purpose = "weighing") {
    if ((purpose !== "payment" && !activeSession) || scanner.open) return;
    scanPurpose = purpose;
    const revision = ++scanRevision;
    scanCode.value = "";
    document.getElementById("scanner-title").textContent = purpose === "payment" ? "Escanear QR para consultar pagos" : "Escanear carnet";
    document.querySelector("#scan-form button[type='submit']:not([formmethod])").textContent = purpose === "payment" ? "Consultar persona" : "Abrir pesaje";
    scanStatus.textContent = purpose === "payment"
      ? "Apunta la cámara al QR de la persona para consultar solo sus datos."
      : "Apunta la cámara al QR del carnet.";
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

  on(document.getElementById("scan-employee"), "click", () => startScanner());
  const paymentScanButton = document.getElementById("pay-search-scan");
  paymentScanButton.hidden = !appAdmin;
  on(paymentScanButton, "click", () => startScanner("payment"));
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
    renderWeighReadingHistory();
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

  function renderWeighReadingHistory() {
    const history = document.getElementById("weigh-reading-history");
    const readings = selectedEmployee ? entriesForDisplay().filter((entry) => entry.employeeId === selectedEmployee.id) : [];
    history.hidden = !readings.length;
    history.innerHTML = readings.map((entry) => `<span class="weigh-reading">${number(entry.grossLb, 1)} lb <small>(−${number(entry.tareLb, 1)} lb)</small></span>`).join("");
  }

  function updateWeighPreview() {
    const crates = selectedCrates();
    const grossInput = document.getElementById("weigh-gross").value.trim();
    const hasGross = grossInput !== "";
    const gross = hasGross ? Number(grossInput) : 0;
    const tare = crates * TARE_PER_CRATE;
    const previous = employeeTotalsInSession().get(selectedEmployee?.id) || 0;
    const net = hasGross && Number.isFinite(gross) ? gross - tare : 0;
    document.getElementById("weigh-tare").textContent = `−${number(tare, 1)} lb`;
    document.getElementById("weigh-net").textContent = `${number(net, 1)} lb`;
    document.getElementById("weigh-cumulative").textContent = `${number(previous, 1)} lb`;
    const invalid = !selectedEmployee || !activeSession || !hasGross || !Number.isFinite(gross) || Math.abs(gross) > 5000 || crates > 2;
    const hasSavedWeight = selectedEmployee && entriesForDisplay().some((entry) => entry.employeeId === selectedEmployee.id);
    document.getElementById("save-weigh").disabled = invalid && !(hasSavedWeight && !hasGross && activeSession);
    document.getElementById("add-weigh-entry").disabled = invalid;
  }

  function saveWeighingEntry(event) {
    event.preventDefault();
    if (!selectedEmployee || !activeSession || closingSession) return;
    const keepOpen = event.submitter?.id === "add-weigh-entry";
    const grossInput = document.getElementById("weigh-gross").value.trim();
    if (!keepOpen && !grossInput && entriesForDisplay().some((entry) => entry.employeeId === selectedEmployee.id)) {
      weighDialog.close();
      selectedEmployee = null;
      return;
    }
    if (!grossInput) return;
    const crates = selectedCrates();
    const gross = Number(grossInput);
    const tare = crates * TARE_PER_CRATE;
    const net = gross - tare;
    const errorBox = document.getElementById("weigh-error");
    errorBox.textContent = "";
    if (![0, 1, 2].includes(crates) || !Number.isFinite(gross) || Math.abs(gross) > 5000 || !Number.isFinite(net)) {
      errorBox.textContent = "Revisa el peso de balanza (de −5000 a 5000 lb) y las gavetas.";
      return;
    }
    const buttons = [document.getElementById("save-weigh"), document.getElementById("add-weigh-entry")];
    buttons.forEach((button) => { button.disabled = true; });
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
      if (keepOpen) {
        document.getElementById("weigh-gross").value = "";
        document.getElementById("weigh-error").textContent = "";
        renderWeighReadingHistory();
        updateWeighPreview();
      } else {
        weighDialog.close();
        selectedEmployee = null;
      }
      redrawEntries();
      toast(keepOpen ? "Peso agregado. Puedes continuar con esta persona." : "Pesaje guardado en este dispositivo.");
      void syncPendingEntries();
    } catch (error) {
      console.error("No se pudo guardar el pesaje", error);
      errorBox.textContent = "El navegador no pudo guardar el pesaje en este dispositivo.";
      buttons.forEach((item) => { item.disabled = false; });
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

  async function getSessionEntriesForPdf(session) {
    if (session.id === activeSession?.id) return entriesForDisplay();
    if (historyDetails.has(session.id)) return historyDetails.get(session.id);
    const snapshot = await getDocsFromServer(query(sessionEntriesPath(session.id), orderBy("createdAt", "asc")));
    const entries = snapshot.docs.map((item) => ({ id: item.id, ...item.data() })).filter((item) => !item.removed);
    historyDetails.set(session.id, entries);
    return entries;
  }

  async function exportSessionHistoryPdf(selectedSessions, button = null, oneSessionOnly = false) {
    if (!selectedSessions.length) return;
    const from = oneSessionOnly ? selectedSessions[0].fecha : selectedHistoryFrom();
    const to = oneSessionOnly ? selectedSessions[0].fecha : selectedHistoryTo();
    if (button) button.disabled = true;
    else {
      exportingHistoryPdf = true;
      renderSessionHistory();
    }
    try {
      const entries = await Promise.all(selectedSessions.map((session) => getSessionEntriesForPdf(session)));
      const entriesBySession = new Map(selectedSessions.map((session, index) => [session.id, entries[index]]));
      const { downloadWeighingSessionsPdf } = await import("./consultation-export.js?v=pesadas-pdf-20261213");
      await downloadWeighingSessionsPdf({
        from,
        to,
        sessions: selectedSessions.map((session) => ({ ...session, companyName: companyName(session.companyId) })),
        entriesBySession,
        creator: user.email || user.uid,
        dateLabel
      });
    } catch (error) {
      console.error("No se pudo generar el PDF de las pesadas", error);
      toast("No se pudo generar el PDF. Comprueba la conexión e inténtalo de nuevo.", true);
    } finally {
      if (button) button.disabled = false;
      else {
        exportingHistoryPdf = false;
        renderSessionHistory();
      }
    }
  }

  function renderUserAccess() {
    if (!rootAdmin) return;
    const filter = document.getElementById("user-status-filter").value;
    const visible = accessUsers.filter((item) => filter === "all" || item.status === filter);
    const pending = accessUsers.filter((item) => item.status === "pending").length
      + companyRequests.filter((item) => item.status === "pending").length;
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
      if (!rootSelf) buttons.push(`<button class="button button-small button-danger" data-user-action="permanent-delete" data-id="${escapeHtml(item.id)}">Eliminar</button>`);
      const roleAction = rootSelf ? "Principal" : item.status === "approved" ? `<button class="text-button role-action" data-user-action="role" data-id="${escapeHtml(item.id)}">${item.role === "admin" ? "Retirar admin" : "Hacer admin"}</button>` : "—";
      return `<tr><td>${escapeHtml(item.name || "Usuario")}</td><td class="employee-cedula-cell">${escapeHtml(item.email)}</td><td>${escapeHtml(formatTimestamp(item.createdAt))}</td><td>${rootSelf ? "Propietario" : roleAction}</td><td><span class="status-pill status-${escapeHtml(item.status || "pending")}">${statusText(item.status)}</span>${item.mustChangePassword ? '<small class="owner-note">Cambio de clave pendiente</small>' : ""}</td><td><div class="admin-action-stack">${buttons.join("")}</div></td></tr>`;
    }).join("");
  }

  function renderCompanyRequests() {
    if (!rootAdmin) return;
    const pending = companyRequests.filter((item) => item.status === "pending").length;
    document.getElementById("company-request-count").textContent = `${pending} ${pending === 1 ? "pendiente" : "pendientes"}${companyRequestsLoadMessage ? " · sin actualizar" : ""}`;
    const tbody = document.getElementById("company-request-rows");
    if (!companyRequests.length) {
      tbody.innerHTML = companyRequestsLoadMessage
        ? `<tr><td class="empty-row" colspan="6">${escapeHtml(companyRequestsLoadMessage)}</td></tr>`
        : '<tr><td class="empty-row" colspan="6">No hay solicitudes de nuevas empresas.</td></tr>';
      return;
    }
    tbody.innerHTML = companyRequests.map((item) => {
      const status = item.status === "approved" ? "Aprobada" : item.status === "rejected" ? "Rechazada" : "Pendiente";
      const actions = item.status === "pending"
        ? `<div class="admin-action-stack"><button class="button button-small button-primary" data-company-request-action="approve" data-id="${escapeHtml(item.id)}" type="button" ${companyRequestsLoadMessage ? "disabled" : ""}>Aprobar</button><button class="button button-small button-secondary" data-company-request-action="reject" data-id="${escapeHtml(item.id)}" type="button" ${companyRequestsLoadMessage ? "disabled" : ""}>Rechazar</button></div>`
        : '<span class="readonly-label">Revisada</span>';
      return `<tr><td>${escapeHtml(item.name || "Empresa")}</td><td>${escapeHtml(accessUsers.find((userItem) => userItem.id === item.requestedBy)?.name || "Usuario")}</td><td class="employee-cedula-cell">${escapeHtml(item.requestedByEmail || "—")}</td><td>${escapeHtml(formatTimestamp(item.requestedAt))}</td><td><span class="status-pill status-${escapeHtml(item.status || "pending")}">${status}</span></td><td>${actions}</td></tr>`;
    }).join("");
  }

  async function handleCompanyRequestAction(button) {
    if (!rootAdmin) return;
    const request = companyRequests.find((item) => item.id === button.dataset.id);
    const action = button.dataset.companyRequestAction;
    if (!request || request.status !== "pending" || !["approve", "reject"].includes(action)) return;
    const approving = action === "approve";
    const prompt = approving
      ? `¿Autorizar la empresa “${request.name}” solicitada por ${request.requestedByEmail}?`
      : `¿Rechazar la solicitud para “${request.name}”?`;
    if (!confirm(prompt)) return;
    button.disabled = true;
    try {
      const requestRef = doc(db, "companyRequests", request.id);
      await runTransaction(db, async (tx) => {
        const requestSnapshot = await tx.get(requestRef);
        if (!requestSnapshot.exists() || requestSnapshot.data().status !== "pending") {
          throw new Error("company-request-already-reviewed");
        }
        const requestData = requestSnapshot.data();
        if (!approving) {
          tx.update(requestRef, {
            status: "rejected", reviewedBy: user.uid, reviewedAt: serverTimestamp()
          });
          return;
        }
        const quotaRef = doc(db, "companyLimits", "registration");
        const quotaSnapshot = await tx.get(quotaRef);
        if (!quotaSnapshot.exists()) throw new Error("company-quota-not-ready");
        const quota = quotaSnapshot.data();
        const companyRef = doc(collection(db, "companies"));
        tx.set(companyRef, {
          name: requestData.name,
          createdBy: requestData.requestedBy,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
          approvedRequestId: request.id
        });
        tx.update(quotaRef, {
          count: quota.count + 1,
          lastCompanyId: companyRef.id,
          updatedBy: user.uid,
          updatedAt: serverTimestamp()
        });
        tx.update(requestRef, {
          status: "approved", companyId: companyRef.id,
          reviewedBy: user.uid, reviewedAt: serverTimestamp()
        });
      });
      toast(approving ? `Empresa “${request.name}” autorizada.` : `Solicitud de “${request.name}” rechazada.`);
    } catch (error) {
      console.error("No se pudo revisar la solicitud de empresa", error);
      toast("No se pudo revisar la solicitud. Actualiza la página e inténtalo otra vez.", true);
      button.disabled = false;
    }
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
        action = `<button class="button button-small button-primary" data-reset-action="issue" data-id="${escapeHtml(item.id)}" type="button">Enviar enlace</button>`;
      }
      const status = item.status === "pending" ? "Pendiente" : item.status === "issued" ? "Enlace enviado" : "Rechazada";
      return `<tr><td class="employee-cedula-cell">${escapeHtml(item.email || item.id)}</td><td>${escapeHtml(formatTimestamp(item.requestedAt))}</td><td><span class="status-pill status-${escapeHtml(item.status || "pending")}">${status}</span></td><td>${action}</td></tr>`;
    }).join("");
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
        await updateDoc(doc(db, "userAccess", item.id), {
          status: "deleted", reviewedAt: serverTimestamp(), reviewedBy: user.uid, updatedAt: serverTimestamp()
        });
        toast("Cuenta dada de baja. Ya no puede acceder a la app y sus registros se conservaron.");
      } catch (error) {
        console.error("No se pudo dar de baja la cuenta", error);
        toast("No se pudo dar de baja la cuenta.", true);
      } finally {
        button.disabled = false;
      }
      return;
    }
    if (action === "permanent-delete") {
      if (!window.confirm(`¿Eliminar a ${item.email} de la app? La cuenta perderá el acceso y desaparecerá de esta lista. Los registros de producción se conservarán. Esta acción no se puede deshacer desde la app.`)) return;
      button.disabled = true;
      try {
        const accessRef = doc(db, "userAccess", item.id);
        await updateDoc(accessRef, {
          status: "deleted", reviewedAt: serverTimestamp(), reviewedBy: user.uid, updatedAt: serverTimestamp()
        });
        const batch = writeBatch(db);
        batch.set(doc(db, "deletedUserIds", item.id), {
          uid: item.id, email: item.email, deletedBy: user.uid, deletedAt: serverTimestamp()
        });
        batch.delete(accessRef);
        await batch.commit();
        toast("Usuario eliminado de la app.");
      } catch (error) {
        console.error("No se pudo eliminar el usuario", error);
        toast("No se pudo eliminar el usuario. Inténtalo de nuevo.", true);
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
    const access = accessUsers.find((item) => item.id === request.uid);
    if (!access || access.status !== "approved" || access.email?.toLowerCase() !== request.email?.toLowerCase()) {
      toast("La cuenta de esta solicitud no está aprobada.", true);
      return;
    }
    if (!window.confirm(`¿Enviar un enlace para restablecer la contraseña a ${request.email}?`)) return;
    button.disabled = true;
    try {
      await sendPasswordResetEmail(auth, request.email);
      await updateDoc(doc(db, "passwordResetRequests", request.id), {
        status: "issued", reviewedBy: user.uid, reviewedAt: serverTimestamp(), updatedAt: serverTimestamp()
      });
      request.status = "issued";
      renderPasswordResets();
      toast("Enlace de restablecimiento enviado.");
    } catch (error) {
      console.error("No se pudo enviar el enlace de restablecimiento", error);
      toast(error?.code === "auth/user-not-found"
        ? "No se encontró una cuenta de autenticación para ese correo."
        : "No se pudo enviar el enlace de restablecimiento.", true);
    } finally {
      button.disabled = false;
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
    const deleteButton = event.target.closest("[data-delete-employee-weighings]");
    if (deleteButton) {
      startAudit("remove-employee-entries", "", deleteButton.dataset.deleteEmployeeWeighings);
      return;
    }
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
  on(document.getElementById("add-weigh-entry"), "click", (event) => saveWeighingEntry({ preventDefault: () => event.preventDefault(), submitter: event.currentTarget }));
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
  let employeeEntriesRemovalInProgress = false;
  let stopWeighingEvents;
  let stopArchivedAccounts;
  let archivedAccounts = [];
  let archiveEvents;

  const recoveryDateFrom = document.getElementById("recovery-date-from");
  const recoveryDateTo = document.getElementById("recovery-date-to");
  const recoveryClear = document.getElementById("clear-recovery");
  const defaultRecoveryDate = dateInZone();
  let appliedRecoveryFrom = defaultRecoveryDate;
  let appliedRecoveryTo = defaultRecoveryDate;
  recoveryDateFrom.value = defaultRecoveryDate;
  recoveryDateTo.value = defaultRecoveryDate;
  const recoveryDay = (value) => {
    const time = millis(value);
    if (!time) return "";
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Guayaquil", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(time));
    const field = (type) => parts.find((part) => part.type === type)?.value || "";
    return `${field("year")}-${field("month")}-${field("day")}`;
  };
  const withinRecoveryDates = (time) => {
    const day = recoveryDay(time);
    return day && (!appliedRecoveryFrom || day >= appliedRecoveryFrom) && (!appliedRecoveryTo || day <= appliedRecoveryTo);
  };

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
    const filtered = records.filter((item) => withinRecoveryDates(item.time));
    body.innerHTML = filtered.sort((a, b) => millis(b.time) - millis(a.time)).map((item) => item.html).join("");
    status.textContent = filtered.length ? `${filtered.length} registros en el período seleccionado.` : archiveEvents ? "No hay registros retirados en el período seleccionado." : "Cargando registros…";
  }

  on(document.getElementById("apply-recovery-filter"), "click", () => {
    const from = recoveryDateFrom.value;
    const to = recoveryDateTo.value;
    if (from && to && from > to) { toast("La fecha Desde no puede ser posterior a Hasta.", true); return; }
    appliedRecoveryFrom = from;
    appliedRecoveryTo = to;
    renderRecoveryArchive();
  });
  on(recoveryClear, "click", async () => {
    if (!rootAdmin) return;
    const from = recoveryDateFrom.value;
    const to = recoveryDateTo.value;
    if (!from || !to || from > to) { toast("Selecciona un rango válido: Desde y Hasta.", true); return; }
    if (from !== appliedRecoveryFrom || to !== appliedRecoveryTo) { toast("Presiona Aplicar antes de limpiar este rango.", true); return; }
    const selected = [
      ...(archiveEvents || []).filter((item) => ["remove-entry", "remove-session"].includes(item.action) && withinRecoveryDates(item.createdAt)).map((item) => doc(db, "weighingEvents", item.id)),
      ...employees.filter((item) => item.retirado && withinRecoveryDates(item.updatedAt)).map((item) => doc(db, "employees", item.id)),
      ...(rootAdmin ? archivedAccounts.filter((item) => withinRecoveryDates(item.reviewedAt || item.updatedAt)).map((item) => doc(db, "userAccess", item.id)) : [])
    ];
    if (!selected.length) { toast("No hay registros para limpiar en esas fechas."); return; }
    if (!window.confirm(`Se eliminarán definitivamente ${selected.length} registros de Recuperación entre ${from} y ${to}. Esta acción no se puede deshacer. ¿Continuar?`)) return;
    recoveryClear.disabled = true;
    try {
      for (let index = 0; index < selected.length; index += 400) {
        const batch = writeBatch(db);
        selected.slice(index, index + 400).forEach((ref) => batch.delete(ref));
        await batch.commit();
      }
      toast(`${selected.length} registros eliminados de Recuperación.`);
    } catch (error) { console.error("No se pudo limpiar Recuperación", error); toast("No se pudo limpiar Recuperación.", true); }
    finally { recoveryClear.disabled = false; }
  });

  on(document.getElementById("recovery-archive-rows"), "click", async (event) => {
    const button = event.target.closest("[data-archive-session]");
    if (!rootAdmin || !button) return;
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

  function startAudit(action, entryId = "", employeeId = "") {
    if (!appAdmin) return;
    if (employeeEntriesRemovalInProgress) {
      toast("Espera a que termine la eliminación en curso.", true);
      return;
    }
    const session = sessions.find((item) => item.id === detailId);
    const targetSession = action === "remove-employee-entries" ? activeSession : session;
    if (!targetSession) return;
    if (action === "remove-employee-entries" && targetSession.status !== "open") {
      toast("Para quitar las libras desde esta tabla, la pesada debe estar abierta. Usa el detalle para pesadas cerradas.", true);
      return;
    }
    const entry = entryId && (detailEntries || []).find((item) => item.id === entryId);
    if (entryId && !entry) {
      toast("Espera a que se sincronice el pesaje.", true);
      return;
    }
    const editing = action === "edit-entry";
    const groupEntries = action === "remove-employee-entries"
      ? entriesForDisplay().filter((item) => item.employeeId === employeeId)
      : [];
    if (action === "remove-employee-entries" && (!groupEntries.length || groupEntries.some((item) => pendingEntries.has(item.id)))) {
      toast(groupEntries.length ? "Espera a que se sincronicen los pesajes antes de eliminarlos." : "Esta persona no tiene pesajes en la jornada actual.", true);
      return;
    }
    auditTarget = { action, entryId, employeeId, sessionId: targetSession.id, entryIds: groupEntries.map((item) => item.id), expectedEventId: (entry || targetSession).auditEventId };
    const deletingEmployeeEntries = action === "remove-employee-entries";
    const employee = weighingRoster().find((item) => item.id === employeeId);
    document.getElementById("audit-weighing-title").textContent = deletingEmployeeEntries ? "Eliminar pesajes de la persona" : editing ? "Editar pesaje" : entryId ? "Eliminar pesaje" : "Eliminar pesada";
    document.getElementById("audit-weighing-context").textContent = deletingEmployeeEntries
      ? `Se eliminarán ${groupEntries.length} ${groupEntries.length === 1 ? "pesaje" : "pesajes"} de ${fullName(employee || groupEntries[0])} en la pesada N.º ${targetSession.numero}. Sus libras acumuladas volverán a cero. Esta acción quedará en Eventos.`
      : `Pesada N.º ${targetSession.numero}${entry ? " · " + fullName(entry) : ""}`;
    document.querySelector("#audit-weighing-form button[type=submit]").textContent = deletingEmployeeEntries ? "Confirmar eliminación" : "Confirmar";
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
    if (action === "remove-employee-entries") {
      if (!navigator.onLine) { auditError.textContent = "Conéctate a internet para registrar y eliminar los pesajes."; return; }
      const removalTarget = { ...auditTarget, entryIds: [...auditTarget.entryIds] };
      const button = event.submitter;
      button.disabled = true;
      employeeEntriesRemovalInProgress = true;
      auditError.textContent = "";
      let removedCount = 0;
      try {
        for (const id of removalTarget.entryIds) {
          const entryRef = doc(sessionEntriesPath(sessionId), id);
          const eventRef = doc(collection(db, "weighingEvents"));
          await runTransaction(db, async (transaction) => {
            const snapshot = await transaction.get(entryRef);
            const before = snapshot.data();
            if (!before || before.removed || before.employeeId !== removalTarget.employeeId) throw new Error("La lista de pesajes cambió; vuelve a intentarlo.");
            const update = { removed: true, auditEventId: eventRef.id };
            transaction.update(entryRef, update);
            transaction.set(eventRef, {
              sessionId, entryId: id, action: "remove-entry", reason,
              actorUid: user.uid, actorEmail: user.email, createdAt: serverTimestamp(),
              before, after: { ...before, ...update }
            });
          });
          activeEntries = activeEntries.filter((item) => item.id !== id);
          removedCount += 1;
          renderEntryRows();
        }
        auditDialog.close();
        auditTarget = null;
        invalidateConsultation();
        redrawEntries();
        toast(`Se eliminaron ${removedCount} ${removedCount === 1 ? "pesaje" : "pesajes"}. El acumulado quedó en 0 lb.`);
      } catch (error) {
        console.error("No se pudieron eliminar todos los pesajes de la persona", error);
        auditDialog.close();
        auditTarget = null;
        invalidateConsultation();
        redrawEntries();
        toast(removedCount
          ? `Se eliminaron ${removedCount} pesajes; los demás siguen registrados. Revisa Eventos y vuelve a intentar.`
          : error.code ? "No se pudieron eliminar los pesajes. Comprueba la conexión y los permisos." : error.message, true);
      } finally {
        employeeEntriesRemovalInProgress = false;
        button.disabled = false;
      }
      return;
    }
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
    if (rootAdmin) {
      stopArchivedAccounts = listenWithRetry(query(collection(db, "userAccess"), where("status", "==", "deleted")), (snapshot) => {
        archivedAccounts = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
        renderRecoveryArchive();
      }, (error) => console.warn("No se pudieron consultar las cuentas dadas de baja", error.code));
    } else {
      archivedAccounts = [];
    }
    rows.replaceChildren();
    const labels = { "edit-entry": "Edición de pesaje", "remove-entry": "Eliminación de pesaje", "remove-session": "Eliminación de pesada" };
    const summary = (value, entry) => value.removed ? "Eliminado" : entry
      ? `${number(value.crateCount)} gavetas · ${number(value.grossLb, 2)} lb brutas · ${number(value.netLb, 2)} lb netas`
      : value.status === "open" ? "Abierta" : "Cerrada";
    stopWeighingEvents = listenWithRetry(query(collection(db, "weighingEvents"), orderBy("createdAt", "desc")), (snapshot) => {
      archiveEvents = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
      renderRecoveryArchive();
      status.textContent = snapshot.empty ? "Todavía no hay cambios registrados." : "";
      rows.innerHTML = snapshot.docs.map((item) => {
        const change = item.data();
        const sessionNumber = sessionNumbers.get(change.sessionId) ?? change.before.numero ?? change.sessionId;
        const target = "N.º " + sessionNumber + (change.entryId ? " · " + fullName(change.before) : "");
        return `<tr><td>${escapeHtml(formatTimestamp(change.createdAt))}</td><td>${escapeHtml(target)}</td><td>${escapeHtml(labels[change.action])}</td><td>${escapeHtml(change.actorEmail)}</td><td>${escapeHtml(summary(change.before, change.entryId))}</td><td>${escapeHtml(summary(change.after, change.entryId))}</td><td>${escapeHtml(change.reason)}</td></tr>`;
      }).join("");
    }, (error) => {
      status.textContent = error?.code === "resource-exhausted"
        ? "Firestore agotó la cuota diaria de lecturas. El historial se volverá a consultar automáticamente."
        : "No se pudo cargar el historial de cambios.";
    });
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
    stopDetail = listenWithRetry(sessionEntriesPath(id), (snapshot) => {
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
    const pdfButton = event.target.closest("[data-session-pdf]");
    if (pdfButton) {
      const session = sessions.find((item) => item.id === pdfButton.dataset.sessionPdf);
      if (session) void exportSessionHistoryPdf([session], pdfButton, true);
      return;
    }
    const button = event.target.closest("[data-export-session]");
    const session = sessions.find((item) => item.id === button?.dataset.exportSession);
    if (session) void exportSession(session);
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
  on(document.getElementById("company-request-rows"), "click", (event) => {
    const button = event.target.closest("[data-company-request-action]");
    if (button) void handleCompanyRequestAction(button);
  });
  document.getElementById("current-shift").textContent = selectedShift;
  document.getElementById("current-work-date").textContent = dateLabel(workDate);
  const dailySessionFilter = document.getElementById("daily-session-filter");
  const payments = mountPayments({
    db, user, workDate, admin: appAdmin, on, getSessions: () => paymentSessions,
    getEmployees: () => employees, getEntries: (id) => historyDetails.get(id),
    getCompanyName: (id) => companyName(id || DEFAULT_COMPANY_ID),
    getRateRange: () => ({ from: selectedHistoryFrom(), to: selectedHistoryTo() }),
    dateLabel, escapeHtml, toast,
    onRateChange: (update) => {
      if (update?.dates) update.dates.forEach((date) => historicalRates.set(date, update.cents));
      renderSessionHistory();
    }
  });
  on(dailySessionFilter, "change", renderSessionHistory);
  async function historyRangeChanged() {
    dailySessionFilter.value = "";
    refreshSessionRange?.();
    subscribeHistoricalRatesForRange();
    observeHistoryEntries();
    renderSessionHistory();
  }
  on(historyFrom, "change", historyRangeChanged);
  on(historyTo, "change", historyRangeChanged);
  on(document.getElementById("session-history-pdf"), "click", (event) => {
    const from = selectedHistoryFrom();
    const to = selectedHistoryTo();
    if (from > to) return;
    const selected = sessions.filter(isListedSession)
      .sort((a, b) => a.fecha.localeCompare(b.fecha) || Number(a.numero || 0) - Number(b.numero || 0));
    void exportSessionHistoryPdf(selected, event.currentTarget);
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
    [employeeDialog, weighDialog].forEach((dialog) => { if (dialog?.open) dialog.close(); });
  };
}
