import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  createUserWithEmailAndPassword,
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut,
  updateProfile
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import {
  addDoc,
  collection,
  doc,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";
import { mountWorkflow } from "./workflow.js?v=recuperacion-pesadas";
import { getFunctions, httpsCallable } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-functions.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = initializeFirestore(app, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
}, "fabimaravance");
const functions = getFunctions(app, "southamerica-west1");
const zone = "America/Guayaquil";
const ADMIN_EMAIL = "jefferson@jeffersonapptic.com";
const EMPLOYEE_DOMAIN = "@favimaravance.com";
const authView = document.getElementById("auth-view");
const appView = document.getElementById("app-view");
const companyView = document.getElementById("company-view");
const companyEntryForm = document.getElementById("company-entry-form");
const companyEntrySelect = document.getElementById("entry-company");
const companyEntryName = document.getElementById("entry-company-name");
const entryShift = document.getElementById("entry-shift");
const companyEntryButton = document.getElementById("enter-company");
const companyEntryError = document.getElementById("entry-company-error");
const defaultCompany = { id: "zhonglian", name: "Zhonglian" };
let activeCompany = null;
let workContext = null;
const workContextKey = (uid) => `fabimar:jornada:${uid}`;

function readWorkContext(uid) {
  try {
    const saved = JSON.parse(localStorage.getItem(workContextKey(uid)));
    if (["Día", "Noche"].includes(saved?.shift) && /^\d{4}-\d{2}-\d{2}$/.test(saved.date)) return saved;
  } catch (error) {
    console.warn("No se pudo recuperar la jornada", error);
  }
  return null;
}
let companyChoices = [];
let stopCompanyChoices = null;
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
  stopCompanyChoices = null;
  activeCompany = null;
  if (recordDialog.open) recordDialog.close();
  workflowStop = null;
  activeBusinessAdminMode = null;
  recordUnsubscribe = null;
  records = [];
  document.getElementById("records-rows").replaceChildren();
  document.getElementById("dashboard-rows").replaceChildren();
  ["nomina-rows", "weigh-employee-rows", "weighing-entry-rows", "session-history-rows", "user-access-rows", "password-reset-rows", "consultation-rows"]
    .forEach((id) => document.getElementById(id)?.replaceChildren());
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
    missing: ["Solicita acceso", "Esta cuenta aún no tiene una solicitud de acceso registrada."]
  }[status] || ["Acceso restringido", "El administrador debe habilitar esta cuenta para continuar."];
  title.textContent = content[0];
  message.textContent = content[1];
}

function showCompanyPicker(user, admin) {
  showOnly("company");
  entryShift.value = workContext?.shift || "Día";
  entryShift.disabled = Boolean(workContext);
  companyEntryName.value = "";
  companyEntryError.textContent = "";
  companyEntrySelect.replaceChildren(new Option("Selecciona una empresa", ""));
  companyChoices = [];
  updateCompanyEntry();
  const ref = collection(db, "companies");
  stopCompanyChoices = onSnapshot(ref, (snapshot) => {
    const previous = companyEntrySelect.value;
    const others = snapshot.docs.filter((item) => item.id !== defaultCompany.id)
      .map((item) => ({ id: item.id, name: item.data().name }))
      .sort((a, b) => a.name.localeCompare(b.name, "es"));
    companyChoices = [defaultCompany, ...others];
    companyEntrySelect.replaceChildren(new Option("Selecciona una empresa", ""));
    companyChoices.forEach(({ id, name }) => companyEntrySelect.add(new Option(name, id)));
    if (admin) companyEntrySelect.add(new Option("Crear nueva empresa…", "__create__"));
    if ([...companyEntrySelect.options].some((item) => item.value === previous)) companyEntrySelect.value = previous;
    updateCompanyEntry();
  }, () => { companyEntryError.textContent = "No se pudieron cargar las empresas. Recarga la página para reintentar."; });
  const defaultRef = doc(db, "companies", defaultCompany.id);
  if (admin && navigator.onLine) void runTransaction(db, async (tx) => {
    if (!(await tx.get(defaultRef)).exists()) tx.set(defaultRef, {
      name: defaultCompany.name, createdBy: user.uid, createdAt: serverTimestamp(), updatedAt: serverTimestamp()
    });
  }).catch((error) => console.warn("No se pudo confirmar la empresa predeterminada", error.code));
}

function updateCompanyEntry() {
  const creating = companyEntrySelect.value === "__create__";
  companyEntryName.hidden = !creating;
  companyEntryName.labels[0].hidden = !creating;
  companyEntryName.required = creating;
  companyEntryButton.textContent = creating ? "Crear y entrar" : "Entrar";
  companyEntryButton.disabled = !companyEntrySelect.value;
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
  document.getElementById("recovery-nav").hidden = !admin;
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
  document.getElementById("sync-status").innerHTML = "<i></i> Conectando";
  recordUnsubscribe = onSnapshot(recordsQuery, (snapshot) => {
    records = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }))
      .filter((item) => (item.companyId ?? defaultCompany.id) === companyId)
      .sort((a, b) => timestampMillis(b.createdAt) - timestampMillis(a.createdAt));
    document.getElementById("sync-status").classList.remove("offline");
    document.getElementById("sync-status").innerHTML = "<i></i> En vivo";
    renderAll();
  }, (error) => {
    console.error("No se pudo leer la bitácora", error);
    document.getElementById("sync-status").classList.add("offline");
    document.getElementById("sync-status").innerHTML = "<i></i> Sin conexión";
    showToast("No se pudo cargar la bitácora. Comprueba el acceso de esta cuenta.", true);
  });
}

companyEntrySelect.addEventListener("change", updateCompanyEntry);
companyEntryForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const user = currentUser;
  const admin = activeBusinessAdminMode;
  if (!user || !stopCompanyChoices || companyView.hidden || companyEntryButton.disabled) return;
  const selected = companyEntrySelect.value;
  const shift = workContext?.shift || entryShift.value;
  const name = companyEntryName.value.trim();
  companyEntryError.textContent = "";
  companyEntrySelect.disabled = entryShift.disabled = companyEntryButton.disabled = true;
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
      const ref = await addDoc(collection(db, "companies"), {
        name, createdBy: user.uid, createdAt: serverTimestamp(), updatedAt: serverTimestamp()
      });
      company = { id: ref.id, name };
    }
    if (company && currentUser?.uid === user.uid && stopCompanyChoices && !companyView.hidden && activeBusinessAdminMode === admin) {
      workContext = workContext || readWorkContext(user.uid) || { shift, date: dateInZone() };
      try {
        localStorage.setItem(workContextKey(user.uid), JSON.stringify(workContext));
      } catch (error) {
        console.warn("No se pudo guardar la jornada en este navegador", error);
      }
      startBusinessViews(user, admin, company);
    }
  } catch (error) {
    console.error("No se pudo crear la empresa", error);
    companyEntryError.textContent = "No se pudo crear la empresa. Revisa la conexión e inténtalo otra vez.";
  } finally {
    companyEntrySelect.disabled = false;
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
  accessUnsubscribe = onSnapshot(doc(db, "userAccess", user.uid), (snapshot) => {
    if (!snapshot.exists()) {
      currentAccess = null;
      showAccess("missing", true);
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
    document.getElementById("access-message").textContent = "No se pudo comprobar el estado. Revisa la conexión y vuelve a iniciar sesión.";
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
    const requestPasswordRecovery = httpsCallable(functions, "requestPasswordRecovery");
    const result = await requestPasswordRecovery({ email });
    recoveryForm.reset();
    errorBox.textContent = result.data?.message || "Solicitud registrada. El administrador revisará el acceso.";
    errorBox.classList.add("success-message");
  } catch (error) {
    // The same response avoids disclosing whether an email has an account or a previous request.
    errorBox.textContent = error?.code === "functions/not-found"
      ? "La recuperación segura aún no está habilitada en el servidor. Contacta al administrador."
      : "Si el correo corresponde a una cuenta, el administrador revisará la solicitud.";
    errorBox.classList.add("success-message");
    console.warn("La solicitud de recuperación no se pudo escribir", error?.code || error);
  } finally {
    button.disabled = false;
    button.innerHTML = 'Enviar solicitud <span aria-hidden="true">↗</span>';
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
    const completeTemporaryPasswordChange = httpsCallable(functions, "completeTemporaryPasswordChange");
    await completeTemporaryPasswordChange({ newPassword });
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
  const view = allowed.includes(name) && (name !== "admin" || isRootAdmin()) && (!["events", "recovery"].includes(name) || isAdmin()) ? name : "dashboard";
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


