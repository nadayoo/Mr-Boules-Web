import { db, storage, toast, esc } from './config.js';
import { collection, doc, writeBatch, serverTimestamp, query, where, documentId, getDocs } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
import { ref, uploadBytesResumable, getDownloadURL } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-storage.js";
import JSZip from "https://cdn.jsdelivr.net/npm/jszip@3.10.1/+esm";
import { state } from './auth.js';
import { buildPlan } from './attendance.js';      // the same sorting rules the attendance upload uses

// CSV text -> rows. Columns: id, email, mark, grade (grade is optional).
// A header line ("id,email,mark,grade") and an Excel BOM are ignored.
// A row whose second column is not an email is skipped (this catches a wrong column order).
export function parseMarksCsv(csvText) {
  const lines = String(csvText || '').replace(/^\uFEFF/, '').split('\n').map(l => l.trim()).filter(l => l);
  const rows = [];
  lines.forEach((line, i) => {
    const parts = line.split(',').map(s => s.trim().replace(/^"(.*)"$/, '$1').trim());
    if (i === 0 && /^(id|email)$/i.test(parts[0])) return;     // header row
    if (parts.length < 3) return;
    const [id, email, mark, grade = ''] = parts;
    if (!id || !email || !mark) return;
    if (!email.includes('@')) return;                          // not an email -> wrong column order
    rows.push({ email, mark, id, grade });
  });
  return { rows, lineCount: lines.length };
}

function fmtEta(sec) {
  if (!isFinite(sec) || sec < 0) return '';
  if (sec < 60) return `~${Math.max(1, Math.round(sec))}s left`;
  return `~${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s left`;
}

// Upload one file and report 0..1 while it goes
function uploadFile(storageRef, blob, onFraction) {
  return new Promise((resolve, reject) => {
    const task = uploadBytesResumable(storageRef, blob);
    task.on('state_changed',
      (s) => onFraction(s.totalBytes ? s.bytesTransferred / s.totalBytes : 0),
      reject,
      () => resolve(task.snapshot));
  });
}

// Whichever subject tab you upload from, each student's mark is saved under THEIR OWN subject(s), exactly like the attendance upload:
// Cambridge students in Cambridge marks, Edexcel students in Edexcel marks. You see a summary first and confirm.
const TRACKED = ['olcam', 'oledx'];
const SUBJECT_LABEL = { olcam: 'Cambridge', oledx: 'Edexcel' };

const cleanIdOf = (id) => String(id).toUpperCase().replace(/[^A-Z0-9]/g, '');
const pdfNameOf = (id) => `${cleanIdOf(id).toLowerCase()}.pdf`;

// ZIP -> { "<id>.pdf": file }
function buildPdfMap(zip) {
  const pdfMap = {};
  zip.forEach((relativePath, file) => {
    if (!file.dir && relativePath.toLowerCase().endsWith('.pdf')) {
      const name = relativePath.split('/').pop().toLowerCase(); // just the filename
      pdfMap[name] = file;
    }
  });
  return pdfMap;
}

// The student records of the students in the file, and ONLY those (not the whole student list): one read per student.
// Their subjects decide where each mark goes. (10 per request is what a Firestore "in" takes.)
export async function loadStudentsByEmail(emails) {
  const uniq = [...new Set(emails.map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
  const chunks = [];
  for (let i = 0; i < uniq.length; i += 10) chunks.push(uniq.slice(i, i + 10));
  const students = [];
  for (let i = 0; i < chunks.length; i += 8) {                       // 8 requests at a time
    const results = await Promise.all(chunks.slice(i, i + 8).map((chunk) =>
      getDocs(query(collection(db, 'students'), where(documentId(), 'in', chunk)))));
    for (const snap of results) snap.forEach((d) => { const x = d.data(); students.push({ ...x, email: String(x.email || d.id).trim().toLowerCase() }); });
  }
  return students;
}

// The engine. Every row says where it goes: row.targets = ['olcam'] / ['oledx'] / both. A row with no targets is not saved.
// The PDF of a student is uploaded once, even if the mark is saved in two subjects.
export async function uploadMarksRows({ rows, quizTitle, pdfMap, onProgress = () => {} }) {
  const todo = rows.filter((r) => r.targets && r.targets.length);
  // How many PDFs will really be uploaded (this is what the bar counts)
  const totalPdfs = todo.filter((r) => pdfMap[pdfNameOf(r.id)]).length;
  let donePdfs = 0;
  const startedAt = Date.now();
  const report = (fraction = 0) => {
    if (!totalPdfs) return;
    const overall = Math.min(1, (donePdfs + fraction) / totalPdfs);
    const elapsed = (Date.now() - startedAt) / 1000;
    const eta = overall > 0.03 && elapsed > 2 ? fmtEta(elapsed * (1 - overall) / overall) : '';
    onProgress(overall, `Uploading PDFs ${Math.min(donePdfs + 1, totalPdfs)} of ${totalPdfs}`, eta);
  };
  report(0);

  let batch = writeBatch(db);
  let count = 0;
  let missingPdfs = 0;
  const bySubject = {};

  for (const row of todo) {
    const { email, mark, id, grade, targets } = row;
    const cleanId = cleanIdOf(id);
    const pdfFile = pdfMap[pdfNameOf(id)];

    let pdfUrl = '';

    if (pdfFile) {
      try {
        const blob = await pdfFile.async('blob');
        const path = `marks-pdfs/${targets[0]}/${Date.now()}_${cleanId}.pdf`;
        const storageRef = ref(storage, path);
        const snapshot = await uploadFile(storageRef, blob, report);
        pdfUrl = await getDownloadURL(snapshot.ref);
      } catch (uploadErr) {
        console.error('PDF upload failed for', cleanId, uploadErr);
        missingPdfs++;
      }
      donePdfs++;
      report(0);
    } else {
      missingPdfs++;
    }

    for (const sub of targets) {
      const markRef = doc(db, `${sub}_marks`, `${email.toLowerCase()}_${Date.now()}_${count}`);
      batch.set(markRef, {
        email: email.toLowerCase(),
        quiz: quizTitle,
        mark: mark,
        grade: grade,
        id: cleanId,
        pdfUrl: pdfUrl,
        createdAt: serverTimestamp(),
        postedBy: state.userEmail || ''
      });
      count++;
      bySubject[sub] = (bySubject[sub] || 0) + 1;

      // Firestore batch limit is 500
      if (count % 500 === 0) {
        await batch.commit();
        batch = writeBatch(db);
      }
    }
  }

  if (count > 0) {
    onProgress(1, 'Saving marks…', '');
    if (count % 500 !== 0) await batch.commit();
  }
  return { count, missingPdfs, bySubject };
}

// The original one-step upload: every row of the file goes into the ONE subject given (used for subjects other than
// Cambridge / Edexcel, which keep the original behaviour).
export async function processMarksUpload(subject, quizTitle, csvText, zipFile, onProgress = () => {}) {
  const { rows, lineCount } = parseMarksCsv(csvText);
  if (lineCount < 1) {
    toast('CSV is empty', 'ti-alert-triangle');
    return;
  }

  // Load ZIP
  onProgress(0, 'Reading ZIP…');
  let zip;
  try {
    zip = await JSZip.loadAsync(zipFile);
  } catch (err) {
    console.error(err);
    toast('Invalid ZIP file', 'ti-alert-triangle');
    return;
  }

  const result = await uploadMarksRows({ rows: rows.map((r) => ({ ...r, targets: [subject] })), quizTitle, pdfMap: buildPdfMap(zip), onProgress });
  if (result.count > 0) {
    let msg = `Successfully uploaded ${result.count} marks`;
    if (result.missingPdfs > 0) msg += ` (${result.missingPdfs} PDFs missing)`;
    toast(msg);
  } else {
    toast('No valid rows found. CSV columns must be: id, email, mark, grade', 'ti-alert-triangle');
  }
}

// ---------------------------------------------------------------- the check before uploading (Cambridge / Edexcel)
let pending = null;        // the upload waiting for "Upload marks"

// Rows with the subject(s) each one goes to, from the plan. Rows of students that are not saved get no target.
// The student is found by ID; the email saved is the one on the student's record.
function rowsFromPlan(p) {
  const target = {};
  for (const sub of TRACKED) {
    const b = p.plan.buckets[sub];
    b.ids.forEach((id, i) => { (target[String(id).toUpperCase()] ||= { email: b.emails[i], subs: [] }).subs.push(sub); });
  }
  return p.rows.map((r) => {
    const t = target[String(r.id).trim().toUpperCase()];
    return t ? { ...r, email: t.email, targets: t.subs } : { ...r, targets: [] };
  });
}

const list = (arr, n = 40) => esc(arr.slice(0, n).join(', ')) + (arr.length > n ? ` … and ${arr.length - n} more` : '');

function summaryHtml(p) {
  const { plan, subject } = p;
  const here = plan.buckets[subject];
  const otherSub = TRACKED.find((s) => s !== subject);
  const there = plan.buckets[otherSub];
  const bothCount = plan.bothCount || 0;
  const row = (title, color, body) => `
    <div style="border-left:3px solid ${color};padding:6px 12px;margin:10px 0;font-size:13px;line-height:1.5;">
      <div style="font-weight:600;">${title}</div>${body}
    </div>`;
  const ids = (arr) => `<div style="font-size:12px;color:var(--paper-text-faint);word-break:break-word;">${list(arr)}</div>`;
  const c = plan.counts || {};
  const parts = [[c.onlyCam, 'Cambridge'], [c.onlyEdx, 'Edexcel'], [c.both, 'in both'], [c.unknown, 'no subject on record'], [c.neither, 'other course'], [c.unlinked, 'not found']]
    .filter(([n]) => n).map(([n, t]) => `${n} ${t}`);

  const todo = rowsFromPlan(p).filter((r) => r.targets.length);
  const missing = [...new Set(todo.filter((r) => !p.pdfMap[pdfNameOf(r.id)]).map((r) => r.id))];

  let html = `<h2>Check before uploading <span>— ${esc(p.quizTitle)}</span></h2>`;
  html += `<div style="font-size:12.5px;color:var(--paper-text-faint);margin:2px 0 6px;">${c.total} students in the file: ${esc(parts.join(' · ') || 'none')}</div>`;
  html += `<div style="background:#fff3cd;color:#7a5b00;border-radius:8px;padding:8px 12px;font-size:13px;font-weight:600;margin:6px 0;">Not uploaded yet. Press “Upload marks” below.</div>`;
  if (here.emails.length) html += row(`${SUBJECT_LABEL[subject]}: ${here.emails.length} students`, '#2e7d32', ids(here.ids));
  else html += row(`${SUBJECT_LABEL[subject]}: none`, '#9a9288', `<div style="font-size:12px;color:var(--paper-text-faint);">None of these students are in ${SUBJECT_LABEL[subject]}.</div>`);
  if (there.emails.length) {
    html += row(`${SUBJECT_LABEL[otherSub]}: ${there.emails.length} students`, '#1565c0',
      `<div>These are ${SUBJECT_LABEL[otherSub]} students. Their marks will be saved to <b>${SUBJECT_LABEL[otherSub]} marks</b>, not ${SUBJECT_LABEL[subject]}.</div>${ids(there.ids)}`);
  }
  if (bothCount) {
    html += `<label style="display:flex;gap:8px;align-items:flex-start;font-size:12.5px;margin:8px 0;cursor:pointer;font-family:var(--font-sans);text-transform:none;letter-spacing:normal;color:var(--ink-text);">
           <input type="checkbox" ${p.countBoth ? 'checked' : ''} onchange="window.toggleBothMarks(this.checked)" style="margin-top:2px;" />
           <span><b>Merged quiz</b> (Cambridge + Edexcel together): also save the ${bothCount} student(s) who are in both subjects in
           ${SUBJECT_LABEL[otherSub]}. Leave it unticked for a ${SUBJECT_LABEL[subject]}-only quiz.</span>
         </label>`;
  }
  if (plan.unknown.length) {
    const to = plan.unknownTo;
    const choice = (key, label) => `<button class="${to === key ? 'btn-primary' : 'btn-cancel'}" style="padding:4px 10px;font-size:12px;margin-right:6px;" onclick="window.setUnknownMarks('${key}')">${label}</button>`;
    html += row(`${plan.unknown.length} student${plan.unknown.length === 1 ? ' has' : 's have'} no subject on their record`, '#8a6d1d',
      `${ids(plan.unknown.map((o) => o.id))}<div style="margin-top:6px;font-size:12.5px;">Save them in: ${choice('olcam', 'Cambridge')}${choice('oledx', 'Edexcel')}${choice('none', 'Nowhere')}</div>`);
  }
  if (plan.other.length) {
    html += row(`Not saved: ${plan.other.length} student${plan.other.length === 1 ? ' is' : 's are'} in another course (not Cambridge or Edexcel)`, '#b3261e', ids(plan.other.map((o) => o.id)));
  }
  if (plan.unlinked.length) {
    html += row(`Not saved: ${plan.unlinked.length} ID${plan.unlinked.length === 1 ? '' : 's'} didn't match a student with that email`, '#8a6d1d', ids(plan.unlinked));
  }
  html += row(`PDFs: ${todo.length - missing.length} of ${todo.length} found in the ZIP`, missing.length ? '#8a6d1d' : '#2e7d32',
    missing.length ? `<div style="font-size:12px;color:var(--paper-text-faint);">No PDF for: ${list(missing)}</div>` : '');
  return html;
}

function renderSummary() {
  const p = pending;
  if (!p) return;
  const total = p.plan.buckets.olcam.emails.length + p.plan.buckets.oledx.emails.length;
  document.getElementById('modal').innerHTML = summaryHtml(p) + `
    <div class="modal-footer">
      <button class="btn-cancel" onclick="window.cancelMarksUpload()">Cancel</button>
      ${total ? `<button class="btn-primary" id="m-confirm-btn" onclick="window.confirmMarksUpload()">Upload marks</button>` : ''}
    </div>`;
}

export function toggleBothMarks(checked) {
  if (!pending || pending.saving) return;
  pending.countBoth = !!checked;
  pending.plan = buildPlan(pending.ids, pending.students, pending.subject, pending.countBoth, pending.unknownTo);
  renderSummary();
}

// Where the students with no subject on their record are saved
export function setUnknownMarks(to) {
  if (!pending || pending.saving) return;
  pending.unknownTo = (to === 'olcam' || to === 'oledx') ? to : 'none';
  pending.plan = buildPlan(pending.ids, pending.students, pending.subject, pending.countBoth, pending.unknownTo);
  renderSummary();
}

export function cancelMarksUpload() {
  pending = null;
  window.closeModal();
}

export async function confirmMarksUpload() {
  const p = pending;
  if (!p || p.saving) return;
  p.saving = true;
  const btn = document.getElementById('m-confirm-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Uploading…'; }
  const setProgress = createProgressBar();
  try {
    const result = await uploadMarksRows({ rows: rowsFromPlan(p), quizTitle: p.quizTitle, pdfMap: p.pdfMap, onProgress: setProgress });
    pending = null;
    const saved = TRACKED.filter((sub) => result.bySubject[sub]).map((sub) => `${SUBJECT_LABEL[sub]} ${result.bySubject[sub]}`);
    if (result.count > 0) {
      let msg = `Marks uploaded: ${saved.join(', ')}`;
      if (result.missingPdfs > 0) msg += ` (${result.missingPdfs} PDFs missing)`;
      toast(msg);
    } else {
      toast('No valid rows found. CSV columns must be: id, email, mark, grade', 'ti-alert-triangle');
    }
    setProgress(1, 'Done');
    setTimeout(() => window.closeModal(), 600);
  } catch (err) {
    console.error(err);
    toast('Upload failed', 'ti-alert-triangle');
    p.saving = false;
    if (btn) { btn.disabled = false; btn.textContent = 'Upload marks'; }
  }
}

// Closing the check window (the Close button, clicking outside) would throw the upload away. Ask first.
// modal.js calls this before it closes any window; the attendance upload has the same hook, so this one hands over to it.
const previousCloseHook = window.beforeModalClose;
window.beforeModalClose = () => {
  if (pending && !pending.saving) {
    if (!window.confirm('These marks are NOT uploaded yet. Close and lose them?')) return false;
    pending = null;
  }
  return previousCloseHook ? previousCloseHook() : true;
};

window.toggleBothMarks = toggleBothMarks;
window.setUnknownMarks = setUnknownMarks;
window.cancelMarksUpload = cancelMarksUpload;
window.confirmMarksUpload = confirmMarksUpload;

// The progress bar lives in the marks modal, just above the buttons
function createProgressBar() {
  const footer = document.querySelector('#modal .modal-footer');
  if (!footer) return () => {};
  const box = document.createElement('div');
  box.className = 'upload-progress';
  box.innerHTML = `
    <div class="upload-progress-top"><span class="up-text">Starting…</span><span class="up-pct">0%</span></div>
    <div class="upload-progress-track"><div class="upload-progress-fill"></div></div>
    <div class="upload-progress-eta"></div>`;
  footer.parentNode.insertBefore(box, footer);
  const text = box.querySelector('.up-text');
  const pct = box.querySelector('.up-pct');
  const fill = box.querySelector('.upload-progress-fill');
  const eta = box.querySelector('.upload-progress-eta');
  return (fraction, label, etaText = '') => {
    const p = Math.round(Math.max(0, Math.min(1, fraction)) * 100);
    fill.style.width = `${p}%`;
    pct.textContent = `${p}%`;
    if (label) text.textContent = label;
    eta.textContent = etaText;
  };
}

window.handleMarksUpload = async (subject) => {
  const quizTitle = document.getElementById('m-quiz-title').value.trim();
  const csvInput = document.getElementById('m-csv-file');
  const zipInput = document.getElementById('m-zip-file');
  const btn = document.getElementById('m-upload-btn');

  if (!quizTitle) {
    toast('Please enter a quiz title', 'ti-alert-triangle');
    return;
  }
  if (!csvInput.files[0]) {
    toast('Please select a CSV file', 'ti-alert-triangle');
    return;
  }
  if (!zipInput.files[0]) {
    toast('Please select a ZIP file', 'ti-alert-triangle');
    return;
  }
  if (btn.disabled) return;

  // Any subject other than Cambridge / Edexcel keeps the original behaviour: the whole file goes into that subject.
  if (!TRACKED.includes(subject)) {
    btn.disabled = true;
    btn.textContent = 'Uploading…';
    const setProgress = createProgressBar();
    try {
      await processMarksUpload(subject, quizTitle, await csvInput.files[0].text(), zipInput.files[0], setProgress);
      setProgress(1, 'Done');
      setTimeout(() => window.closeModal(), 600);
    } catch (err) {
      console.error(err);
      toast('Upload failed', 'ti-alert-triangle');
      btn.disabled = false;
      btn.textContent = 'Upload Marks';
    }
    return;
  }

  // Cambridge / Edexcel: read the file, find out which subject each student is in, show it, then upload on "Upload marks"
  btn.disabled = true;
  btn.textContent = 'Checking…';
  const reset = () => { btn.disabled = false; btn.textContent = 'Upload Marks'; };
  try {
    const { rows, lineCount } = parseMarksCsv(await csvInput.files[0].text());
    if (lineCount < 1) { toast('CSV is empty', 'ti-alert-triangle'); return reset(); }
    if (!rows.length) { toast('No valid rows found. CSV columns must be: id, email, mark, grade', 'ti-alert-triangle'); return reset(); }

    let zip;
    try { zip = await JSZip.loadAsync(zipInput.files[0]); }
    catch (err) { console.error(err); toast('Invalid ZIP file', 'ti-alert-triangle'); return reset(); }

    const students = await loadStudentsByEmail(rows.map((r) => r.email));
    const seen = new Set();
    const ids = [];
    for (const r of rows) { const k = r.id.toUpperCase(); if (!seen.has(k)) { seen.add(k); ids.push(r.id); } }

    // It is a merged quiz if the file has students who are ONLY in the other subject (the same rule as attendance)
    const countBoth = buildPlan(ids, students, subject, true).otherOnly > 0;
    pending = { subject, quizTitle, rows, ids, students, pdfMap: buildPdfMap(zip), countBoth, unknownTo: subject, plan: null, saving: false };
    pending.plan = buildPlan(ids, students, subject, countBoth, pending.unknownTo);
    renderSummary();
  } catch (err) {
    console.error('Marks check error:', err);
    toast('Failed to read the marks file', 'ti-alert-triangle');
    reset();
  }
};
