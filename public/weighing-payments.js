import {
  addDoc, collection, doc, getDocFromServer, getDocsFromServer,
  onSnapshot, query, serverTimestamp, where, writeBatch
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { firestoreRetryDelay } from "./firestore-retry.js?v=fabimarapp-20261216a";

export function mountPayments({ db, user, workDate, admin, on, getSessions, getEmployees, getEntries, getRateRange, getCompanyName, dateLabel, escapeHtml, toast, onRateChange }) {
  const get = (id) => document.getElementById(id);
  const filter = get("daily-session-filter");
  filter.value = "";
  const panel = get("daily-payments");
  const rateButton = get("daily-rate-button");
  const searchButton = get("pay-search-button");
  const rateDialog = get("daily-rate-dialog");
  const searchDialog = get("pay-search-dialog");
  const rateForm = get("daily-rate-form");
  const searchForm = get("pay-search-form");
  const rateInput = get("daily-rate-input");
  panel.hidden = rateButton.hidden = searchButton.hidden = !admin;
  rateDialog.hidden = !admin;
  if (!admin) return { render() {}, stop() {}, getRate() { return null; } };

  const rateDoc = (date) => doc(db, "weighingRates", date);
  const receipts = (date) => collection(db, "weighingPayments", date, "receipts");
  const currencyDigits = new Intl.NumberFormat("es-EC", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const money = (cents) => cents == null ? "—" : "$ " + currencyDigits.format(cents / 100);
  let rateDigits = "";
  let exportData;
  const exportButtons = [get("daily-pay-xlsx")];
  const pounds = (weight) => new Intl.NumberFormat("es-EC", { maximumFractionDigits: 2 }).format(weight);
  let rate;
  let paid;
  let active = true;
  let rateReadStatus = "";
  let paymentReadStatus = "";

  function listenWithRetry(reference, handleSnapshot, handleError) {
    let unsubscribe = null;
    let retryTimer = null;
    let stopped = false;
    let previousDelayMs = 0;
    function subscribe() {
      if (stopped || !active) return;
      unsubscribe = onSnapshot(reference, { includeMetadataChanges: true }, (snapshot) => {
        if (!snapshot.metadata?.fromCache) previousDelayMs = 0;
        handleSnapshot(snapshot);
      }, (error) => {
        unsubscribe = null;
        handleError?.(error);
        const delay = firestoreRetryDelay(error, previousDelayMs);
        if (error?.code === "resource-exhausted") previousDelayMs = 0;
        else if (delay) previousDelayMs = delay;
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

  function readProblem(error, subject) {
    if (error?.code === "resource-exhausted") return `La cuota diaria de Firestore se agotó. ${subject} se volverá a consultar después del restablecimiento.`;
    if (error?.code === "permission-denied") return `Esta cuenta no tiene permiso para consultar ${subject}.`;
    return `No se pudo actualizar ${subject}. Se conserva la información guardada y se reintentará automáticamente.`;
  }

  function paymentsById(snapshot) {
    const result = new Map();
    for (const receipt of snapshot.docs) {
      const { employeeId, cents } = receipt.data();
      result.set(employeeId, (result.get(employeeId) || 0) + cents);
    }
    return result;
  }

  function summarize(entries, rate, paid, selectedPerson = null) {
    const rows = new Map();
    const profiles = new Map(getEmployees().map((item) => [item.id, item]));
    if (selectedPerson) profiles.set(selectedPerson.id, selectedPerson);
    for (const entry of entries) {
      const id = entry.employeeId;
      if (!id) continue;
      const current = profiles.get(id) || entry;
      const name = [current.nombres, current.apellidos].filter(Boolean).join(" ");
      if (!rows.has(id)) rows.set(id, { id, name, cedula: current.cedula, weight: 0, paid: paid?.get(id) ?? (paid ? 0 : null), aliases: new Set() });
      const row = rows.get(id);
      row.weight += Number(entry.netLb) || 0;
      row.aliases.add([entry.nombres, entry.apellidos, entry.cedula].join(" "));
    }
    for (const [id, amount] of paid ?? []) {
      if (rows.has(id)) continue;
      const profile = profiles.get(id);
      const name = profile ? [profile.nombres, profile.apellidos].filter(Boolean).join(" ") : id;
      rows.set(id, { id, name, cedula: profile?.cedula, weight: 0, paid: amount, aliases: new Set() });
    }
    return [...rows.values()].map((row) => {
      const due = rate == null ? null : Math.round(row.weight * rate);
      return { ...row, due, balance: due == null || row.paid == null ? null : due - row.paid };
    }).sort((a, b) => a.name.localeCompare(b.name, "es"));
  }

  function render() {
    if (!active) return;
    get("daily-rate-label").textContent = rate == null ? "Tarifa sin definir" : money(rate) + "/lb";
    const selected = filter.value;
    const sessions = getSessions().filter((session) => session.fecha === workDate && session.status === "closed" && !session.removed
      && (!selected || selected === session.id));
    const batches = sessions.map((session) => getEntries(session.id));
    const status = get("daily-pay-status");
    const body = get("daily-pay-rows");
    const foot = get("daily-pay-total");
    foot.replaceChildren();
    exportData = null;
    exportButtons.forEach((button) => { button.disabled = true; });
    if (batches.some((entries) => !Array.isArray(entries))) {
      status.textContent = ["El detalle de las pesadas aún no está disponible.", rateReadStatus, paymentReadStatus].filter(Boolean).join(" ");
      body.replaceChildren();
      return;
    }
    const rows = summarize(batches.flat(), rate, selected ? null : paid);
    const statusMessage = selected ? "Importe de la pesada seleccionada. Para registrar pagos, muestra todas las pesadas."
      : rows.length ? "Importes calculados con pesadas cerradas." : "Todavía no hay pesadas cerradas.";
    status.textContent = [statusMessage, rateReadStatus, paymentReadStatus].filter(Boolean).join(" ");
    const payable = !selected && paid && rate != null;
    body.innerHTML = rows.map((row) => {
      const action = payable && row.balance > 0
        ? `<button class="row-action" type="button" data-pay-id="${escapeHtml(row.id)}">Registrar pago</button>` : "";
      return `<tr><td>${escapeHtml(row.name)}<small class="owner-note">${escapeHtml(row.id)}</small></td><td>${pounds(row.weight)}</td><td>${money(row.due)}</td><td>${money(row.paid)}</td><td>${money(row.balance)}</td><td>${action}</td></tr>`;
    }).join("");
    const total = (key) => rows.every((row) => row[key] != null) ? rows.reduce((sum, row) => sum + row[key], 0) : null;
    if (rows.length) {
      exportData = { rows, totals: ["weight", "due", "paid", "balance"].map(total), rate, date: workDate, selection: filter.selectedOptions[0]?.textContent, creator: user.email || user.uid };
      exportButtons.forEach((button) => { button.disabled = false; });
    }
    if (rows.length) foot.innerHTML = `<tr><th>Total</th><td>${pounds(total("weight"))}</td><td>${money(total("due"))}</td><td>${money(total("paid"))}</td><td>${money(total("balance"))}</td><td></td></tr>`;
  }

  let rateErrorShown = false;
  const stopRate = listenWithRetry(rateDoc(workDate), (snapshot) => {
    rate = snapshot.data()?.cents;
    rateReadStatus = snapshot.metadata?.fromCache ? "Tarifa guardada localmente, pendiente de verificar." : "";
    if (!snapshot.metadata?.fromCache) rateErrorShown = false;
    render();
    onRateChange?.();
  }, (error) => {
    rateReadStatus = readProblem(error, "la tarifa");
    if (!rateErrorShown) toast(rateReadStatus, true);
    rateErrorShown = true;
    render();
  });
  let paymentErrorShown = false;
  const stopReceipts = listenWithRetry(receipts(workDate), (snapshot) => {
    paid = paymentsById(snapshot);
    paymentReadStatus = snapshot.metadata?.fromCache ? "Pagos guardados localmente, pendientes de verificar." : "";
    if (!snapshot.metadata?.fromCache) paymentErrorShown = false;
    render();
  }, (error) => {
    paymentReadStatus = readProblem(error, "los pagos");
    if (!paymentErrorShown) toast(paymentReadStatus, true);
    paymentErrorShown = true;
    render();
  });

  on(rateButton, "click", () => {
    const { from, to } = getRateRange?.() || { from: workDate, to: workDate };
    if (!from || !to || from > to) {
      toast("Elige un rango de fechas válido para aplicar el contador.", true);
      return;
    }
    rateDigits = from === workDate && to === workDate && rate != null ? String(rate) : "";
    rateInput.value = rateDigits ? money(Number(rateDigits)) : "";
    get("daily-rate-range-label").textContent = from === to
      ? `Este valor se aplicará a todas las pesadas del ${dateLabel(from)}.`
      : `Este valor se aplicará a todas las pesadas desde ${dateLabel(from)} hasta ${dateLabel(to)}.`;
    rateDialog.showModal();
  });
  on(rateInput, "input", () => {
    rateDigits = rateInput.value.replace(/[^0-9]/g, "").replace(/^0+(?=\d)/, "");
    rateInput.value = rateDigits ? money(Number(rateDigits)) : "";
    rateInput.setCustomValidity(Number(rateDigits) > 100000 ? "La tarifa máxima es $ 1.000,00 por libra." : "");
  });
  on(rateDialog, "close", () => rateInput.setCustomValidity(""));
  exportButtons.forEach((button, index) => on(button, "click", async () => {
    if (!exportData) return;
    const report = exportData;
    try {
      const { downloadPayments } = await import("./consultation-export.js?v=pagos");
      if (active) await downloadPayments(index === 0 ? "xlsx" : "pdf", report, money, pounds);
    } catch { toast("No se pudo exportar el reporte de pagos.", true); }
  }));
  on(rateForm, "submit", async (event) => {
    event.preventDefault();
    const cents = rateDigits ? Number(rateDigits) : NaN;
    if (!Number.isInteger(cents) || cents < 0 || cents > 100000) return;
    const { from, to } = getRateRange?.() || { from: workDate, to: workDate };
    if (!from || !to || from > to) {
      toast("Elige un rango de fechas válido para aplicar el contador.", true);
      return;
    }
    const sessionsInRange = getSessions().filter((session) => !session.removed && session.status !== "void"
      && session.fecha >= from && session.fecha <= to);
    const dates = [...new Set(sessionsInRange.map((session) => session.fecha))];
    if (workDate >= from && workDate <= to) dates.push(workDate);
    const rateDates = [...new Set(dates)].sort();
    if (!rateDates.length) {
      toast("No hay pesadas en ese período para aplicar el contador.", true);
      return;
    }
    const button = event.submitter;
    button.disabled = true;
    get("daily-rate-range-label").textContent = "Aplicando el contador a todas las pesadas del período…";
    try {
      for (let start = 0; start < rateDates.length; start += 450) {
        const batch = writeBatch(db);
        for (const date of rateDates.slice(start, start + 450)) {
          batch.set(rateDoc(date), { cents, updatedBy: user.uid, updatedAt: serverTimestamp() });
        }
        await batch.commit();
      }
      if (rateDates.includes(workDate)) rate = cents;
      render();
      onRateChange?.({ dates: rateDates, cents });
      rateDialog.close();
      toast(`Contador aplicado a ${sessionsInRange.length} ${sessionsInRange.length === 1 ? "pesada" : "pesadas"} del período.`);
    } catch { toast("No se pudo guardar la tarifa.", true); }
    finally { button.disabled = false; }
  });

  const payDialog = get("record-payment-dialog");
  const paymentForm = get("record-payment-form");
  const amountInput = get("record-payment-amount");
  let payId;
  on(get("daily-pay-rows"), "click", (event) => {
    const button = event.target.closest("[data-pay-id]");
    if (!button) return;
    payId = button.dataset.payId;
    get("record-payment-person").textContent = button.closest("tr").cells[0].firstChild.textContent;
    amountInput.value = "";
    payDialog.showModal();
  });
  on(paymentForm, "submit", async (event) => {
    event.preventDefault();
    const cents = Math.round(amountInput.valueAsNumber * 100);
    if (!payId || !Number.isInteger(cents) || cents < 1 || cents > 1000000000) return;
    const button = event.submitter;
    button.disabled = true;
    try {
      await addDoc(receipts(workDate), { employeeId: payId, cents, createdBy: user.uid, createdAt: serverTimestamp() });
      payDialog.close();
      toast("Pago registrado.");
    } catch { toast("No se pudo registrar el pago.", true); }
    finally { button.disabled = false; }
  });

  let history = [];
  let historyBalance = null;
  let searchRevision = 0;
  const personSearch = get("pay-search-person");
  const personSelect = get("pay-search-id");
  const searchStatus = get("pay-search-status");
  const searchRows = get("pay-search-rows");
  const searchTotal = get("pay-search-total");
  const normalizeSearch = (value) => String(value || "").normalize("NFD").replace(/\p{Diacritic}/gu, "").trim().toLocaleLowerCase("es-EC");

  function renderPersonHistory() {
    const rows = history.filter((row) => row.id === personSelect.value);
    searchRows.innerHTML = rows.map((row) => `<tr><td>${escapeHtml(dateLabel(row.date))}</td><td>${escapeHtml(row.company)}</td><td>${pounds(row.weight)}</td><td>${money(row.due)}</td><td>${money(row.paid)}</td><td>${money(row.balance)}</td></tr>`).join("");
    if (!rows.length && personSelect.value) searchRows.innerHTML = '<tr><td class="empty-row" colspan="6">Esta persona no tiene pesadas ni pagos en el período.</td></tr>';
    searchTotal.textContent = rows.length ? "Saldo del período: " + money(historyBalance) : "";
  }

  function clearPersonHistory(placeholder = "Consulta una persona") {
    history = [];
    historyBalance = null;
    personSelect.replaceChildren(new Option(placeholder, ""));
    personSelect.value = "";
    personSelect.disabled = true;
    searchRows.replaceChildren();
    searchTotal.textContent = "";
  }

  function selectPerson(employee) {
    const name = [employee.nombres, employee.apellidos].filter(Boolean).join(" ").trim() || "Persona";
    personSelect.replaceChildren(new Option(`${name} · ${employee.cedula || "Sin cédula"} · ${employee.id}`, employee.id));
    personSelect.value = employee.id;
    personSelect.disabled = false;
  }

  function findPeople(search) {
    const needle = normalizeSearch(search);
    const people = getEmployees();
    const exact = people.filter((employee) => employee.id.toLocaleLowerCase("es-EC") === needle
      || String(employee.cedula || "") === search.trim()
      || normalizeSearch([employee.nombres, employee.apellidos].filter(Boolean).join(" ")) === needle);
    if (exact.length) return exact;
    const tokens = needle.split(/\s+/).filter(Boolean);
    return people.filter((employee) => {
      const haystack = normalizeSearch([employee.nombres, employee.apellidos, employee.cedula, employee.id].join(" "));
      return tokens.every((token) => haystack.includes(token));
    });
  }

  async function findPersonBySearch(search) {
    const matches = findPeople(search);
    if (matches.length) return matches;
    const value = search.trim();
    if (/^[0-9]{1,20}$/.test(value)) {
      const snapshot = await getDocsFromServer(query(collection(db, "employees"), where("cedula", "==", value)));
      const matchesByCedula = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
      if (matchesByCedula.length) return matchesByCedula;
    }
    if (!value.includes(" ")) {
      const snapshot = await getDocFromServer(doc(db, "employees", value));
      return snapshot.exists() ? [{ id: snapshot.id, ...snapshot.data() }] : [];
    }
    return [];
  }

  async function loadPersonHistory(employee, from, to, revision, submitButton = null) {
    const name = [employee.nombres, employee.apellidos].filter(Boolean).join(" ").trim() || "la persona seleccionada";
    history = [];
    selectPerson(employee);
    renderPersonHistory();
    searchStatus.textContent = `Consultando solo las pesadas y pagos de ${name}…`;
    if (submitButton) submitButton.disabled = true;
    try {
      const sessionsSnapshot = await getDocsFromServer(query(collection(db, "weighingSessions"),
        where("fecha", ">=", from), where("fecha", "<=", to)));
      const sessionsInRange = sessionsSnapshot.docs.map((item) => ({ id: item.id, ...item.data() }))
        .filter((session) => !session.removed && session.status === "closed");
      const days = new Map();
      for (const session of sessionsInRange) {
        if (!days.has(session.fecha)) days.set(session.fecha, []);
        days.get(session.fecha).push(session);
      }
      const results = [];
      let totalBalance = 0;
      let balanceKnown = true;
      let hasUnallocatedDailyPayment = false;
      for (const [date, sessions] of [...days].sort(([a], [b]) => b.localeCompare(a))) {
        if (!active || !searchDialog.open || revision !== searchRevision) return;
        const [rateSnapshot, paidSnapshot] = await Promise.all([
          getDocFromServer(rateDoc(date)),
          getDocsFromServer(query(receipts(date), where("employeeId", "==", employee.id)))
        ]);
        const entriesByCompany = new Map();
        for (let start = 0; start < sessions.length; start += 8) {
          if (!active || !searchDialog.open || revision !== searchRevision) return;
          const snapshots = await Promise.all(sessions.slice(start, start + 8).map((session) =>
            getDocsFromServer(query(collection(db, "weighings", session.id, "entries"), where("employeeId", "==", employee.id)))
          ));
          snapshots.forEach((snapshot, index) => {
            const session = sessions[start + index];
            const companyId = session.companyId || "zhonglian";
            const entries = snapshot.docs.map((item) => item.data()).filter((entry) => !entry.removed);
            if (entries.length) {
              if (!entriesByCompany.has(companyId)) entriesByCompany.set(companyId, []);
              entriesByCompany.get(companyId).push(...entries);
            }
          });
        }
        const paid = paymentsById(paidSnapshot);
        const paidForDay = paid.get(employee.id) || 0;
        const rateForDay = rateSnapshot.data()?.cents;
        const companyGroups = [...entriesByCompany.entries()];
        let dueForDay = 0;
        for (const [companyId, entries] of companyGroups) {
          const weight = entries.reduce((sum, entry) => sum + (Number(entry.netLb) || 0), 0);
          const due = rateForDay == null ? null : Math.round(weight * rateForDay);
          if (due == null) balanceKnown = false;
          else dueForDay += due;
          const companyPaymentIsClear = companyGroups.length === 1 || paidForDay === 0;
          const companyPaid = companyPaymentIsClear ? paidForDay : null;
          results.push({
            id: employee.id,
            name,
            date,
            company: getCompanyName?.(companyId) || companyId,
            companyId,
            weight,
            due,
            paid: companyPaid,
            balance: due == null || companyPaid == null ? null : due - companyPaid
          });
        }
        if (companyGroups.length > 1 && paidForDay > 0) hasUnallocatedDailyPayment = true;
        if (!companyGroups.length && paidForDay > 0) {
          results.push({
            id: employee.id, name, date, company: "Sin empresa asociada", companyId: "",
            weight: 0, due: 0, paid: paidForDay, balance: -paidForDay
          });
        }
        totalBalance += dueForDay - paidForDay;
      }
      if (!active || !searchDialog.open || revision !== searchRevision) return;
      historyBalance = balanceKnown ? totalBalance : null;
      history = results.sort((a, b) => b.date.localeCompare(a.date) || a.company.localeCompare(b.company, "es"));
      renderPersonHistory();
      searchStatus.textContent = results.length
        ? `Consulta individual de ${name}. Se cargaron sus registros por fecha y empresa.${hasUnallocatedDailyPayment ? " Los pagos de días con trabajo en varias empresas se muestran en el saldo total, sin repartirlos entre empresas." : ""}`
        : `No hay pesadas cerradas ni pagos de ${name} en el período.`;
    } catch (error) {
      if (revision === searchRevision) {
        console.error("No se pudo consultar el historial de pagos individual", error);
        searchStatus.textContent = error?.code === "resource-exhausted"
          ? "Firestore agotó la cuota diaria de lecturas. Los pesajes de esta persona se volverán a consultar al restablecerse la cuota."
          : error?.code === "permission-denied"
            ? "Esta cuenta no tiene permiso para consultar los pesajes de esta persona."
            : "No se pudo consultar esta persona. Se conservaron los datos y puedes volver a intentarlo.";
      }
    } finally {
      if (submitButton) submitButton.disabled = false;
    }
  }

  on(searchButton, "click", () => {
    get("pay-search-from").value = workDate;
    get("pay-search-to").value = workDate;
    personSearch.value = "";
    searchRevision += 1;
    clearPersonHistory("Ingresa una persona o escanea su QR");
    searchStatus.textContent = "Ingresa nombre, cédula o ID y pulsa Consultar; también puedes escanear el QR.";
    searchDialog.showModal();
    personSearch.focus();
  });
  on(personSearch, "input", () => {
    searchRevision += 1;
    clearPersonHistory("Pulsa Consultar para buscar una persona");
    searchStatus.textContent = personSearch.value.trim()
      ? "Pulsa Consultar para cargar únicamente los registros de esta persona."
      : "Ingresa nombre, cédula o ID y pulsa Consultar; también puedes escanear el QR.";
  });
  for (const input of [get("pay-search-from"), get("pay-search-to")]) {
    on(input, "change", () => {
      searchRevision += 1;
      clearPersonHistory("Pulsa Consultar para buscar con este período");
      searchStatus.textContent = "Cambia el rango y pulsa Consultar para cargar solo los registros de la persona.";
    });
  }
  on(personSelect, "change", renderPersonHistory);
  on(searchForm, "submit", async (event) => {
    event.preventDefault();
    const from = get("pay-search-from").value;
    const to = get("pay-search-to").value;
    const term = personSearch.value.trim();
    if (!from || !to || from > to) { searchStatus.textContent = "Elige un rango de fechas válido."; return; }
    if (!term) { searchStatus.textContent = "Ingresa nombre, cédula o ID, o escanea el QR de la persona."; return; }
    const button = event.submitter;
    const revision = ++searchRevision;
    clearPersonHistory("Buscando una persona…");
    searchStatus.textContent = "Buscando una coincidencia única…";
    if (button) button.disabled = true;
    try {
      const matches = await findPersonBySearch(term);
      if (!active || !searchDialog.open || revision !== searchRevision) return;
      if (!matches.length) {
        searchStatus.textContent = "No se encontró esa persona. Revisa el nombre, la cédula o el ID.";
        return;
      }
      if (matches.length > 1) {
        searchStatus.textContent = `Hay ${matches.length} coincidencias. Agrega el apellido completo, la cédula o el ID para consultar a una sola persona.`;
        return;
      }
      await loadPersonHistory(matches[0], from, to, revision, button);
    } catch (error) {
      if (revision === searchRevision) {
        console.error("No se pudo buscar a la persona", error);
        searchStatus.textContent = "No se pudo buscar a esa persona. Revisa la conexión e inténtalo de nuevo.";
      }
    } finally {
      if (button) button.disabled = false;
    }
  });
  on(document, "fabimar:payment-person-scan", async (event) => {
    if (!active || !searchDialog.open) return;
    const employeeId = String(event.detail?.employeeId || "").trim();
    const from = get("pay-search-from").value;
    const to = get("pay-search-to").value;
    const revision = ++searchRevision;
    clearPersonHistory("Identificando QR…");
    if (!employeeId) { searchStatus.textContent = "El código QR no contiene un ID válido."; return; }
    if (!from || !to || from > to) { searchStatus.textContent = "Elige un rango de fechas válido."; return; }
    searchStatus.textContent = "Identificando a la persona del QR…";
    try {
      const snapshot = await getDocFromServer(doc(db, "employees", employeeId));
      if (!active || !searchDialog.open || revision !== searchRevision) return;
      if (!snapshot.exists()) { searchStatus.textContent = "El QR no corresponde a una persona registrada."; return; }
      const employee = { id: snapshot.id, ...snapshot.data() };
      personSearch.value = [employee.nombres, employee.apellidos].filter(Boolean).join(" ");
      await loadPersonHistory(employee, from, to, revision);
    } catch (error) {
      if (revision === searchRevision) {
        console.error("No se pudo leer el QR de la persona", error);
        searchStatus.textContent = error?.code === "resource-exhausted"
          ? "Firestore agotó la cuota diaria de lecturas. El QR se volverá a consultar al restablecerse la cuota."
          : error?.code === "permission-denied"
            ? "Esta cuenta no tiene permiso para consultar el perfil del QR."
            : "No se pudo consultar el QR. Revisa la conexión e inténtalo de nuevo.";
      }
    }
  });
  on(searchDialog, "close", () => { searchRevision += 1; });

  return { render, getRate() { return rate; }, stop() {
    active = false;
    stopRate();
    stopReceipts();
    for (const dialog of [rateDialog, searchDialog, payDialog]) if (dialog.open) dialog.close();
  } };
}
