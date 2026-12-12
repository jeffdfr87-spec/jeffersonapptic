import {
  addDoc, collection, doc, getDocFromServer, getDocsFromServer,
  onSnapshot, serverTimestamp, setDoc
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";

export function mountPayments({ db, user, workDate, admin, on, getSessions, getEmployees, getEntries, dateLabel, escapeHtml, toast }) {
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
  if (!admin) return { render() {}, stop() {} };

  const rateDoc = (date) => doc(db, "weighingRates", date);
  const receipts = (date) => collection(db, "weighingPayments", date, "receipts");
  const currencyDigits = new Intl.NumberFormat("es-EC", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const money = (cents) => cents == null ? "—" : "$ " + currencyDigits.format(cents / 100);
  let rateDigits = "";
  let exportData;
  const exportButtons = [get("daily-pay-xlsx"), get("daily-pay-pdf")];
  const pounds = (weight) => new Intl.NumberFormat("es-EC", { maximumFractionDigits: 2 }).format(weight);
  let rate;
  let paid;
  let active = true;

  function paymentsById(snapshot) {
    const result = new Map();
    for (const receipt of snapshot.docs) {
      const { employeeId, cents } = receipt.data();
      result.set(employeeId, (result.get(employeeId) || 0) + cents);
    }
    return result;
  }

  function summarize(entries, rate, paid) {
    const rows = new Map();
    const profiles = new Map(getEmployees().map((item) => [item.id, item]));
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
      status.textContent = "El detalle de las pesadas aún no está disponible.";
      body.replaceChildren();
      return;
    }
    const rows = summarize(batches.flat(), rate, selected ? null : paid);
    status.textContent = selected ? "Importe de la pesada seleccionada. Para registrar pagos, muestra todas las pesadas."
      : rows.length ? "Importes calculados con pesadas cerradas." : "Todavía no hay pesadas cerradas.";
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

  const stopRate = onSnapshot(rateDoc(workDate), (snapshot) => {
    rate = snapshot.data()?.cents;
    render();
  }, () => toast("No se pudo consultar la tarifa.", true));
  const stopReceipts = onSnapshot(receipts(workDate), (snapshot) => {
    paid = paymentsById(snapshot);
    render();
  }, () => toast("No se pudieron consultar los pagos.", true));

  on(rateButton, "click", () => {
    rateDigits = rate == null ? "" : String(rate);
    rateInput.value = rateDigits ? money(Number(rateDigits)) : "";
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
    const button = event.submitter;
    button.disabled = true;
    try {
      await setDoc(rateDoc(workDate), { cents, updatedBy: user.uid, updatedAt: serverTimestamp() });
      rateDialog.close();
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
  const personSearch = get("pay-search-person");
  const personSelect = get("pay-search-id");
  function renderPersonHistory() {
    const rows = history.filter((row) => row.id === personSelect.value);
    get("pay-search-rows").innerHTML = rows.map((row) => `<tr><td>${escapeHtml(dateLabel(row.date))}</td><td>${pounds(row.weight)}</td><td>${money(row.due)}</td><td>${money(row.paid)}</td><td>${money(row.balance)}</td></tr>`).join("");
    const balance = rows.every((row) => row.balance != null) ? money(rows.reduce((sum, row) => sum + row.balance, 0)) : "—";
    get("pay-search-total").textContent = rows.length ? "Saldo del período: " + balance : "";
  }
  function fillPeople() {
    const search = personSearch.value.trim().toLocaleLowerCase("es");
    const matches = new Map(history.filter((row) => [row.name, row.cedula, row.id, ...row.aliases].join(" ").toLocaleLowerCase("es").includes(search))
      .map((row) => [row.id, row]));
    personSelect.replaceChildren(new Option("Selecciona una persona", ""));
    for (const row of matches.values()) personSelect.add(new Option(`${row.name} · ${row.cedula || "Sin cédula"} · ${row.id}`, row.id));
    if (matches.size === 1) personSelect.value = matches.keys().next().value;
    renderPersonHistory();
  }
  on(searchButton, "click", () => {
    get("pay-search-from").value = workDate;
    get("pay-search-to").value = workDate;
    personSearch.value = "";
    history = [];
    fillPeople();
    get("pay-search-status").textContent = "";
    searchDialog.showModal();
    searchForm.requestSubmit(get("pay-search-load"));
  });
  on(personSearch, "input", fillPeople);
  on(personSelect, "change", renderPersonHistory);
  on(searchForm, "submit", async (event) => {
    event.preventDefault();
    const from = get("pay-search-from").value;
    const to = get("pay-search-to").value;
    const status = get("pay-search-status");
    history = [];
    fillPeople();
    if (!from || !to || from > to) { status.textContent = "Elige un rango válido."; return; }
    const button = event.submitter;
    button.disabled = true;
    status.textContent = "Cargando…";
    try {
      const days = new Map();
      for (const session of getSessions()) {
        if ((!session.removed && session.status !== "closed") || session.fecha < from || session.fecha > to) continue;
        if (!days.has(session.fecha)) days.set(session.fecha, []);
        if (!session.removed) days.get(session.fecha).push(session);
      }
      const results = [];
      for (const [date, sessions] of [...days].sort(([a], [b]) => b.localeCompare(a))) {
        if (!active || !searchDialog.open) return;
        const [rateSnapshot, paidSnapshot] = await Promise.all([getDocFromServer(rateDoc(date)), getDocsFromServer(receipts(date))]);
        const entries = [];
        for (const session of sessions) {
          const snapshot = await getDocsFromServer(collection(db, "weighings", session.id, "entries"));
          entries.push(...snapshot.docs.map((item) => item.data()).filter((entry) => !entry.removed));
        }
        results.push(...summarize(entries, rateSnapshot.data()?.cents, paymentsById(paidSnapshot)).map((row) => ({ ...row, date })));
      }
      if (!active || !searchDialog.open) return;
      history = results;
      fillPeople();
      status.textContent = results.length ? "Busca por nombre, cédula o ID." : "No hay pesadas cerradas en el rango.";
    } catch { status.textContent = "No se pudo cargar la consulta."; }
    finally { button.disabled = false; }
  });

  return { render, stop() {
    active = false;
    stopRate();
    stopReceipts();
    for (const dialog of [rateDialog, searchDialog, payDialog]) if (dialog.open) dialog.close();
  } };
}

