// Dec 15, 2026: "Please close the file for Mr. X 28894" (subject just "Patient AB 28894") is a
// close request, not a question; questions not about the appointment are not answered with it;
// the EN/FR switch's translation goes straight into the reply. Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { closeRequest, questionTopic } from '../lib/emailinfo.js';
import { runIntake, loadConfig } from '../intake.js';
import { testFolderSource } from '../lib/sources.js';
import { offlineStore } from '../lib/store.js';
import { processAi } from '../ai-queue.js';
import { aiReply } from '../lib/ai.js';
const { draftReply } = createRequire(import.meta.url)('../../js/reply-templates.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dubbi-close-'));
const rules = loadConfig(path.join(tmp, 'none.json')).rules;
const fixtures = new URL('./fixtures/patients.json', import.meta.url).pathname;

test('close requests are read from her message; "do not close" is not one', () => {
  assert.ok(closeRequest('Hi Abdul,\nPlease close the file for Mr. Testcase 98004\n• Last injection date: October 03 2026'));
  assert.ok(closeRequest('Bonjour, merci de fermer le dossier 98004.'));
  assert.ok(closeRequest('The file can be closed, the patient moved.'));
  assert.equal(closeRequest('Please do not close file.'), false);
  assert.equal(closeRequest('Bonjour, veuillez ne pas fermer le dossier svp.'), false);
  assert.equal(closeRequest('Has the patient been contacted?'), false);
});

test('a close request with "Patient AB 98004" as subject becomes a close card for that file', async () => {
  const inbox = path.join(tmp, 'inbox'); fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(inbox, 'close-body.json'), JSON.stringify({ messageId: '<close-body@fake.local>', from: 'Julie Exemple <julie.exemple@medicum.ca>',
    subject: 'Patient CT 98004', bodyText: 'Hi Abdul,\nPlease close the file for Mr. Testcase 98004\n• Last injection date: October 03 2026\n• Next projected injection date: December 26 2026\nThank you', date: '2026-12-15T15:00:00Z' }));
  fs.writeFileSync(path.join(inbox, 'question.json'), JSON.stringify({ messageId: '<q@fake.local>', from: 'Julie Exemple <julie.exemple@medicum.ca>',
    subject: 'Patient CT 98001', bodyText: 'Hi Abdul,\nCould you send me the lot number used for 98001?\nThank you', date: '2026-12-15T15:05:00Z' }));
  const store = offlineStore({ patientsFile: fixtures, outFile: path.join(tmp, 'out.json') });
  const counts = await runIntake({ source: testFolderSource(inbox), store, rules, replies: { signature: 'Sig' }, isTest: true, log: () => {}, relatedStateFile: path.join(tmp, 'rel.json') });
  assert.equal(counts.closes, 1);
  const close = store.tasks.find(t => t.kind === 'close_file');
  assert.equal(close.file_number, '98004');
  assert.match(close.reply_body, /I have closed the file #98004/);
  const q = store.tasks.find(t => t.kind === 'question');
  assert.ok(q, 'the lot-number email stays a question');
  assert.doesNotMatch(q.reply_body, /scheduled|confirmed/, 'not answered with the appointment');
  assert.match(q.reply_body, /I will look into it/);
});

test('question replies: appointment facts only for appointment questions', () => {
  const facts = { found: true, onHold: false, appointment: '2026-12-26T08:30', confirmed: true };
  const ask = topic => draftReply({ kind: 'question', lang: 'en', coordinatorName: 'Julie', fileNumber: '98004', signature: 'Sig', facts: { ...facts, topic } });
  assert.match(ask('appointment'), /scheduled for Saturday, December 26 at 08:30/);
  assert.match(ask('other'), /I will look into it and get back to you shortly/);
  assert.match(ask(undefined), /scheduled/, 'older cards keep their reply');
  assert.equal(questionTopic('Has the patient been contacted?'), 'appointment');
  assert.equal(questionTopic('Can you send me the lot number?'), 'other');
});

test('EN/FR switch: the translation replaces the reply; an expired Claude sign-in says what to do', async () => {
  const base = 'Bonjour Julie,\n\nJ\'ai fermé le dossier #98004.\n\nMerci!\n\nSig';
  const t = { id: 'x', is_test: true, status: 'reply_ready', reply_body: base, details: { ai_request: { action: 'english', base, apply: true } } };
  const run = async () => 'Hello Julie,\n\nI have closed the file #98004.\n\nThank you!\n\nSig';
  const [u] = await processAi({ tasks: [t], run, realEmails: false });
  assert.match(u.reply_body, /I have closed the file #98004/);
  assert.equal(u.details.ai_suggestion, null);
  const r = await aiReply({ run: async () => { throw new Error('Failed to authenticate: OAuth session expired and could not be refreshed'); }, action: 'english', draft: base, excerpt: '' });
  assert.match(r.error, /sign in again on the Mac/);
});

test('close card context: the dates in her email, VaPiq\'s last injection, a booked appointment', async () => {
  const { closeContext } = await import('../lib/emailinfo.js');
  const body = 'Hi Abdul,\nPlease close the file for Mr. [patient] 28894\n• Last injection date: October 03 2026\n• Next projected injection date: December 26 2026';
  assert.deepEqual(closeContext(body, '2026-12-15'), { last: '2026-10-03', next: '2026-12-26' });
  assert.deepEqual(closeContext('Merci de fermer le dossier.\nDate de la dernière injection : 3 octobre 2026\nProchaine injection prévue : 26 décembre 2026', '2026-12-15'), { last: '2026-10-03', next: '2026-12-26' });
  assert.deepEqual(closeContext('Please close the file.', '2026-12-15'), { last: '', next: '' });

  const dir = path.join(tmp, 'inbox2'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'c.json'), JSON.stringify({ messageId: '<ctx@fake.local>', from: 'Julie Exemple <julie.exemple@medicum.ca>',
    subject: 'Patient CT 98004', bodyText: body.replace('28894', '98004'), date: '2026-12-15T15:00:00Z' }));
  const pts = JSON.parse(fs.readFileSync(fixtures, 'utf8')).map(p => p.file_number === '98004' ? { ...p, due_date: '2026-12-26', appointment_date_time: '2026-12-26T08:30', appointment_confirmed: true } : p);
  const pf = path.join(tmp, 'pts2.json'); fs.writeFileSync(pf, JSON.stringify(pts));
  const store = offlineStore({ patientsFile: pf, outFile: path.join(tmp, 'out2.json') });
  store.lastInjection = async () => '2026-09-05';
  await runIntake({ source: testFolderSource(dir), store, rules, replies: { signature: 'Sig' }, isTest: true, log: () => {}, relatedStateFile: path.join(tmp, 'rel2.json') });
  const t = store.tasks.find(x => x.kind === 'close_file');
  assert.deepEqual(t.details.close, { said_last: '2026-10-03', said_next: '2026-12-26', vapiq_last: '2026-09-05' });
  assert.equal(t.existing_patient.due_date, '2026-12-26');
  assert.ok(t.warnings.some(w => /appointment is booked for Sat, Dec 26 08:30 \(confirmed\)/.test(w)));
  assert.ok(t.warnings.some(w => /not the last one in VaPiq \(Sat, Sep 5\)/.test(w)));
  assert.doesNotMatch(t.details.excerpt, /Testcase/, 'the patient name is not on the card text');
});
