// Writes tools/postman/sample.pdf: a one-page US Letter agreement with two
// marked boxes, at the same page fractions the Postman collection places
// its signature and date fields on. Run from the repository root:
//   node tools/postman/make-sample-pdf.mjs

import { writeFile } from "node:fs/promises";

import { PDFDocument, rgb, StandardFonts } from "pdf-lib";

const WIDTH = 612;
const HEIGHT = 792;

// The same fractions as in signudoc.postman_collection.json: x and y from
// the top left corner, as fractions of the page.
const BOXES = [
  { height: 0.07, label: "Sign here", width: 0.35, x: 0.1, y: 0.72 },
  { height: 0.04, label: "Date", width: 0.25, x: 0.55, y: 0.75 },
];

const pdf = await PDFDocument.create();
const page = pdf.addPage([WIDTH, HEIGHT]);
const font = await pdf.embedFont(StandardFonts.Helvetica);
const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

page.drawText("Sample services agreement", {
  font: bold,
  size: 20,
  x: 72,
  y: HEIGHT - 96,
});

const paragraphs = [
  "This document is a test fixture for the SignuDoc Postman kit.",
  "It contains no real terms and is not a contract. Send it only to",
  "test addresses you control.",
  "",
  "1. The parties agree that this sample exists to test signing.",
  "2. Each signer signs in the box marked below.",
  "3. The date is filled in when the signer signs.",
];

paragraphs.forEach((line, index) => {
  page.drawText(line, {
    color: rgb(0.2, 0.2, 0.2),
    font,
    size: 11,
    x: 72,
    y: HEIGHT - 140 - index * 18,
  });
});

for (const box of BOXES) {
  const x = box.x * WIDTH;
  const width = box.width * WIDTH;
  const height = box.height * HEIGHT;
  // PDF y runs up from the bottom; the API's y runs down from the top.
  const y = HEIGHT - box.y * HEIGHT - height;

  page.drawRectangle({
    borderColor: rgb(0.55, 0.55, 0.7),
    borderDashArray: [4, 3],
    borderWidth: 1,
    height,
    width,
    x,
    y,
  });
  page.drawText(box.label, {
    color: rgb(0.45, 0.45, 0.6),
    font,
    size: 9,
    x: x + 2,
    y: y + height + 4,
  });
}

const target = new URL("./sample.pdf", import.meta.url);

await writeFile(target, await pdf.save({ useObjectStreams: false }));
console.log(`wrote ${target.pathname}`);
