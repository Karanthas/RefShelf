// A small PDF with a real page tree, text layer and cross-reference table.
export function pdf(...pages) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count ' +
      pages.length +
      ' /Kids [' +
      pages.map((_, i) => 4 + i * 2 + ' 0 R').join(' ') +
      '] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  for (const page of pages) {
    const stream =
      'BT /F1 16 Tf 72 700 Td ' +
      page
        .split('\n')
        .map((line) => '(' + line + ') Tj')
        .join(' 0 -60 Td ') +
      ' ET\n'
    objects.push(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ' +
        (objects.length + 2) +
        ' 0 R >>',
      '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream',
    )
  }
  return serialize(objects)
}
export function bookmarkedPDF() {
  const stream = 'BT /F1 16 Tf 72 700 Td (First finding.) Tj 0 -150 Td (Next finding.) Tj ET\n'
  return serialize([
    '<< /Type /Catalog /Pages 2 0 R /Outlines 6 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [4 0 R] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream',
    '<< /Type /Outlines /First 7 0 R /Last 8 0 R /Count 2 >>',
    '<< /Title (Alpha) /Parent 6 0 R /Next 8 0 R /Dest [4 0 R /XYZ 72 730 null] >>',
    '<< /Title (Beta) /Parent 6 0 R /Prev 7 0 R /Dest [4 0 R /FitH 585] >>',
  ])
}
function serialize(objects) {
  let data = '%PDF-1.4\n',
    table = 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n'
  for (const [index, object] of objects.entries()) {
    table += String(data.length).padStart(10, '0') + ' 00000 n \n'
    data += index + 1 + ' 0 obj\n' + object + '\nendobj\n'
  }
  return Buffer.from(
    data +
      table +
      'trailer\n<< /Size ' +
      (objects.length + 1) +
      ' /Root 1 0 R >>\nstartxref\n' +
      data.length +
      '\n%%EOF\n',
  )
}
