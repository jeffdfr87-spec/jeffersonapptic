import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  createUserWithEmailAndPassword,
  getAuth,
  onAuthStateChanged,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signOut,
  updatePassword,
  updateProfile
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import {
  addDoc,
  collection,
  doc,
  getDocFromServer,
  getDocsFromServer,
  initializeFirestore,
  limit,
  persistentLocalCache,
  persistentMultipleTabManager,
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
import { firebaseConfig } from "./firebase-config.js";
import { firestoreRetryDelay } from "./firestore-retry.js?v=fabimarapp-20261216a";
import { mountWorkflow } from "./workflow.js?v=fabimarapp-20261216a";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = initializeFirestore(app, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
});
const zone = "America/Guayaquil";
const ADMIN_EMAIL = "jefferson@jeffersonapptic.com";
const EMPLOYEE_DOMAIN = "@favimaravance.com";
const authView = document.getElementById("auth-view");
const appView = document.getElementById("app-view");
const companyView = document.getElementById("company-view");
const companyEntryForm = document.getElementById("company-entry-form");
const companyEntrySelect = document.getElementById("entry-company");
const companyPickerTrigger = document.getElementById("company-picker-trigger");
const companyPickerMenu = document.getElementById("company-picker-menu");
const companyEntryName = document.getElementById("entry-company-name");
const entryShift = document.getElementById("entry-shift");
const companyEntryButton = document.getElementById("enter-company");
const companyEntryError = document.getElementById("entry-company-error");
const companyDeleteDialog = document.getElementById("company-delete-dialog");
const companyDeleteConfirmDialog = document.getElementById("company-delete-confirm-dialog");
const defaultCompany = { id: "zhonglian", name: "Zhonglian" };
const companyChoicesCacheKey = (uid) => `fabimar:empresas:${uid}`;
function readCompanyChoicesCache(uid) {
  try {
    const cached = JSON.parse(localStorage.getItem(companyChoicesCacheKey(uid)) || "[]");
    if (!Array.isArray(cached)) return [];
    return cached.filter((item) => item && typeof item.id === "string"
      && item.id !== defaultCompany.id && typeof item.name === "string")
      .map(({ id, name, hasData }) => ({ id, name, hasData: typeof hasData === "boolean" ? hasData : undefined }));
  } catch {
    return [];
  }
}
function companyLoadErrorMessage(error) {
  if (error?.code === "resource-exhausted") {
    return "Firestore agotó la cuota diaria de lecturas. Las empresas guardadas permanecen disponibles y se volverán a consultar automáticamente.";
  }
  if (error?.code === "permission-denied") return "La cuenta no tiene permiso para consultar las empresas.";
  if (error?.code === "unavailable" || error?.code === "deadline-exceeded") {
    return "Firestore no responde. Se conservan las empresas guardadas en este dispositivo.";
  }
  return "No se pudieron consultar las empresas. Se mantienen los datos guardados en este dispositivo.";
}
let activeCompany = null;
let companyChoicesRetryTimer = null;
let workContext = null;
const workContextKey = (uid) => `fabimar:jornada:${uid}`;

function readWorkContext(uid) {
  try {
    const saved = JSON.parse(localStorage.getItem(workContextKey(uid)));
    if (["Día", "Noche"].includes(saved?.shift) && /^\d{4}-\d{2}-\d{2}$/.test(saved.date)
      && saved.date === shiftWorkDate(saved.shift) && shiftMayContinue(saved.shift)) return saved;
    localStorage.removeItem(workContextKey(uid));
  } catch (error) {
    console.warn("No se pudo recuperar la jornada", error);
  }
  return null;
}
function localShiftClock(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return Number(parts.hour) * 60 + Number(parts.minute);
}
function shiftWorkDate(shift, date = new Date()) {
  if (shift === "Noche" && localShiftClock(date) <= 7 * 60 + 30)
    return dateInZone(new Date(date.getTime() - 24 * 60 * 60 * 1000));
  return dateInZone(date);
}
function shiftMayContinue(shift, date = new Date()) {
  const minutes = localShiftClock(date);
  return shift === "Día" ? minutes >= 7 * 60 && minutes < 19 * 60
    : minutes >= 19 * 60 || minutes <= 7 * 60 + 30;
}
function shiftMayStart(shift, date = new Date()) {
  const minutes = localShiftClock(date);
  return shift === "Día" ? minutes >= 7 * 60 && minutes < 19 * 60
    : minutes >= 19 * 60 || minutes < 7 * 60;
}
let companyChoices = [];
let stopCompanyChoices = null;
let companyPickerEpoch = 0;

function closeCompanyPickerMenu() {
  companyPickerMenu.hidden = true;
  companyPickerTrigger.setAttribute("aria-expanded", "false");
}

function syncCompanyPickerSelection() {
  const option = companyEntrySelect.selectedOptions[0];
  document.getElementById("company-picker-label").textContent = option?.textContent || "Selecciona una empresa";
  companyPickerTrigger.classList.toggle("company-with-data", option?.classList.contains("company-with-data") === true);
  for (const item of companyPickerMenu.querySelectorAll(".company-picker-option")) {
    item.setAttribute("aria-selected", String(item.dataset.value === companyEntrySelect.value));
  }
}

function renderCompanyPickerMenu() {
  const fragment = document.createDocumentFragment();
  for (const option of companyEntrySelect.options) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "company-picker-option";
    item.setAttribute("role", "option");
    item.dataset.value = option.value;
    item.textContent = option.textContent;
    item.classList.toggle("company-with-data", option.classList.contains("company-with-data"));
    fragment.append(item);
  }
  companyPickerMenu.replaceChildren(fragment);
  syncCompanyPickerSelection();
}

function openCompanyPickerMenu() {
  if (companyPickerTrigger.disabled) return;
  companyPickerMenu.hidden = false;
  companyPickerTrigger.setAttribute("aria-expanded", "true");
}
let registeredCompanyCount = 0;
let companyRegistrationReady = false;
let companyQuotaReady = false;
let companyDeletionInProgress = false;
const accessView = document.getElementById("access-view");
const passwordChangeView = document.getElementById("password-change-view");
const loginForm = document.getElementById("login-form");
const loginError = document.getElementById("login-error");
const registerForm = document.getElementById("register-form");
const recoveryForm = document.getElementById("recovery-form");
const passwordChangeForm = document.getElementById("password-change-form");
const recordDialog = document.getElementById("record-dialog");
const recordForm = document.getElementById("record-form");
const recordError = document.getElementById("record-error");

let currentUser = null;
let currentAccess = null;
let records = [];
let recordUnsubscribe = null;
let accessUnsubscribe = null;
let workflowStop = null;
let activeBusinessAdminMode = null;
let editId = null;
let toastTimer = null;
const connectionIndicator = document.getElementById("sync-status");
let connectionState = "connecting";
let connectionProbeTimer = null;
let connectionProbeController = null;
let connectionProbeSequence = 0;
let connectionProbeFailures = 0;
let connectionProbeRunning = false;
let lastConnectionProbeAt = 0;

function setConnectionState(state) {
  connectionState = state;
  const labels = {
    offline: ["Sin internet", "Sin conexión a internet"],
    connecting: ["Conectando", "Conectando a internet"],
    online: ["Conectado", "Conectado a internet"]
  };
  const [shortLabel, accessibleLabel] = labels[state];
  connectionIndicator.dataset.state = state;
  connectionIndicator.setAttribute("aria-label", accessibleLabel);
  connectionIndicator.title = accessibleLabel;
  connectionIndicator.querySelector(".sync-status-label").textContent = shortLabel;
}

function scheduleConnectionProbe(delay) {
  clearTimeout(connectionProbeTimer);
  connectionProbeTimer = setTimeout(() => void checkInternetConnection(), delay);
}

async function checkInternetConnection(showConnecting = false) {
  if (!navigator.onLine) {
    connectionProbeSequence += 1;
    connectionProbeController?.abort();
    connectionProbeController = null;
    connectionProbeRunning = false;
    connectionProbeFailures = 0;
    clearTimeout(connectionProbeTimer);
    setConnectionState("offline");
    return;
  }
  if (connectionProbeRunning) return;
  if (showConnecting || connectionState !== "online") setConnectionState("connecting");
  connectionProbeRunning = true;
  lastConnectionProbeAt = Date.now();
  const sequence = ++connectionProbeSequence;
  const controller = new AbortController();
  connectionProbeController = controller;
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const response = await fetch(`${location.origin}/?internet-check=${Date.now()}`, {
      method: "HEAD",
      cache: "no-store",
      credentials: "omit",
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`Internet check returned ${response.status}`);
    if (sequence !== connectionProbeSequence) return;
    connectionProbeFailures = 0;
    setConnectionState("online");
  } catch {
    if (sequence !== connectionProbeSequence) return;
    connectionProbeFailures += 1;
    setConnectionState(!navigator.onLine || connectionProbeFailures >= 2 ? "offline" : "connecting");
  } finally {
    clearTimeout(timeout);
    if (sequence === connectionProbeSequence) {
      connectionProbeController = null;
      connectionProbeRunning = false;
      scheduleConnectionProbe(connectionState === "online" ? 30000 : 4000);
    }
  }
}

window.addEventListener("offline", () => {
  connectionProbeSequence += 1;
  connectionProbeController?.abort();
  connectionProbeController = null;
  connectionProbeRunning = false;
  connectionProbeFailures = 0;
  clearTimeout(connectionProbeTimer);
  setConnectionState("offline");
});
window.addEventListener("online", () => {
  connectionProbeFailures = 0;
  setConnectionState("connecting");
  void checkInternetConnection(true);
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && Date.now() - lastConnectionProbeAt > 30000) {
    void checkInternetConnection(connectionState !== "online");
  }
});
setConnectionState(navigator.onLine ? "connecting" : "offline");
void checkInternetConnection();

function dateInZone(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return parts.year + "-" + parts.month + "-" + parts.day;
}

function dateLabel(value, options = { day: "2-digit", month: "short", year: "numeric" }) {
  if (!value) return "—";
  const [year, month, day] = String(value).split("-").map(Number);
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
  toastTimer = setTimeout(() => toast.classList.remove("show"), 3200);
}

function isAdmin(user = currentUser) {
  return isRootAdmin(user) || (currentAccess?.status === "approved" && currentAccess?.role === "admin");
}

function isRootAdmin(user = currentUser) {
  return String(user?.email || "").toLowerCase() === ADMIN_EMAIL;
}

function stopBusinessViews() {
  if (workflowStop) workflowStop();
  if (recordUnsubscribe) recordUnsubscribe();
  if (stopCompanyChoices) stopCompanyChoices();
  if (companyChoicesRetryTimer) clearTimeout(companyChoicesRetryTimer);
  companyChoicesRetryTimer = null;
  stopCompanyChoices = null;
  activeCompany = null;
  if (recordDialog.open) recordDialog.close();
  workflowStop = null;
  activeBusinessAdminMode = null;
  recordUnsubscribe = null;
  records = [];
  document.getElementById("records-rows").replaceChildren();
  document.getElementById("dashboard-rows").replaceChildren();
  ["nomina-rows", "weigh-employee-rows", "weighing-entry-rows", "session-history-rows", "user-access-rows", "password-reset-rows", "company-request-rows", "consultation-rows"]
    .forEach((id) => document.getElementById(id)?.replaceChildren());
}

function listenWithRetry(reference, handleSnapshot, handleError) {
  let unsubscribe = null;
  let retryTimer = null;
  let stopped = false;
  let retryDelayMs = 0;
  function subscribe() {
    if (stopped) return;
    unsubscribe = onSnapshot(reference, { includeMetadataChanges: true }, (snapshot) => {
      if (!snapshot.metadata?.fromCache) retryDelayMs = 0;
      handleSnapshot(snapshot);
    }, (error) => {
      unsubscribe = null;
      handleError?.(error);
      const delay = firestoreRetryDelay(error, retryDelayMs);
      if (error?.code === "resource-exhausted") retryDelayMs = 0;
      else if (delay) retryDelayMs = delay;
      if (delay) retryTimer = setTimeout(subscribe, delay);
    });
  }
  subscribe();
  return () => {
    stopped = true;
    if (retryTimer) clearTimeout(retryTimer);
    unsubscribe?.();
  };
}

function showOnly(view) {
  authView.hidden = view !== "auth";
  accessView.hidden = view !== "access";
  passwordChangeView.hidden = view !== "password";
  companyView.hidden = view !== "company";
  appView.hidden = view !== "app";
}

function showAccess(status, missing = false) {
  stopBusinessViews();
  showOnly("access");
  const title = document.getElementById("access-title");
  const message = document.getElementById("access-message");
  const requestButton = document.getElementById("request-access");
  requestButton.hidden = !missing;
  const content = {
    pending: ["Cuenta pendiente", "Tu solicitud está en revisión. El administrador aprobará o rechazará el acceso."],
    rejected: ["Acceso rechazado", "El administrador rechazó esta solicitud. Contacta al administrador si necesitas una revisión."],
    suspended: ["Cuenta suspendida", "El acceso a los datos está suspendido. Contacta al administrador."],
    missing: ["Solicita acceso", "Esta cuenta aún no tiene una solicitud de acceso registrada."],
    deleted: ["Cuenta eliminada", "Esta cuenta ya no tiene acceso a la app. Contacta al administrador."]
  }[status] || ["Acceso restringido", "El administrador debe habilitar esta cuenta para continuar."];
  title.textContent = content[0];
  message.textContent = content[1];
}

function showCompanyPicker(user, admin) {
  const pickerEpoch = ++companyPickerEpoch;
  showOnly("company");
  companyEntrySelect.hidden = true;
  companyEntrySelect.required = false;
  companyPickerTrigger.hidden = false;
  closeCompanyPickerMenu();
  entryShift.value = workContext?.shift || (localShiftClock() >= 19 * 60 || localShiftClock() < 7 * 60 ? "Noche" : "Día");
  entryShift.disabled = Boolean(workContext);
  companyEntryName.value = "";
  companyEntryError.textContent = "";
  companyRegistrationReady = false;
  companyQuotaReady = false;
  registeredCompanyCount = 0;
  const companyNote = document.getElementById("entry-company-note");
  companyNote.hidden = true;
  companyNote.textContent = "";
  const cachedCompanyChoices = readCompanyChoicesCache(user.uid);
  companyChoices = [defaultCompany, ...cachedCompanyChoices];
  registeredCompanyCount = companyChoices.length;
  companyEntrySelect.replaceChildren(new Option("Selecciona una empresa", ""));
  companyChoices.forEach(({ id, name }) => companyEntrySelect.add(new Option(name, id)));
  if (admin) companyEntrySelect.add(new Option("Crear empresa…", "__create__"));
  if (isRootAdmin(user)) companyEntrySelect.add(new Option("Eliminar empresa…", "__delete__"));
  renderCompanyPickerMenu();
  updateCompanyEntry();
  const ref = collection(db, "companies");
  let quotaCheckStarted = false;
  const companyDataStatus = new Map(cachedCompanyChoices
    .filter((item) => typeof item.hasData === "boolean")
    .map((item) => [item.id, item.hasData]));
  let checkedCompanyIds = "";
  let lastStatusCheck = 0;
  let statusCheckVersion = 0;

  function paintCompanyOptions() {
    for (const option of companyEntrySelect.options) {
      const hasData = companyDataStatus.get(option.value) === true;
      option.classList.toggle("company-with-data", hasData);
      option.style.backgroundColor = hasData ? "#103050" : "";
      option.style.color = hasData ? "#eadfc9" : "";
    }
    companyEntrySelect.classList.toggle(
      "company-with-data",
      companyDataStatus.get(companyEntrySelect.value) === true
    );
    renderCompanyPickerMenu();
  }

  async function refreshCompanyDataStatus(force = false) {
    const ids = companyChoices.map((company) => company.id);
    const key = ids.join("|");
    if (!admin || !companyRegistrationReady || !navigator.onLine || (!force && key === checkedCompanyIds)) return;
    checkedCompanyIds = key;
    lastStatusCheck = Date.now();
    const version = ++statusCheckVersion;
    try {
      const results = await Promise.all(ids.map(async (id) => [id, (await inspectCompanyData(id)).hasData]));
      if (version !== statusCheckVersion || pickerEpoch !== companyPickerEpoch || companyView.hidden) return;
      companyDataStatus.clear();
      results.forEach(([id, hasData]) => companyDataStatus.set(id, hasData));
      try {
        localStorage.setItem(companyChoicesCacheKey(user.uid), JSON.stringify(othersWithCachedStatus()));
      } catch (error) {
        console.warn("No se pudo guardar el estado de las empresas en este dispositivo", error);
      }
      paintCompanyOptions();
    } catch (error) {
      console.warn("No se pudo comprobar qué empresas tienen datos", error.code || error.message);
      checkedCompanyIds = "";
    }
  }

  function othersWithCachedStatus() {
    return companyChoices.filter((item) => item.id !== defaultCompany.id)
      .map(({ id, name }) => ({ id, name, hasData: companyDataStatus.get(id) === true }));
  }

  companyEntrySelect.onfocus = () => {
    if (Date.now() - lastStatusCheck > 30000) void refreshCompanyDataStatus(true);
  };
  function populateCompanyPicker(previous = companyEntrySelect.value) {
    companyEntrySelect.replaceChildren(new Option("Selecciona una empresa", ""));
    companyChoices.forEach(({ id, name }) => companyEntrySelect.add(new Option(name, id)));
    if (admin) {
      const label = registeredCompanyCount >= 2 && !isRootAdmin(user)
        ? "Solicitar autorización para otra empresa…"
        : registeredCompanyCount >= 2 ? "Crear empresa adicional…" : "Crear nueva empresa…";
      companyEntrySelect.add(new Option(label, "__create__"));
    }
    if (isRootAdmin(user)) companyEntrySelect.add(new Option("Eliminar empresa…", "__delete__"));
    if ([...companyEntrySelect.options].some((item) => item.value === previous)) companyEntrySelect.value = previous;
    paintCompanyOptions();
    updateCompanyEntry();
  }
  let companyChoicesUnsubscribe = null;
  let companyChoicesRetryDelayMs = 0;
  function subscribeCompanyChoices() {
    if (pickerEpoch !== companyPickerEpoch || companyView.hidden) return;
    companyChoicesUnsubscribe = onSnapshot(ref, { includeMetadataChanges: true }, (snapshot) => {
    if (!snapshot.metadata.fromCache) companyChoicesRetryDelayMs = 0;
    const previous = companyEntrySelect.value;
    const others = snapshot.docs.filter((item) => item.id !== defaultCompany.id && item.data().status !== "deleting")
      .map((item) => ({ id: item.id, name: item.data().name }))
      .sort((a, b) => a.name.localeCompare(b.name, "es"));
    const hasDefault = snapshot.docs.some((item) => item.id === defaultCompany.id);
    registeredCompanyCount = snapshot.size + (hasDefault ? 0 : 1);
    companyRegistrationReady = !snapshot.metadata.fromCache;
    if (companyRegistrationReady) companyEntryError.textContent = "";
    companyChoices = [defaultCompany, ...others];
    try {
      localStorage.setItem(companyChoicesCacheKey(user.uid), JSON.stringify(others.map((item) => ({
        ...item,
        ...(companyDataStatus.has(item.id) ? { hasData: companyDataStatus.get(item.id) } : {})
      }))));
    }
    catch (error) { console.warn("No se pudo guardar la lista de empresas en este dispositivo", error); }
    populateCompanyPicker(previous);
    void refreshCompanyDataStatus();
    if (companyRegistrationReady && isRootAdmin(user)) {
      void ensureCompanyRegistration(user, registeredCompanyCount)
        .then(() => { companyQuotaReady = true; updateCompanyEntry(); })
        .catch((error) => {
          companyQuotaReady = false;
          console.warn("No se pudo inicializar el límite de empresas", error.code || error.message);
          companyEntryError.textContent = companyLoadErrorMessage(error);
          updateCompanyEntry();
        });
    } else if (companyRegistrationReady && admin && !quotaCheckStarted) {
      quotaCheckStarted = true;
      getDocFromServer(doc(db, "companyLimits", "registration")).then((snapshot) => {
        companyQuotaReady = snapshot.exists();
        updateCompanyEntry();
      }).catch((error) => {
        companyQuotaReady = false;
        console.warn("No se pudo consultar el límite de empresas", error.code || error.message);
        companyEntryError.textContent = companyLoadErrorMessage(error);
        updateCompanyEntry();
      });
    }
    }, (error) => {
    console.error("No se pudieron cargar las empresas", error);
    if (!companyChoices.length) companyChoices = [defaultCompany];
    registeredCompanyCount = Math.max(1, companyChoices.length);
    companyRegistrationReady = false;
    companyQuotaReady = false;
    companyEntryError.textContent = companyLoadErrorMessage(error);
    populateCompanyPicker();
      const delay = firestoreRetryDelay(error, companyChoicesRetryDelayMs);
      if (delay) {
        companyChoicesRetryDelayMs = error?.code === "resource-exhausted" ? 0 : delay;
        companyChoicesRetryTimer = setTimeout(() => {
          companyChoicesRetryTimer = null;
          subscribeCompanyChoices();
        }, delay);
      }
    });
  }
  subscribeCompanyChoices();
  stopCompanyChoices = () => {
    if (companyChoicesRetryTimer) clearTimeout(companyChoicesRetryTimer);
    companyChoicesRetryTimer = null;
    companyChoicesUnsubscribe?.();
  };
}

function ensureCompanyRegistration(user, observedCompanyCount) {
  if (!navigator.onLine || !isRootAdmin(user)) return Promise.reject(new Error("owner-online-required"));
  const quotaRef = doc(db, "companyLimits", "registration");
  const defaultRef = doc(db, "companies", defaultCompany.id);
  return runTransaction(db, async (tx) => {
    const [quotaSnapshot, defaultSnapshot] = await Promise.all([tx.get(quotaRef), tx.get(defaultRef)]);
    if (quotaSnapshot.exists()) {
      if (!defaultSnapshot.exists()) {
        tx.set(defaultRef, {
          name: defaultCompany.name, createdBy: user.uid, createdAt: serverTimestamp(), updatedAt: serverTimestamp()
        });
        tx.update(quotaRef, {
          count: quotaSnapshot.data().count + 1,
          lastCompanyId: defaultCompany.id,
          updatedBy: user.uid,
          updatedAt: serverTimestamp()
        });
      }
      return;
    }
    const missingDefault = !defaultSnapshot.exists();
    tx.set(quotaRef, {
      count: observedCompanyCount,
      lastCompanyId: missingDefault ? defaultCompany.id : "",
      updatedBy: user.uid,
      updatedAt: serverTimestamp()
    });
    if (missingDefault) tx.set(defaultRef, {
      name: defaultCompany.name, createdBy: user.uid, createdAt: serverTimestamp(), updatedAt: serverTimestamp()
    });
  });
}

async function inspectCompanyData(companyId) {
  const checks = await Promise.all([
    getDocsFromServer(query(collection(db, "registros"), where("companyId", "==", companyId), limit(1))),
    getDocsFromServer(query(collection(db, "dailyAssignments"), where("companyId", "==", companyId), limit(1))),
    getDocsFromServer(query(collection(db, "weighingSessions"), where("companyId", "==", companyId), limit(1)))
  ]);
  const labels = ["registros de proceso", "asignaciones", "pesadas"];
  const sources = checks.flatMap((snapshot, index) => snapshot.empty ? [] : [labels[index]]);
  return { hasData: sources.length > 0, sources };
}

function askCompanyDeletionConfirmation(company, sources) {
  const copy = document.getElementById("company-delete-confirm-copy");
  const details = sources.length ? ` Se encontraron ${sources.join(", ")}.` : "";
  copy.textContent = `La empresa “${company.name}” tiene datos asociados. Si aceptas, se borrarán sus registros de proceso, asignaciones, pesadas y eventos.${details} La nómina compartida y los pagos personales se conservarán. Los consecutivos globales se conservarán.`;
  return new Promise((resolve) => {
    const finish = () => resolve(companyDeleteConfirmDialog.returnValue === "accept");
    companyDeleteConfirmDialog.addEventListener("close", finish, { once: true });
    companyDeleteConfirmDialog.showModal();
  });
}

async function loadCompanyDeletionRows() {
  const body = document.getElementById("company-delete-rows");
  const status = document.getElementById("company-delete-status");
  status.textContent = "Consultando empresas y datos…";
  body.innerHTML = '<tr><td class="empty-row" colspan="3">Cargando…</td></tr>';
  const snapshot = await getDocsFromServer(collection(db, "companies"));
  const companies = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }))
    .sort((a, b) => a.name.localeCompare(b.name, "es"));
  if (!companies.length) {
    body.innerHTML = '<tr><td class="empty-row" colspan="3">No hay empresas registradas.</td></tr>';
    status.textContent = "";
    return;
  }
  const rows = await Promise.all(companies.map(async (company) => ({ company, ...(await inspectCompanyData(company.id)) })));
  body.innerHTML = rows.map(({ company, hasData }) => {
    const dataStatus = hasData ? "Tiene datos" : "Vacía";
    const protectedCompany = company.id === defaultCompany.id;
    const action = protectedCompany
      ? '<span class="readonly-label">Empresa base protegida</span>'
      : `<button class="button button-small button-danger" type="button" data-company-delete-id="${escapeHtml(company.id)}">${company.status === "deleting" ? "Reanudar" : "Eliminar"}</button>`;
    return `<tr><td>${escapeHtml(company.name || company.id)}${company.status === "deleting" ? '<small class="owner-note">Eliminación pendiente</small>' : ""}</td><td><span class="status-pill status-${hasData ? "approved" : "pending"}">${dataStatus}</span></td><td>${action}</td></tr>`;
  }).join("");
  status.textContent = `${companies.length} ${companies.length === 1 ? "empresa registrada" : "empresas registradas"}. La empresa base se conserva para proteger los registros históricos.`;
}

async function markCompanyForDeletion(companyId, deletionStarted) {
  const companyRef = doc(db, "companies", companyId);
  await runTransaction(db, async (tx) => {
    const snapshot = await tx.get(companyRef);
    if (!snapshot.exists()) throw new Error("company-already-deleted");
    const company = snapshot.data();
    if (companyId === defaultCompany.id) throw new Error("default-company-protected");
    if (company.status === "deleting") {
      if (deletionStarted && company.deletionStarted !== true) {
        tx.update(companyRef, { deletionStarted: true, updatedAt: serverTimestamp() });
      }
      return;
    }
    tx.update(companyRef, {
      status: "deleting", deletionStarted: Boolean(deletionStarted), updatedAt: serverTimestamp()
    });
  });
}

async function restoreCompanyAfterCancelledPreflight(companyId) {
  const companyRef = doc(db, "companies", companyId);
  const snapshot = await getDocFromServer(companyRef);
  if (snapshot.exists() && snapshot.data().status === "deleting" && snapshot.data().deletionStarted !== true) {
    await updateDoc(companyRef, { status: "active", deletionStarted: false, updatedAt: serverTimestamp() });
  }
}

async function mapWithConcurrency(items, concurrency, callback) {
  const results = new Array(items.length);
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (index < items.length) {
      const current = index++;
      results[current] = await callback(items[current], current);
    }
  }));
  return results;
}

async function collectCompanyDeleteReferences(companyId) {
  const [records, assignments, sessions] = await Promise.all([
    getDocsFromServer(query(collection(db, "registros"), where("companyId", "==", companyId))),
    getDocsFromServer(query(collection(db, "dailyAssignments"), where("companyId", "==", companyId))),
    getDocsFromServer(query(collection(db, "weighingSessions"), where("companyId", "==", companyId)))
  ]);
  const sessionDocs = sessions.docs;
  const sessionIds = sessionDocs.map((item) => item.id);
  const sessionEntries = await mapWithConcurrency(sessionDocs, 8, async (session) => {
    const entries = await getDocsFromServer(collection(db, "weighings", session.id, "entries"));
    return entries.docs.map((item) => item.ref);
  });

  const events = [];
  for (let offset = 0; offset < sessionIds.length; offset += 30) {
    const chunk = sessionIds.slice(offset, offset + 30);
    const snapshot = await getDocsFromServer(query(collection(db, "weighingEvents"), where("sessionId", "in", chunk)));
    events.push(...snapshot.docs.map((item) => item.ref));
  }
  const references = [
    ...sessionEntries.flat(), ...events,
    ...assignments.docs.map((item) => item.ref),
    ...records.docs.map((item) => item.ref),
    ...sessionDocs.map((item) => item.ref)
  ];
  return [...new Map(references.map((ref) => [ref.path, ref])).values()];
}

async function deleteCompanyReferences(references) {
  const status = document.getElementById("company-delete-status");
  let deleted = 0;
  for (let offset = 0; offset < references.length; offset += 400) {
    const page = references.slice(offset, offset + 400);
    const batch = writeBatch(db);
    page.forEach((ref) => batch.delete(ref));
    await batch.commit();
    deleted += page.length;
    status.textContent = `Eliminando datos asociados… ${deleted} de ${references.length}`;
  }
}

async function finalizeCompanyDeletion(companyId) {
  const companyRef = doc(db, "companies", companyId);
  const quotaRef = doc(db, "companyLimits", "registration");
  await runTransaction(db, async (tx) => {
    const [companySnapshot, quotaSnapshot] = await Promise.all([tx.get(companyRef), tx.get(quotaRef)]);
    if (!companySnapshot.exists() || !quotaSnapshot.exists()) throw new Error("company-delete-state-missing");
    if (companySnapshot.data().status !== "deleting") throw new Error("company-delete-lock-missing");
    const quota = quotaSnapshot.data();
    tx.delete(companyRef);
    tx.update(quotaRef, {
      count: quota.count - 1,
      lastDeletedCompanyId: companyId,
      updatedBy: currentUser.uid,
      updatedAt: serverTimestamp()
    });
  });
}

async function handleCompanyDeletion(companyId, button) {
  if (!isRootAdmin() || companyDeletionInProgress) return;
  if (companyId === defaultCompany.id) return;
  companyDeletionInProgress = true;
  document.getElementById("company-delete-close").disabled = true;
  document.getElementById("company-delete-footer-close").disabled = true;
  button.disabled = true;
  const status = document.getElementById("company-delete-status");
  try {
    const companyRef = doc(db, "companies", companyId);
    let current = await getDocFromServer(companyRef);
    if (!current.exists()) throw new Error("company-already-deleted");
    let company = { id: companyId, ...current.data() };
    let deletionStarted = company.deletionStarted === true;
    let inspection = await inspectCompanyData(companyId);

    if (!deletionStarted && inspection.hasData) {
      if (!(await askCompanyDeletionConfirmation(company, inspection.sources))) {
        if (company.status === "deleting") await restoreCompanyAfterCancelledPreflight(companyId);
        await loadCompanyDeletionRows();
        return;
      }
      deletionStarted = true;
    }

    if (company.status !== "deleting" || deletionStarted) {
      await markCompanyForDeletion(companyId, deletionStarted);
    }

    if (!deletionStarted) {
      inspection = await inspectCompanyData(companyId);
      if (inspection.hasData) {
        current = await getDocFromServer(companyRef);
        company = { id: companyId, ...current.data() };
        if (!(await askCompanyDeletionConfirmation(company, inspection.sources))) {
          await restoreCompanyAfterCancelledPreflight(companyId);
          await loadCompanyDeletionRows();
          return;
        }
      }
      await markCompanyForDeletion(companyId, true);
      deletionStarted = true;
    }

    if (deletionStarted) {
      status.textContent = "Revisando datos vinculados…";
      const references = await collectCompanyDeleteReferences(companyId);
      await deleteCompanyReferences(references);
    }

    status.textContent = "Finalizando eliminación…";
    await finalizeCompanyDeletion(companyId);
    showToast(`Empresa “${company.name}” eliminada.`);
    await loadCompanyDeletionRows();
  } catch (error) {
    console.error("No se pudo eliminar la empresa", error);
    status.textContent = "La eliminación quedó pendiente. Puedes reanudarla desde esta lista.";
    showToast("No se pudo completar la eliminación. Revisa la conexión e inténtalo otra vez.", true);
    await loadCompanyDeletionRows().catch((refreshError) => console.warn("No se pudo actualizar la lista de empresas", refreshError.code));
  } finally {
    companyDeletionInProgress = false;
    document.getElementById("company-delete-close").disabled = false;
    document.getElementById("company-delete-footer-close").disabled = false;
  }
}

async function openCompanyDeleteDialog() {
  if (!isRootAdmin()) return;
  if (!navigator.onLine) {
    showToast("Conéctate a internet para consultar y eliminar empresas.", true);
    return;
  }
  companyDeleteDialog.showModal();
  try {
    await loadCompanyDeletionRows();
  } catch (error) {
    console.error("No se pudo cargar la lista para eliminar empresas", error);
    document.getElementById("company-delete-status").textContent = "No se pudo consultar la lista de empresas.";
    document.getElementById("company-delete-rows").innerHTML = '<tr><td class="empty-row" colspan="3">Comprueba la conexión e inténtalo otra vez.</td></tr>';
  }
}

function updateCompanyEntry() {
  const creating = companyEntrySelect.value === "__create__";
  const root = isRootAdmin();
  const overLimit = registeredCompanyCount >= 2;
  const note = document.getElementById("entry-company-note");
  companyEntrySelect.classList.toggle(
    "company-with-data",
    companyEntrySelect.selectedOptions[0]?.classList.contains("company-with-data") === true
  );
  syncCompanyPickerSelection();
  companyEntryName.hidden = !creating;
  companyEntryName.labels[0].hidden = !creating;
  companyEntryName.required = creating;
  if (creating && overLimit && !root) {
    note.textContent = "Ya hay dos empresas registradas. Tu solicitud deberá ser aprobada por el propietario de Fabimar.";
    note.hidden = false;
    companyEntryButton.textContent = "Solicitar autorización";
  } else if (creating && overLimit && root) {
    note.textContent = "Como propietario, puedes autorizar y crear esta empresa adicional.";
    note.hidden = false;
    companyEntryButton.textContent = "Crear empresa autorizada";
  } else if (creating) {
    note.textContent = "Se pueden registrar hasta dos empresas sin autorización adicional.";
    note.hidden = false;
    companyEntryButton.textContent = "Crear y entrar";
  } else {
    note.textContent = "";
    note.hidden = true;
    companyEntryButton.textContent = "Entrar";
  }
  const creationReady = !creating || (companyRegistrationReady && companyQuotaReady && navigator.onLine);
  if (creating && !companyQuotaReady) {
    note.textContent = isRootAdmin() && companyRegistrationReady
      ? "Preparando el límite de empresas…"
      : "El propietario debe habilitar el registro antes de crear empresas.";
    note.hidden = false;
  }
  companyEntryButton.disabled = !companyEntrySelect.value || !creationReady;
}

function startBusinessViews(user, admin, company = null) {
  if (!company && (workflowStop || stopCompanyChoices) && activeBusinessAdminMode === admin) return;
  stopBusinessViews();
  activeBusinessAdminMode = admin;
  if (!company) {
    showCompanyPicker(user, admin);
    return;
  }
  activeCompany = company;
  showOnly("app");
  const email = user.email || "Usuario";
  document.getElementById("user-name").textContent = user.displayName || email;
  document.getElementById("user-avatar").textContent = (user.displayName || email).slice(0, 1).toUpperCase();
  document.getElementById("admin-nav").hidden = !isRootAdmin(user);
  document.getElementById("events-nav").hidden = !admin;
  document.getElementById("recovery-nav").hidden = !isRootAdmin(user);
  document.querySelector(".user-meta small").textContent = admin ? "Administrador" : "Usuario aprobado";
  startRecordRealtime(user, admin, company.id);
  workflowStop = mountWorkflow({ db, user, company, companies: companyChoices, workContext, isAdmin: admin, isRootAdmin: isRootAdmin(user), showToast, dateInZone, dateLabel, number, escapeHtml });
  setView("dashboard");
}

function startRecordRealtime(user, admin, companyId) {
  const base = collection(db, "registros");
  const constraints = [];
  if (!admin) constraints.push(where("createdBy", "==", user.uid));
  if (companyId !== defaultCompany.id) constraints.push(where("companyId", "==", companyId));
  const recordsQuery = constraints.length ? query(base, ...constraints) : base;
  recordUnsubscribe = listenWithRetry(recordsQuery, (snapshot) => {
    records = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }))
      .filter((item) => (item.companyId ?? defaultCompany.id) === companyId)
      .sort((a, b) => timestampMillis(b.createdAt) - timestampMillis(a.createdAt));
    renderAll();
  }, (error) => {
    console.error("No se pudo leer la bitácora", error);
    showToast(error?.code === "resource-exhausted"
      ? "Firestore agotó la cuota diaria de lecturas. La bitácora se volverá a consultar automáticamente."
      : "No se pudo cargar la bitácora. Comprueba el acceso de esta cuenta.", true);
  });
}

companyEntrySelect.addEventListener("change", () => {
  closeCompanyPickerMenu();
  if (companyEntrySelect.value === "__delete__") {
    companyEntrySelect.value = "";
    updateCompanyEntry();
    void openCompanyDeleteDialog();
    return;
  }
  updateCompanyEntry();
});
companyPickerTrigger.addEventListener("click", () => {
  if (companyPickerMenu.hidden) openCompanyPickerMenu();
  else closeCompanyPickerMenu();
});
companyPickerTrigger.addEventListener("keydown", (event) => {
  if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
  event.preventDefault();
  openCompanyPickerMenu();
  const items = [...companyPickerMenu.querySelectorAll(".company-picker-option")];
  (items.find((item) => item.dataset.value === companyEntrySelect.value) || items[0])?.focus();
});
companyPickerMenu.addEventListener("click", (event) => {
  const item = event.target.closest(".company-picker-option");
  if (!item) return;
  companyEntrySelect.value = item.dataset.value;
  companyEntrySelect.dispatchEvent(new Event("change", { bubbles: true }));
  companyPickerTrigger.focus();
});
companyPickerMenu.addEventListener("keydown", (event) => {
  const items = [...companyPickerMenu.querySelectorAll(".company-picker-option")];
  const index = items.indexOf(document.activeElement);
  if (event.key === "Escape") {
    event.preventDefault();
    closeCompanyPickerMenu();
    companyPickerTrigger.focus();
  } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
      : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  } else if (event.key === "Tab") closeCompanyPickerMenu();
});
document.addEventListener("pointerdown", (event) => {
  if (!event.target.closest(".company-picker-control")) closeCompanyPickerMenu();
});
document.getElementById("company-delete-close").addEventListener("click", () => companyDeleteDialog.close());
companyDeleteDialog.addEventListener("cancel", (event) => {
  if (companyDeletionInProgress) event.preventDefault();
});
document.getElementById("company-delete-rows").addEventListener("click", (event) => {
  const button = event.target.closest("[data-company-delete-id]");
  if (button) void handleCompanyDeletion(button.dataset.companyDeleteId, button);
});
companyEntryForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const user = currentUser;
  const admin = activeBusinessAdminMode;
  if (!user || !stopCompanyChoices || companyView.hidden || companyEntryButton.disabled) return;
  const selected = companyEntrySelect.value;
  const shift = workContext?.shift || entryShift.value;
  const name = companyEntryName.value.trim();
  companyEntryError.textContent = "";
  if (!workContext && !shiftMayStart(shift)) {
    companyEntryError.textContent = shift === "Día" ? "El turno Día solo puede iniciarse entre 07:00 y 18:59." : "El turno Noche solo puede iniciarse entre 19:00 y 06:59.";
    return;
  }
  companyEntrySelect.disabled = entryShift.disabled = companyEntryButton.disabled = true;
  companyPickerTrigger.disabled = true;
  try {
    let company = companyChoices.find((item) => item.id === selected);
    if (selected === "__create__") {
      if (!admin) return;
      if (!navigator.onLine) {
        companyEntryError.textContent = "Conéctate a internet para crear la empresa.";
        return;
      }
      if (!name) {
        companyEntryError.textContent = "Escribe el nombre de la empresa.";
        return;
      }
      const quotaRef = doc(db, "companyLimits", "registration");
      const companyRef = doc(collection(db, "companies"));
      const requestRef = doc(collection(db, "companyRequests"));
      let outcome = "created";
      await runTransaction(db, async (tx) => {
        const quotaSnapshot = await tx.get(quotaRef);
        if (!quotaSnapshot.exists()) throw new Error("company-quota-not-ready");
        const quota = quotaSnapshot.data();
        if (!isRootAdmin(user) && quota.count >= 2) {
          outcome = "requested";
          tx.set(requestRef, {
            name,
            requestedBy: user.uid,
            requestedByEmail: user.email || "",
            status: "pending",
            requestedAt: serverTimestamp()
          });
          return;
        }
        tx.set(companyRef, {
          name, createdBy: user.uid, createdAt: serverTimestamp(), updatedAt: serverTimestamp()
        });
        tx.update(quotaRef, {
          count: quota.count + 1,
          lastCompanyId: companyRef.id,
          updatedBy: user.uid,
          updatedAt: serverTimestamp()
        });
      });
      if (outcome === "requested") {
        companyEntrySelect.value = "";
        companyEntryName.value = "";
        companyEntryError.textContent = "";
        updateCompanyEntry();
        showToast("Solicitud enviada al propietario de Fabimar para su autorización.");
        return;
      }
      company = { id: companyRef.id, name };
      if (!companyChoices.some((item) => item.id === company.id)) companyChoices.push(company);
    }
    if (company && currentUser?.uid === user.uid && stopCompanyChoices && !companyView.hidden && activeBusinessAdminMode === admin) {
      workContext = workContext || readWorkContext(user.uid) || { shift, date: shiftWorkDate(shift) };
      try {
        localStorage.setItem(workContextKey(user.uid), JSON.stringify(workContext));
      } catch (error) {
        console.warn("No se pudo guardar la jornada en este navegador", error);
      }
      startBusinessViews(user, admin, company);
    }
  } catch (error) {
    console.error("No se pudo crear la empresa", error);
    companyEntryError.textContent = error.message === "company-quota-not-ready"
      ? "El propietario debe inicializar el registro de empresas antes de continuar."
      : "No se pudo registrar la empresa. Revisa la conexión e inténtalo otra vez.";
  } finally {
    companyEntrySelect.disabled = false;
    companyPickerTrigger.disabled = false;
    entryShift.disabled = Boolean(workContext);
    updateCompanyEntry();
  }
});
document.getElementById("company-sign-out").addEventListener("click", () => signOut(auth));

function timestampMillis(value) {
  if (value?.toMillis) return value.toMillis();
  if (value instanceof Date) return value.getTime();
  return 0;
}

onAuthStateChanged(auth, (user) => {
  if (currentUser && currentUser.uid !== user?.uid) {
    try { localStorage.removeItem(workContextKey(currentUser.uid)); }
    catch (error) { console.warn("No se pudo limpiar la jornada guardada", error); }
  }
  if (!user && currentUser) {
    try { localStorage.removeItem(workContextKey(currentUser.uid)); } catch { /* Session can still end. */ }
  }
  workContext = user ? readWorkContext(user.uid) : null;
  currentUser = user;
  currentAccess = null;
  if (accessUnsubscribe) accessUnsubscribe();
  accessUnsubscribe = null;
  stopBusinessViews();
  if (!user) {
    showOnly("auth");
    document.getElementById("admin-nav").hidden = true;
    return;
  }
  if (isAdmin(user)) {
    startBusinessViews(user, true);
    return;
  }
  showAccess("pending", true);
  accessUnsubscribe = listenWithRetry(doc(db, "userAccess", user.uid), (snapshot) => {
    if (!snapshot.exists()) {
      currentAccess = null;
      showAccess("missing", true);
      getDocFromServer(doc(db, "deletedUserIds", user.uid)).then((marker) => {
        if (currentUser?.uid === user.uid && marker.exists()) showAccess("deleted");
      }).catch((error) => console.warn("No se pudo verificar el bloqueo de la cuenta", error));
      return;
    }
    currentAccess = snapshot.data();
    document.getElementById("request-access").hidden = true;
    if (currentAccess.status !== "approved") {
      showAccess(currentAccess.status || "pending");
      return;
    }
    if (currentAccess.mustChangePassword === true) {
      stopBusinessViews();
      showOnly("password");
      return;
    }
    startBusinessViews(user, isAdmin(user));
  }, (error) => {
    console.error("No se pudo verificar el acceso", error);
    showAccess("pending");
    document.getElementById("access-message").textContent = error?.code === "resource-exhausted"
      ? "Firestore agotó la cuota diaria de lecturas. El estado de acceso se volverá a consultar automáticamente."
      : "No se pudo comprobar el estado. Revisa la conexión y vuelve a intentarlo.";
  });
});

document.getElementById("sign-out").addEventListener("click", () => signOut(auth));
const accountButton = document.getElementById("user-avatar");
const accountMenu = document.getElementById("account-menu");
const accountSignOut = document.getElementById("account-sign-out");

function setAccountMenu(open) {
  accountMenu.hidden = !open;
  accountButton.setAttribute("aria-expanded", String(open));
  if (open) accountSignOut.focus();
}

accountButton.addEventListener("click", () => setAccountMenu(accountMenu.hidden));
document.addEventListener("click", (event) => {
  if (!accountButton.contains(event.target) && !accountMenu.contains(event.target)) setAccountMenu(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !accountMenu.hidden) {
    setAccountMenu(false);
    accountButton.focus();
  }
});
accountSignOut.addEventListener("click", async () => {
  setAccountMenu(false);
  try {
    await signOut(auth);
  } catch {
    accountButton.focus();
    showToast("No se pudo cerrar sesión. Inténtalo otra vez.", true);
  }
});
document.getElementById("change-company").addEventListener("click", () => {
  setAccountMenu(false);
  if (!currentUser || !activeCompany) return;
  const user = currentUser;
  const admin = activeBusinessAdminMode;
  workContext = null;
  try { localStorage.removeItem(workContextKey(user.uid)); } catch { /* Selection still resets in memory. */ }
  stopBusinessViews();
  startBusinessViews(user, admin);
});
document.getElementById("access-sign-out").addEventListener("click", () => signOut(auth));
document.getElementById("password-change-sign-out").addEventListener("click", () => signOut(auth));

function toggleAuthPanel(panel) {
  const login = panel === "login";
  const register = panel === "register";
  loginForm.hidden = !login;
  registerForm.hidden = !register;
  recoveryForm.hidden = panel !== "recovery";
  document.getElementById("show-register").hidden = !login;
  document.getElementById("show-recovery").hidden = !login;
  document.getElementById("auth-view").classList.toggle("auth-register-mode", !login);
  if (panel === "register") document.getElementById("register-name").focus();
  else if (panel === "recovery") document.getElementById("recovery-email").focus();
  else document.getElementById("login-email").focus();
}

document.getElementById("show-register").addEventListener("click", () => toggleAuthPanel("register"));
document.getElementById("show-login").addEventListener("click", () => toggleAuthPanel("login"));
document.getElementById("show-recovery").addEventListener("click", () => toggleAuthPanel("recovery"));
document.getElementById("recovery-back").addEventListener("click", () => toggleAuthPanel("login"));

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  loginError.textContent = "";
  const button = loginForm.querySelector("button[type=submit]");
  button.disabled = true;
  button.textContent = "Ingresando…";
  const values = new FormData(loginForm);
  try {
    await signInWithEmailAndPassword(auth, String(values.get("email")).trim().toLowerCase(), String(values.get("password")));
    loginForm.reset();
  } catch (error) {
    const messages = {
      "auth/invalid-credential": "Correo o contraseña incorrectos.",
      "auth/user-not-found": "No encontramos una cuenta con ese correo.",
      "auth/wrong-password": "La contraseña no es correcta.",
      "auth/too-many-requests": "Demasiados intentos. Espera un momento y vuelve a probar.",
      "auth/network-request-failed": "No hay conexión. Revisa tu red e inténtalo otra vez."
    };
    loginError.textContent = messages[error?.code] || "No se pudo iniciar sesión. Verifica tus datos e inténtalo de nuevo.";
  } finally {
    button.disabled = false;
    button.innerHTML = 'Ingresar <span aria-hidden="true">↗</span>';
  }
});

registerForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const errorBox = document.getElementById("register-error");
  errorBox.textContent = "";
  const button = registerForm.querySelector("button[type=submit]");
  const values = new FormData(registerForm);
  const name = String(values.get("name") || "").trim();
  const localPart = String(values.get("localPart") || "").trim().toLowerCase();
  const password = String(values.get("password") || "");
  const confirmation = String(values.get("confirm") || "");
  if (!/^[a-z0-9._-]{1,64}$/.test(localPart) || localPart.startsWith(".") || localPart.endsWith(".") || localPart.includes("..")) {
    errorBox.textContent = "Usa solo letras, números, punto, guion o guion bajo antes del dominio.";
    return;
  }
  if (name.length < 2 || name.length > 80) {
    errorBox.textContent = "Ingresa tu nombre completo.";
    return;
  }
  if (password.length < 8 || password !== confirmation) {
    errorBox.textContent = password !== confirmation ? "Las contraseñas no coinciden." : "La contraseña debe tener al menos 8 caracteres.";
    return;
  }
  button.disabled = true;
  button.textContent = "Enviando…";
  try {
    const email = localPart + EMPLOYEE_DOMAIN;
    const credential = await createUserWithEmailAndPassword(auth, email, password);
    await updateProfile(credential.user, { displayName: name });
    await setDoc(doc(db, "userAccess", credential.user.uid),
      { uid: credential.user.uid, email, name, status: "pending", createdAt: serverTimestamp(), updatedAt: serverTimestamp() }
    );
    registerForm.reset();
    showToast("Solicitud enviada. Espera la aprobación del administrador.");
  } catch (error) {
    const messages = {
      "auth/email-already-in-use": "Este correo ya tiene una cuenta. Intenta ingresar.",
      "auth/weak-password": "La contraseña debe tener al menos 8 caracteres.",
      "auth/invalid-email": "El usuario de correo no es válido.",
      "auth/network-request-failed": "No hay conexión. Vuelve a intentarlo."
    };
    errorBox.textContent = messages[error?.code] || (error?.code === "permission-denied"
      ? "No se pudo crear la solicitud. Contacta al administrador."
      : "No se pudo crear la cuenta. Revisa los datos e inténtalo de nuevo.");
  } finally {
    button.disabled = false;
    button.textContent = "Enviar solicitud de aprobación";
  }
});

document.getElementById("request-access").addEventListener("click", async () => {
  if (!currentUser) return;
  try {
    await setDoc(doc(db, "userAccess", currentUser.uid), {
      uid: currentUser.uid,
      email: currentUser.email || "",
      name: currentUser.displayName || (currentUser.email || "Usuario").split("@")[0],
      status: "pending",
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });
    showToast("Solicitud enviada para aprobación.");
  } catch (error) {
    console.error("No se pudo solicitar acceso", error);
    showToast("No se pudo enviar la solicitud. Usa una cuenta @favimaravance.com.", true);
  }
});

recoveryForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const errorBox = document.getElementById("recovery-error");
  errorBox.textContent = "";
  const email = String(new FormData(recoveryForm).get("email") || "").trim().toLowerCase();
  if (!email.endsWith(EMPLOYEE_DOMAIN) || !/^[^\s@]+@favimaravance\.com$/.test(email)) {
    errorBox.textContent = "Ingresa un correo @favimaravance.com.";
    return;
  }
  const button = recoveryForm.querySelector("button[type=submit]");
  button.disabled = true;
  button.textContent = "Enviando…";
  try {
    await sendPasswordResetEmail(auth, email);
    recoveryForm.reset();
    errorBox.textContent = "Si el correo corresponde a una cuenta activa, recibirás un enlace para restablecer la contraseña.";
    errorBox.classList.add("success-message");
  } catch (error) {
    if (error?.code === "auth/user-not-found") {
      errorBox.textContent = "Si el correo corresponde a una cuenta activa, recibirás un enlace para restablecer la contraseña.";
      errorBox.classList.add("success-message");
    } else {
      errorBox.textContent = error?.code === "auth/operation-not-allowed"
        ? "La recuperación no está habilitada. Contacta al administrador."
        : "No se pudo enviar el enlace. Revisa la conexión e inténtalo de nuevo.";
      console.warn("No se pudo enviar el enlace de recuperación", error?.code || error);
    }
  } finally {
    button.disabled = false;
    button.innerHTML = 'Enviar enlace <span aria-hidden="true">↗</span>';
  }
});

passwordChangeForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const errorBox = document.getElementById("password-change-error");
  errorBox.textContent = "";
  const newPassword = document.getElementById("new-password").value;
  const confirmation = document.getElementById("new-password-confirm").value;
  const button = passwordChangeForm.querySelector("button[type=submit]");
  if (newPassword.length < 8 || newPassword !== confirmation) {
    errorBox.textContent = newPassword !== confirmation ? "Las contraseñas no coinciden." : "Usa al menos 8 caracteres.";
    return;
  }
  button.disabled = true;
  button.textContent = "Actualizando…";
  try {
    if (!currentUser) throw new Error("No hay una sesión activa.");
    await updatePassword(currentUser, newPassword);
    await updateDoc(doc(db, "userAccess", currentUser.uid), {
      mustChangePassword: false,
      updatedAt: serverTimestamp()
    });
    passwordChangeForm.reset();
    showToast("Contraseña actualizada.");
  } catch (error) {
    console.error("No se pudo cambiar la contraseña", error);
    errorBox.textContent = error?.code === "auth/weak-password"
      ? "La nueva contraseña no cumple los requisitos."
      : "No se pudo guardar. Vuelve a iniciar sesión e inténtalo otra vez.";
  } finally {
    button.disabled = false;
    button.innerHTML = 'Guardar nueva contraseña <span aria-hidden="true">↗</span>';
  }
});

function periodRecords() {
  const mode = document.getElementById("period-filter").value;
  const today = dateInZone();
  if (mode === "all") return records;
  if (mode === "today") return records.filter((item) => item.date === today);
  if (mode === "month") return records.filter((item) => String(item.date).slice(0, 7) === today.slice(0, 7));
  const start = new Date(today + "T12:00:00");
  start.setDate(start.getDate() - 6);
  return records.filter((item) => item.date >= dateInZone(start) && item.date <= today);
}

function renderAll() {
  const filtered = periodRecords();
  const received = filtered.reduce((sum, item) => sum + (Number(item.receivedKg) || 0), 0);
  const processed = filtered.reduce((sum, item) => sum + (Number(item.processedKg) || 0), 0);
  const progress = received > 0 ? Math.min(100, Math.round(processed / received * 100)) : 0;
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
  renderWeekChart();
  document.getElementById("dashboard-rows").innerHTML = tableRows(filtered.slice(0, 7));
  renderRecordsTable();
}

function tableRows(items) {
  if (!items.length) return '<tr><td class="empty-row" colspan="7">Todavía no hay registros en este periodo.</td></tr>';
  return items.map((item) => {
    const received = Number(item.receivedKg) || 0;
    const processed = Number(item.processedKg) || 0;
    const percent = received > 0 ? Math.min(100, Math.round(processed / received * 100)) : 0;
    const canEdit = item.createdBy === currentUser?.uid || isRootAdmin();
    const actions = canEdit ? '<td><div class="row-actions"><button class="row-action" data-action="edit" data-id="' + escapeHtml(item.id) + '" title="Editar" aria-label="Editar registro">✎</button></div></td>' : '<td></td>';
    return '<tr><td class="lot-cell"><span class="lot-badge">L</span>' + escapeHtml(item.lot || "Sin lote") + '</td>' +
      '<td>' + escapeHtml(dateLabel(item.date, { day: "2-digit", month: "short" })) + '</td>' +
      '<td>' + escapeHtml(item.shift || "—") + '</td><td>' + escapeHtml(item.operator || "—") + '</td>' +
      '<td class="weight-cell">' + number(received, 1) + ' kg</td><td class="weight-cell">' + number(processed, 1) + ' kg</td>' +
      '<td class="progress-cell"><div class="table-progress"><span class="table-progress-track"><span style="width:' + percent + '%"></span></span><small>' + percent + '%</small></div></td>' + actions + '</tr>';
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
    const height = day.value > 0 ? Math.max(5, day.value / max * 100) : 3;
    const label = new Intl.DateTimeFormat("es-EC", { timeZone: zone, weekday: "short" }).format(new Date(day.iso + "T12:00:00")).replace(".", "");
    return '<div class="chart-day' + (day.iso === today ? " is-today" : "") + '"><div class="chart-column"><span class="chart-bar' + (day.iso === today ? " is-today" : "") + '" style="height:' + height + '%" data-value="' + number(day.value, 1) + ' kg"></span></div><span>' + escapeHtml(label.slice(0, 3)) + '</span></div>';
  }).join("");
}

function renderRecordsTable() {
  if (!document.getElementById("table-search")) return;
  const search = document.getElementById("table-search").value.trim().toLocaleLowerCase("es-EC");
  const visible = periodRecords().filter((item) => (String(item.lot || "") + " " + String(item.operator || "")).toLocaleLowerCase("es-EC").includes(search));
  document.getElementById("records-rows").innerHTML = tableRows(visible);
  document.getElementById("record-count").textContent = visible.length + (visible.length === 1 ? " registro" : " registros");
}

document.getElementById("period-filter").addEventListener("change", renderAll);
document.getElementById("table-search").addEventListener("input", renderRecordsTable);

function setView(name) {
  const allowed = ["dashboard", "records", "nomina", "weighings", "consultation", "events", "recovery", "admin"];
  const view = allowed.includes(name)
    && (name !== "admin" || isRootAdmin())
    && (name !== "events" || isAdmin())
    && (name !== "recovery" || isRootAdmin())
    ? name : "dashboard";
  for (const key of allowed) {
    const section = document.getElementById("view-" + key);
    if (section) section.hidden = key !== view;
  }
  document.querySelectorAll(".nav-link").forEach((button) => button.classList.toggle("active", button.dataset.view === view));
  const labels = { dashboard: "Resumen", records: "Registros de proceso", nomina: "NOMINA", weighings: "Pesadas", consultation: "Registros", events: "Eventos", recovery: "Recuperación", admin: "Administración" };
  document.getElementById("breadcrumb-current").textContent = labels[view];
  document.dispatchEvent(new CustomEvent("fabimar:view", { detail: { view } }));
  if (view === "records") renderRecordsTable();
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
}

document.querySelectorAll("[data-new-record]").forEach((button) => button.addEventListener("click", () => openRecordDialog()));
document.getElementById("close-dialog").addEventListener("click", () => recordDialog.close());
document.getElementById("cancel-dialog").addEventListener("click", () => recordDialog.close());
recordDialog.addEventListener("click", (event) => { if (event.target === recordDialog) recordDialog.close(); });

recordForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!activeCompany || !currentUser) return;
  recordError.textContent = "";
  const values = new FormData(recordForm);
  const receivedKg = Number(values.get("receivedKg"));
  const processedKg = Number(values.get("processedKg"));
  if (!(receivedKg > 0) || processedKg < 0 || processedKg > receivedKg) {
    recordError.textContent = "Revisa los pesos. El peso descabezado no puede superar lo recibido.";
    return;
  }
  const payload = {
    lot: String(values.get("lot")).trim(), date: String(values.get("date")), shift: String(values.get("shift")),
    operator: String(values.get("operator")).trim(), receivedKg, processedKg, note: String(values.get("note") || "").trim()
  };
  const button = document.getElementById("save-record");
  button.disabled = true;
  try {
    if (editId) {
      await updateDoc(doc(db, "registros", editId), { ...payload, updatedAt: serverTimestamp() });
      showToast("Registro actualizado.");
    } else {
      await addDoc(collection(db, "registros"), { ...payload, companyId: activeCompany.id, createdBy: currentUser.uid, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
      showToast("Registro guardado.");
    }
    recordDialog.close();
  } catch (error) {
    console.error("No se pudo guardar el registro", error);
    recordError.textContent = "No se pudo guardar. Comprueba el acceso y vuelve a intentarlo.";
  } finally {
    button.disabled = false;
  }
});

document.getElementById("records-rows").addEventListener("click", (event) => {
  const button = event.target.closest('[data-action="edit"]');
  const item = records.find((record) => record.id === button?.dataset.id);
  if (item) openRecordDialog(item);
});

document.getElementById("export-csv").addEventListener("click", () => {
  const rows = periodRecords();
  if (!rows.length) return showToast("No hay registros para exportar.", true);
  const columns = ["Lote", "Fecha", "Turno", "Responsable", "Kg recibidos", "Kg descabezados", "Nota"];
  const csv = [columns, ...rows.map((item) => [item.lot, item.date, item.shift, item.operator, item.receivedKg, item.processedKg, item.note || ""])]
    .map((row) => row.map((value) => '"' + String(value ?? "").replace(/"/g, '""') + '"').join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "avance-descabezado-" + dateInZone() + ".csv";
  anchor.click();
  URL.revokeObjectURL(url);
});

