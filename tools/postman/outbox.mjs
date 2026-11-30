// Lists the newest emails the local install captured (EMAIL_DRIVER=capture
// writes them to .data/outbox instead of sending them), with the links in
// each: signing links, download links. Run from the repository root:
//
//   node tools/postman/outbox.mjs        the 5 newest
//   node tools/postman/outbox.mjs 20     the 20 newest
//
// Set EMAIL_CAPTURE_DIR if the app uses another folder.

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const dir = path.resolve(process.env.EMAIL_CAPTURE_DIR ?? ".data/outbox");
const count = Number(process.argv[2] ?? 5);
let files;

try {
  files = (await readdir(dir)).filter((name) => name.endsWith(".json"));
} catch {
  console.error(
    `No outbox at ${dir}. Is the app running with EMAIL_DRIVER=capture, from this folder?`,
  );
  process.exit(1);
}

// Files are named <milliseconds>-<id>.json, so a name sort is a time sort.
const newest = files.sort().reverse().slice(0, count);

if (newest.length === 0) {
  console.log(`The outbox at ${dir} is empty.`);
}

for (const name of newest) {
  const email = JSON.parse(await readFile(path.join(dir, name), "utf8"));
  const text = `${email.text ?? ""}\n${email.html ?? ""}`;
  const links = [
    ...new Set(
      text.match(/https?:\/\/[^\s"'<>)]+\/(?:sign|download)\/[^\s"'<>)]+/g) ??
        [],
    ),
  ];

  console.log(
    `\n${email.capturedAt}  ${email.template}  to ${[email.to].flat().join(", ")}`,
  );
  console.log(`  ${email.subject}`);

  for (const link of links) {
    console.log(`  ${link}`);
  }
}
