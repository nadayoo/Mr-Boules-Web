// Admin tool: hand in a homework FOR a student who has an excuse and missed the deadline.
//
// It makes exactly the record the student's own "Submit" button makes (same record id, same fields, same storage folder),
// so the student sees "You already submitted this homework", the Google Sheet function writes "Submitted" for them, and
// the file shows up everywhere submissions are used. Three extra fields say it was done by an admin and why:
//   adminSubmitted: true, submittedBy: <admin email>, excuse: <the reason you typed>
// The deadline is not checked: that is the whole point of this tool.
//
// Database reads: none to open it (the homework list is the one the page already has), 1-2 to find the student,
// and up to 4 when you press Submit (the same "already submitted?" check the student's own Submit makes).
import { db, storage, toast, esc, SUBJECT_META, ACTIVE_SUBJECTS } from './config.js';
import {
  collection, getDocs, getDoc, doc, setDoc, query, where, limit, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
import { ref, uploadBytes, getDownloadURL } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-storage.js";
import { state } from './auth.js';
import { openModal, closeModal } from './modal.js';
import { usesGroups, groupOf, lessonItemIds, getCachedHomework } from './groups.js';
import { blankFields } from './pdf-check.js';

const el = (id) => document.getElementById(id);
let found = null;          // the student that was found: { email, id, subjects }

// ------------------------------------------------------------------ the record (the same as the student's own)
// Storage path, exactly like the student's: student-submissions/<subject>/<hw code>[/group-N]/<email>_<time>_<file name>
export function submissionPath(subject, post, email, fileName) {
  const g = usesGroups(subject) ? groupOf({ title: post.title }) : '';
  const folder = `${post.hwCode || post._id}${g ? `/group-${g}` : ''}`;
  const safe = String(fileName || 'file.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
  return `student-submissions/${subject}/${folder}/${email}_${Date.now()}_${safe}`;
}

export function submissionRecord({ subject, post, email, url, path, adminEmail, excuse }) {
  return {
    email,
    subject,
    homeworkId: post._id,
    homeworkTitle: post.title || '',
    hwCode: post.hwCode || '',
    group: groupOf({ title: post.title }) || '',
    url,
    fileType: 'pdf',
    path,
    ...blankFields(null),                    // not checked: an admin vouches for the file
    submittedAt: serverTimestamp(),
    adminSubmitted: true,
    submittedBy: adminEmail || '',
    excuse: String(excuse || '').trim(),
  };
}

// ------------------------------------------------------------------ finding the student
// By email: one read. By ID: one query (a second one only if the ID was typed in lower case).
export async function findStudent(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  if (t.includes('@')) {
    const email = t.toLowerCase();
    const snap = await getDoc(doc(db, 'students', email));
    if (!snap.exists()) return null;
    const x = snap.data();
    return { email, id: String(x.id || ''), subjects: x.subjects };
  }
  for (const candidate of [...new Set([t, t.toUpperCase()])]) {
    const snap = await getDocs(query(collection(db, 'students'), where('id', '==', candidate), limit(1)));
    let hit = null;
    snap.forEach((d) => { const x = d.data(); hit = { email: String(x.email || d.id).trim().toLowerCase(), id: String(x.id || ''), subjects: x.subjects }; });
    if (hit) return hit;
  }
  return null;
}

// ------------------------------------------------------------------ the homework list (from the page's own copy: no reads)
export function homeworkOptions(subject, now = Date.now()) {
  return (getCachedHomework(subject) || [])
    .filter((p) => p && p._id && p.title)
    .map((p) => {
      const t = p.deadline ? new Date(p.deadline).getTime() : NaN;
      const status = isNaN(t) ? '' : (t < now ? ' · closed' : ' · open');
      return { id: p._id, label: `${p.title}${status}` };
    });
}

// ------------------------------------------------------------------ the window
export function openSubmitForStudent() {
  if (!state.isAdmin) return;
  found = null;
  const subjects = ACTIVE_SUBJECTS.filter((s) => SUBJECT_META[s]);
  document.getElementById('modal').innerHTML = `
    <h2>Submit homework for a student <span>— excused after the deadline</span></h2>
    <label>Subject</label>
    <select id="sfs-subject" onchange="window.sfsSubject()">
      ${subjects.map((s) => `<option value="${esc(s)}">${esc(SUBJECT_META[s].label)}</option>`).join('')}
    </select>
    <label>Student ID or email</label>
    <div style="display:flex;gap:8px;">
      <input type="text" id="sfs-student" placeholder="e.g. A0A56" autocomplete="off" onkeydown="if(event.key==='Enter'){window.sfsFind();}" />
      <button class="btn-cancel" type="button" onclick="window.sfsFind()" style="white-space:nowrap;">Find</button>
    </div>
    <div id="sfs-found" style="font-size:12.5px;margin-top:6px;min-height:16px;"></div>
    <label>Homework</label>
    <select id="sfs-hw"></select>
    <label>Reason (optional, saved with the file)</label>
    <input type="text" id="sfs-excuse" placeholder="e.g. was ill, internet was down" autocomplete="off" />
    <label>Homework PDF</label>
    <input type="file" id="sfs-file" accept=".pdf,application/pdf" />
    <div id="sfs-msg" style="font-size:12.5px;color:#b3261e;margin-top:10px;min-height:16px;"></div>
    <div class="modal-footer">
      <button class="btn-cancel" onclick="closeModal()">Cancel</button>
      <button class="btn-primary" id="sfs-submit" onclick="window.sfsSubmit()">Submit for student</button>
    </div>`;
  openModal();
  sfsSubject();
}

export function sfsSubject() {
  const subject = el('sfs-subject').value;
  const opts = homeworkOptions(subject);
  el('sfs-hw').innerHTML = opts.length
    ? opts.map((o) => `<option value="${esc(o.id)}">${esc(o.label)}</option>`).join('')
    : '<option value="">No homework loaded yet. Open the Homework tab once, then try again.</option>';
  showFound();
}

function showFound() {
  const box = el('sfs-found');
  if (!box) return;
  if (!found) return;
  const subject = el('sfs-subject') && el('sfs-subject').value;
  const enrolled = !Array.isArray(found.subjects) || !subject || found.subjects.includes(subject);
  box.innerHTML = `<span style="color:#2e7d32;font-weight:600;">✓ ${esc(found.id || '(no id)')} · ${esc(found.email)}</span>${enrolled ? '' : `<span style="color:#b3261e;"> · not enrolled in ${esc((SUBJECT_META[subject] || {}).label || subject)}</span>`}`;
}

export async function sfsFind() {
  if (!state.isAdmin) return;
  const box = el('sfs-found');
  found = null;
  box.innerHTML = '<span style="color:var(--paper-text-faint);">Looking…</span>';
  try {
    found = await findStudent(el('sfs-student').value);
  } catch (e) {
    console.error(e);
    box.innerHTML = '<span style="color:#b3261e;">Couldn\'t look that up. Check the connection and try again.</span>';
    return;
  }
  if (!found) { box.innerHTML = '<span style="color:#b3261e;">No student with that ID or email.</span>'; return; }
  showFound();
}

export async function sfsSubmit() {
  if (!state.isAdmin) return;
  const btn = el('sfs-submit');
  const msg = (t) => { el('sfs-msg').textContent = t || ''; };
  if (btn.disabled) return;
  msg('');

  const subject = el('sfs-subject').value;
  const post = (getCachedHomework(subject) || []).find((p) => p._id === el('sfs-hw').value);
  const file = el('sfs-file').files && el('sfs-file').files[0];
  if (!found) return msg('Find the student first (type the ID or email, then press Find).');
  if (!post) return msg('Pick the homework.');
  if (!file) return msg('Choose the homework PDF.');
  if (!(file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf'))) return msg('Only PDF files are allowed.');

  btn.disabled = true;
  btn.textContent = 'Checking…';
  const reset = () => { btn.disabled = false; btn.textContent = 'Submit for student'; };

  // already handed in? (the same check the student's own Submit makes: any group of the same lesson counts)
  try {
    const ids = usesGroups(subject) ? lessonItemIds(subject, post._id) : [post._id];
    for (const id of ids) {
      if ((await getDoc(doc(db, 'submissions', `${found.email}_${id}`))).exists()) {
        msg('This student already submitted this homework.');
        return reset();
      }
    }
  } catch (e) {
    console.error(e);
    msg("Couldn't check whether it was already submitted. Check the connection and try again.");
    return reset();
  }

  if (!window.confirm(`Submit "${post.title}" for ${found.id || '(no id)'} · ${found.email}?\n\nIt counts as handed in: the student sees it as submitted and the sheet says Submitted.`)) return reset();

  btn.textContent = 'Uploading…';
  try {
    const path = submissionPath(subject, post, found.email, file.name);
    const snapshot = await uploadBytes(ref(storage, path), file, { contentType: 'application/pdf' });
    const url = await getDownloadURL(snapshot.ref);
    await setDoc(doc(db, 'submissions', `${found.email}_${post._id}`), submissionRecord({
      subject, post, email: found.email, url, path, adminEmail: state.userEmail, excuse: el('sfs-excuse').value,
    }));
  } catch (e) {
    console.error(e);
    msg('Upload failed. Nothing was saved, try again.');
    return reset();
  }
  toast(`Submitted for ${found.id || found.email}`);
  closeModal();
}

window.openSubmitForStudent = openSubmitForStudent;
window.sfsSubject = sfsSubject;
window.sfsFind = sfsFind;
window.sfsSubmit = sfsSubmit;

// ------------------------------------------------------------------ the button (the side menu reads it from the tools bar)
function addButton() {
  const tools = document.getElementById('admin-tools');
  if (!tools) return false;
  if (tools.querySelector('[data-submit-student-btn]')) return true;
  const after = tools.querySelector('[data-blank-btn]') || tools.querySelector('[onclick*="openMissedTracker"]');
  let btn;
  if (after) {
    btn = after.cloneNode(true);
    btn.removeAttribute('id');
    btn.removeAttribute('data-blank-btn');
  } else {
    btn = document.createElement('button');
    btn.className = 'btn-cancel';
  }
  btn.innerHTML = '<i class="ti ti-file-upload"></i> Submit for Student';
  btn.setAttribute('onclick', 'window.openSubmitForStudent()');
  btn.setAttribute('data-submit-student-btn', '1');
  if (after) after.insertAdjacentElement('afterend', btn); else tools.appendChild(btn);
  return true;
}
if (!addButton()) document.addEventListener('DOMContentLoaded', addButton);
