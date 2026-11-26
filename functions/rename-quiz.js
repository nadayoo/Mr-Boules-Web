#!/usr/bin/env node
/**
 * One-off: renames a quiz / exam on every mark that is already uploaded (fixes a misspelling), so students and
 * admins both see the new name. Only the name is changed: marks, grades, PDFs, upload times and who uploaded them stay.
 *
 * From the project root:
 *   node functions/rename-quiz.js olcam "Exam 1 - Algerba" "Exam 1 - Algebra"            (dry run: says what it would do, changes nothing)
 *   node functions/rename-quiz.js olcam "Exam 1 - Algerba" "Exam 1 - Algebra" --write    (does it)
 *
 * The first word is the subject: olcam (Cambridge), oledx (Edexcel) or both.
 * Add --scan if the dry run finds nothing: it then reads every mark of that subject and finds the old name even when
 * capital letters or spaces are slightly different (this reads more, so only use it when needed).
 *
 * If the new name is already used by other marks (for example the correct "Exam 1 - Algebra" folder), the renamed marks
 * join that folder, because the Marks tab puts marks with the same quiz name together.
 * It needs functions/service-account.json, like the other scripts in this folder.
 */
const SUBJECTS = ["olcam", "oledx"];
const norm = (t) => String(t || "").trim().replace(/\s+/g, " ").toLowerCase();

// The work itself. `db` is a Firestore (admin) database; `log` prints a line.
async function run({ db, subject, oldName, newName, write = false, scan = false, log = console.log }) {
  if (!subject || !["olcam", "oledx", "both"].includes(subject)) throw new Error('The subject must be olcam, oledx or both.');
  if (!String(oldName || "").trim() || !String(newName || "").trim()) throw new Error("Give the old name and the new name, in quotes.");
  if (oldName === newName) throw new Error("The old and the new name are the same.");
  const newClean = String(newName).trim();
  const result = { found: 0, renamed: 0, bySubject: {} };

  for (const sub of subject === "both" ? SUBJECTS : [subject]) {
    const col = db.collection(`${sub}_marks`);
    let docs = [];
    if (scan) {
      const all = await col.get();
      all.forEach((d) => { if (norm(d.data().quiz) === norm(oldName)) docs.push(d); });
    } else {
      const snap = await col.where("quiz", "==", oldName).get();
      snap.forEach((d) => docs.push(d));
    }
    const names = [...new Set(docs.map((d) => d.data().quiz))];
    let already = 0;
    try { already = (await col.where("quiz", "==", newClean).count().get()).data().count; } catch (e) { already = 0; }
    log(`${sub}: ${docs.length} marks named ${names.map((n) => `"${n}"`).join(" / ") || `"${oldName}"`}` +
        (already ? `; ${already} marks already named "${newClean}" (they will all show in one folder)` : ""));
    result.found += docs.length;
    result.bySubject[sub] = docs.length;
    if (!docs.length || !write) continue;

    for (let i = 0; i < docs.length; i += 400) {
      const batch = db.batch();
      docs.slice(i, i + 400).forEach((d) => batch.update(d.ref, { quiz: newClean }));
      await batch.commit();
      result.renamed += Math.min(400, docs.length - i);
    }
    log(`${sub}: renamed ${docs.length} marks to "${newClean}".`);
  }

  if (!result.found) log(scan ? "Nothing found with that name." : "Nothing found with exactly that name. Check the spelling, or add --scan to ignore capital letters and extra spaces.");
  else if (!write) log(`Dry run: nothing was changed. Add --write to rename ${result.found} marks.`);
  else log(`Done. ${result.renamed} marks renamed.`);
  return result;
}

module.exports = { run, norm };

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
    const admin = require("firebase-admin");
    const serviceAccount = require("./service-account.json");
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    await run({ db: admin.firestore(), subject: args[0], oldName: args[1], newName: args[2], write: process.argv.includes("--write"), scan: process.argv.includes("--scan") });
  })().catch((e) => { console.error(e.message || e); process.exit(1); });
}
