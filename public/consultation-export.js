const headers = ["Fecha", "N.º pesada", "Empresa", "Turno", "Persona", "Cédula", "Libras netas"];

export async function downloadConsultation(format, report) {
  const { from, to, creator, generated, rows, summary, grouping, person, weighing = "Todas las pesadas" } = report;
  const filename = `pesadas-${from}-${to}`;
  const metadata = [
    ["Generado por", creator],
    ["Fecha y hora (Ecuador)", generated],
    ["Desde", from],
    ["Hasta", to],
    ["Pesada", weighing],
    ["Persona", person || "Todas"],
    ["Agrupación", grouping]
  ];
  const summaryHeaders = ["Periodo", "Persona", "Cédula", "Pesajes", "Libras netas"];
  if (format === "xlsx") {
    const { utils, writeFileXLSX } = await import("https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs");
    const book = utils.book_new();
    const detail = utils.aoa_to_sheet([headers, ...rows]);
    detail["!cols"] = [13, 12, 22, 12, 30, 17, 15].map((wch) => ({ wch }));
    const totals = utils.aoa_to_sheet([summaryHeaders, ...summary]);
    totals["!cols"] = [27, 30, 17, 12, 15].map((wch) => ({ wch }));
    const info = utils.aoa_to_sheet(metadata);
    info["!cols"] = [{ wch: 25 }, { wch: 48 }];
    utils.book_append_sheet(book, totals, "Totales");
    utils.book_append_sheet(book, detail, "Pesajes");
    utils.book_append_sheet(book, info, "Datos del informe");
    writeFileXLSX(book, filename + ".xlsx");
    return;
  }
  const [{ jsPDF }, { autoTable }, logo] = await Promise.all([
    import("https://esm.sh/jspdf@4.2.1"),
    import("https://esm.sh/jspdf-autotable@5.0.7"),
    loadLogo()
  ]);
  const pdf = new jsPDF({ orientation: "landscape" });
  pdf.setProperties({ title: "Fabimar · Reporte de pesadas", author: creator });
  const numericText = new Intl.NumberFormat("es-EC", { maximumFractionDigits: 2 });
  const displayRows = (items) => items.map((row) => [...row.slice(0, -1), numericText.format(row.at(-1))]);
  const pageHeader = () => {
    pdf.addImage(logo, "PNG", 14, 8, 21, 21);
    pdf.setTextColor(27, 45, 72);
    pdf.setFontSize(17);
    pdf.text("Fabimar · Reporte de pesadas", 40, 15);
    pdf.setFontSize(9);
    pdf.text(`${from} a ${to}  |  ${grouping}  |  ${weighing}`, 40, 21);
    pdf.text(`Generado por ${creator} · ${generated} (Ecuador)`, 40, 26);
  };
  const options = { margin: { top: 34 }, headStyles: { fillColor: [27, 45, 72] }, styles: { fontSize: 9 } };
  autoTable(pdf, { ...options, head: [summaryHeaders], body: displayRows(summary) });
  pdf.addPage();
  autoTable(pdf, { ...options, head: [headers], body: displayRows(rows) });
  for (let page = 1; page <= pdf.getNumberOfPages(); page += 1) {
    pdf.setPage(page);
    pageHeader();
  }
  pdf.save(filename + ".pdf");
}

async function loadLogo() {
  const image = new Image();
  image.src = "/assets/fabimar-logo.webp";
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = 192;
  canvas.height = 192;
  canvas.getContext("2d").drawImage(image, 0, 0, 192, 192);
  return canvas.toDataURL("image/png");
}

export async function downloadPayments(format, report, money, pounds) {
  const { rows, totals, rate, date, selection, creator } = report;
  const filename = `pagos-fabimar-${date}`;
  const columns = ["Persona", "ID", "Libras netas", "Importe (USD)", "Pagado (USD)", "Saldo (USD)"];
  const entries = rows.map(({ name, id, weight, due, paid, balance }) => [name, id, weight, due, paid, balance]);
  const allRows = [...entries, ["Total", "", ...totals]];
  const generated = new Date().toLocaleString("es-EC", { timeZone: "America/Guayaquil" });
  const metadata = [["Jornada", date], ["Pesadas", selection], ["Tarifa por libra", money(rate) + " USD"], ["Generado por", creator], ["Fecha y hora (Ecuador)", generated]];
  if (format === "xlsx") {
    const { utils, writeFileXLSX } = await import("https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs");
    const workbook = utils.book_new();
    const data = allRows.map(([name, id, weight, ...amounts]) => [name, id, weight, ...amounts.map((cents) => cents == null ? null : cents / 100)]);
    const sheet = utils.aoa_to_sheet([columns, ...data]);
    sheet["!cols"] = [32, 24, 15, 18, 18, 18].map((wch) => ({ wch }));
    for (let row = 1; row <= data.length; row += 1) {
      for (let column = 3; column <= 5; column += 1) {
        const cell = sheet[utils.encode_cell({ r: row, c: column })];
        if (cell) cell.z = '"$ " #,##0.00';
      }
    }
    utils.book_append_sheet(workbook, sheet, "Pagos");
    const info = utils.aoa_to_sheet(metadata);
    info["!cols"] = [{ wch: 25 }, { wch: 55 }];
    utils.book_append_sheet(workbook, info, "Datos del informe");
    writeFileXLSX(workbook, filename + ".xlsx");
    return;
  }
  const [{ jsPDF }, { autoTable }, logo] = await Promise.all([
    import("https://esm.sh/jspdf@4.2.1"),
    import("https://esm.sh/jspdf-autotable@5.0.7"),
    loadLogo()
  ]);
  const pdf = new jsPDF({ orientation: "landscape" });
  pdf.setProperties({ title: "Fabimar · Pagos de la jornada", author: creator });
  autoTable(pdf, {
    margin: { top: 36 },
    head: [columns],
    body: allRows.map(([name, id, weight, ...amounts]) => [name, id, pounds(weight), ...amounts.map(money)]),
    headStyles: { fillColor: [27, 45, 72] },
    didDrawPage() {
      pdf.addImage(logo, "PNG", 14, 8, 21, 21);
      pdf.setFontSize(16);
      pdf.text("Fabimar · Pagos de la jornada", 40, 15);
      pdf.setFontSize(9);
      pdf.text(`${date} | ${selection} | ${money(rate)} por libra`, 40, 22);
      pdf.text(`Generado por ${creator} · ${generated} (Ecuador)`, 40, 28);
    }
  });
  pdf.save(filename + ".pdf");
}

export async function downloadCredential({ id, name, qr }) {
  const [{ jsPDF }, logo] = await Promise.all([
    import("https://esm.sh/jspdf@4.2.1"),
    loadLogo()
  ]);
  const pdf = new jsPDF({ unit: "mm", format: "a4" });
  const width = 85.6;
  const height = 54;
  const x = (pdf.internal.pageSize.getWidth() - width) / 2;
  const y = 32;
  pdf.setProperties({ title: "Fabimar · Credencial del personal" });

  pdf.setFillColor(249, 246, 238);
  pdf.rect(x, y, width, height, "F");
  pdf.setFillColor(27, 45, 72);
  pdf.rect(x, y, width, 14, "F");
  pdf.setFillColor(198, 162, 97);
  pdf.rect(x, y + 14, width, 0.8, "F");
  pdf.addImage(logo, "PNG", x + 4, y + 2, 10, 10);
  pdf.setFont("helvetica", "bold");
  pdf.setTextColor(255, 255, 255);
  pdf.setFontSize(12);
  pdf.text("FABIMAR", x + 16, y + 6);
  pdf.setTextColor(242, 217, 164);
  pdf.setFontSize(6.8);
  pdf.text("CREDENCIAL DE PERSONAL", x + 16, y + 10.4);

  pdf.setTextColor(27, 45, 72);
  let size = 12.5;
  pdf.setFontSize(size);
  let lines = pdf.splitTextToSize(name, 43);
  while (lines.length > 5 && size > 7) {
    size -= 0.5;
    pdf.setFontSize(size);
    lines = pdf.splitTextToSize(name, 43);
  }
  pdf.text(lines, x + 4, y + 21, { lineHeightFactor: 1.08 });
  pdf.setFontSize(6);
  pdf.text("ID DE PERSONAL", x + 4, y + 46);
  pdf.setFont("courier", "normal");
  pdf.setFontSize(7);
  pdf.text(id, x + 4, y + 50);

  const side = 32;
  const grid = qr.getModuleCount();
  const unit = side / (grid + 8);
  const qrX = x + width - side - 4;
  const qrY = y + 18;
  pdf.setFillColor(255, 255, 255);
  pdf.rect(qrX, qrY, side, side, "F");
  pdf.setFillColor(0, 0, 0);
  for (let row = 0; row < grid; row += 1) {
    for (let column = 0; column < grid; column += 1) {
      if (qr.isDark(row, column)) pdf.rect(qrX + (column + 4) * unit, qrY + (row + 4) * unit, unit, unit, "F");
    }
  }

  pdf.setDrawColor(130);
  pdf.setLineWidth(0.18);
  for (const [cornerX, dirX] of [[x, -1], [x + width, 1]]) {
    for (const [cornerY, dirY] of [[y, -1], [y + height, 1]]) {
      pdf.line(cornerX + dirX, cornerY, cornerX + 4 * dirX, cornerY);
      pdf.line(cornerX, cornerY + dirY, cornerX, cornerY + 4 * dirY);
    }
  }
  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(9);
  pdf.setTextColor(75);
  pdf.text("Imprime al 100 % (tamaño real) y recorta por las marcas.", x + width / 2, y + height + 12, { align: "center" });
  pdf.save(`credencial-fabimar-${id}.pdf`);
}

