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

